# Mini GenAI Platform — Architecture

## Overview

`mini-genai` separates **Shared AI PaaS Services (`genai-platform/`, 7 services)** from **Standalone Agents (`agents/`)** and **MCP Tool Servers (`mcps/`)**:
- **Hybrid Guardrails Enforcement**: `genai-cm`, `agents/*`, and `@mini-genai/sdk` invoke `genai-guardrails` (`:4001`) and receive a signed `x-guardrail-token`; if a caller hits `genai-gateway` (`:4000`) directly without a valid token, Gateway forcibly runs `baseline` guardrails inline. Direct calls to `genai-llm-proxy` (`:4002`) without `x-platform-internal-token` are rejected (`403`).
- **Layer 3 Agents & A2A (`agents/`)**: `tenant-agent` (`:4005`), `polish-agent` (`:4010`), `calculator-agent` (`:4011` → `mcps/calculator-mcp:4020`), and **A2A Stock Multi-Agent** (`stock-advisor-agent:4012` → `stock-technical-agent:4013`, `stock-fundamental-agent:4014`, `stock-scoring-agent:4015`).
- **Portkey-style Gateway (`:4000`)**: Enforces multi-tenant headers (`x-business-unit`, `x-client-id`, `x-workspace-id`), per-workspace rate limits (`429`), retry + fallback routing, async Online Eval, and serves the **Platform Console UI**.

```mermaid
flowchart LR
    Web["Web Chatbot (app/:3000)"] -->|"channel: web"| CM["genai-cm (:4004)<br/>Session + Inbound Guardrails + Router"]
    CLI["CLI Chatbot (app/)"] -->|"channel: cli"| CM
    Batch["Non-Conv Agents<br/>(Batch / Eval)"] -->|"Bypass CM + SDK Guardrails"| Gateway

    CM -->|"/v1/agents/:id/handle"| Agent["tenant-agent (:4005)<br/>polish (:4010) / calc (:4011)"]
    CM -->|"Stock Intent"| StockPrimary["stock-advisor-agent (:4012)<br/>Primary Agent"]
    StockPrimary -->|"A2A"| StockSubs["stock-technical (:4013)<br/>stock-fundamental (:4014)<br/>stock-scoring (:4015)"]
    Agent -->|"Caller-invoked Check"| Guardrails["genai-guardrails (:4001)"]
    StockPrimary -->|"Caller-invoked Check"| Guardrails
    StockSubs -->|"Caller-invoked Check"| Guardrails
    CM -->|"Inbound Check"| Guardrails
    Agent -->|"Inference"| Gateway["genai-gateway (:4000)<br/>Multi-tenant + Rate Limit + Fallback"]
    StockPrimary -->|"Inference"| Gateway
    StockSubs -->|"Inference"| Gateway

    Gateway -->|"Retry / Fallback"| Proxy["genai-llm-proxy (:4002)"]
    Gateway -.->|"Async Online Eval"| Eval["genai-eval (:4003)"]

    Proxy --> Providers["Ollama / OpenAI / Google / Mock"]
    Gateway -.->|"OTLP/HTTP (:4318)"| Collector["OTel Collector → HoneyHive"]
```

## Components

1. **Conversation Manager (`genai-cm`, Port `4004`)** — [cmService.js](../genai-platform/src/services/cmService.js)
   - Shared multi-channel session store (`web`, `cli`, etc.), general inbound guardrail check, and dynamic intent/agent router powered by `genai-registry`. See [cm-architecture.md](cm-architecture.md).

2. **Agent Registry (`genai-registry`, Port `4006`)** — [registryService.js](../genai-platform/src/services/registryService.js)
   - Central Control Plane directory (SQLite `agent_registry` table) storing agent endpoints, A2A capabilities, intent keywords, guardrail templates, per-agent `defaultModel` / `fallbackModel`, and live `/health` status. Powers dynamic routing in `genai-cm` and A2A sub-agent discovery in `stock-advisor-agent`.

2. **Standalone Agents (`agents/`) & MCP Servers (`mcps/`)**
   - [agents/tenant-agent/server.js](../agents/tenant-agent/server.js) (`:4005`): `support-agent`, `coding-agent`, `general-agent` with Tenant RAG & tools.
   - [agents/polish-agent/server.js](../agents/polish-agent/server.js) (`:4010`): Article polish agent with style selection; supports CM routing or direct calls.
   - [agents/calculator-agent/server.js](../agents/calculator-agent/server.js) (`:4011`) → [mcps/calculator-mcp/server.js](../mcps/calculator-mcp/server.js) (`:4020`): Calculator agent calling external MCP tool server.
   - **A2A Stock Multi-Agent**:
     - [agents/stock-advisor-agent/server.js](../agents/stock-advisor-agent/server.js) (`:4012`): Primary Agent with 3-month mock stock dataset ([mockStocks.json](../agents/stock-advisor-agent/data/mockStocks.json)).
     - [agents/stock-technical-agent/server.js](../agents/stock-technical-agent/server.js) (`:4013`), [agents/stock-fundamental-agent/server.js](../agents/stock-fundamental-agent/server.js) (`:4014`), [agents/stock-scoring-agent/server.js](../agents/stock-scoring-agent/server.js) (`:4015`): Sub-agents orchestrated via A2A (and also directly callable from CM). Every sub-agent invokes `genai-guardrails`, `genai-gateway`, `genai-llm-proxy`, `genai-eval`, and OTel under the same `traceId`.

3. **Portkey-style LLM Gateway (`genai-gateway`, Port `4000`)** — [gatewayService.js](../genai-platform/src/services/gatewayService.js)
   - Enforces **FinOps daily tenant quotas** (default `10` req/day per workspace, cutting off LLM authorization with `429 daily_quota_exceeded`), verifies signed `x-guardrail-token` (`attested_by_sdk`) and forcibly enforces `baseline` guardrails inline (`gateway_enforced_baseline`) if missing/invalid, enforces multi-tenant headers (`x-business-unit`, `x-client-id`, `x-workspace-id`), RPM rate limiting (`429`), retry + fallback routing, and async Online Eval. See [gateway-architecture.md](gateway-architecture.md).

4. **Guardrails Service (`genai-guardrails`, Port `4001`)** — [guardrailsService.js](../genai-platform/src/services/guardrailsService.js)
   - Caller-invoked policy engine merging `baseline.json` (mandatory) + `templates/<name>.json` + `app customRules` via [policyLoader.js](../genai-platform/src/guardrails/policyLoader.js). See [guardrail-architecture.md](guardrail-architecture.md).

5. **LLM Proxy Service (`genai-llm-proxy`, Port `4002`)** — [llmProxyService.js](../genai-platform/src/services/llmProxyService.js)
   - Holds provider credentials and routes `provider/model` requests to Ollama (auto-discovered), OpenAI, Google Gemini, or `mock/demo`, with retry and fallback support.

6. **Evaluation Service (`genai-eval`, Port `4003`)** — [evalService.js](../genai-platform/src/services/evalService.js)
   - Runs Offline Eval regression datasets (`POST /v1/eval/offline`) and async Online Eval (`POST /v1/eval/online`). See [eval-architecture.md](eval-architecture.md).

7. **Platform SDK (`@mini-genai/sdk`)** — [sdk/src/index.js](../sdk/src/index.js)
   - Provides `client.conversations.*` (via `genai-cm`) and caller-invoked guardrails + `client.chat.completions` (via `genai-gateway`) with multi-tenant headers.

8. **Observability & Local Database (`OpenTelemetry` → `genai-otel-collector :4318` → `SQLite` / `HoneyHive`)**
   - All 6 instrumented PaaS microservices pre-load [instrumentation.js](../genai-platform/src/telemetry/instrumentation.js) (`BatchSpanProcessor + OTLPTraceExporter`) and send OTLP/HTTP traces to [otelCollectorService.js](../genai-platform/src/services/otelCollectorService.js) (`:4318`), which decodes and persists spans into local **SQLite** (`node:sqlite`, `genai-platform/data/platform.db`) via [localDb.js](../genai-platform/src/db/localDb.js) (and optionally forwards to HoneyHive).
   - SQLite also stores `eval_runs`, `agent_registry`, `tenant_quotas`, `tenant_usage_daily`, and immutable `usage_events` for the **Platform Console UI** (`http://localhost:4000/`). See [otel-architecture.md](otel-architecture.md).

9. **Demo Chatbot (`app/`, Port `3000`)**
   - Node.js Express web app + CLI client (`npm run cli`) sharing sessions through `genai-cm` via `@mini-genai/sdk` and [guardrails.rules.json](../app/guardrails.rules.json).
