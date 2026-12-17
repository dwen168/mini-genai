# Mini GenAI Platform — Architecture

## Overview

`mini-genai` demonstrates a centralised GenAI platform split into **6 independent microservices** (`genai-cm`, `genai-agent`, `genai-gateway`, `genai-guardrails`, `genai-llm-proxy`, `genai-eval`), closely aligned with enterprise target-state GenAI platforms:
- **Caller-invoked Guardrails**: `genai-cm` and `genai-agent` / `@mini-genai/sdk` invoke `genai-guardrails` (`:4001`) directly; `genai-gateway` (`:4000`) performs **no content inspection**.
- **Tenant Agent Runtime (`:4005`)**: Handles `/v1/agents/:agentId/handle` with Tenant RAG + MCP-style tools.
- **Portkey-style Gateway (`:4000`)**: Enforces multi-tenant headers (`x-business-unit`, `x-client-id`, `x-workspace-id`), per-workspace rate limits (`429`), retry + fallback routing, and async Online Eval.

```mermaid
flowchart LR
    Web["Web Chatbot (app/:3000)"] -->|"channel: web"| CM["genai-cm (:4004)<br/>Session + Inbound Guardrails + Router"]
    CLI["CLI Chatbot (app/)"] -->|"channel: cli"| CM
    Batch["Non-Conv Agents<br/>(Batch / Eval)"] -->|"Bypass CM + SDK Guardrails"| Gateway

    CM -->|"/v1/agents/:id/handle"| Agent["genai-agent (:4005)<br/>Tenant RAG + MCP Tools + SDK Guardrails"]
    Agent -->|"Caller-invoked Check"| Guardrails["genai-guardrails (:4001)"]
    CM -->|"Inbound Check"| Guardrails
    Agent -->|"Inference (No Content Inspection)"| Gateway["genai-gateway (:4000)<br/>Multi-tenant + Rate Limit + Fallback"]

    Gateway -->|"Retry / Fallback"| Proxy["genai-llm-proxy (:4002)"]
    Gateway -.->|"Async Online Eval"| Eval["genai-eval (:4003)"]

    Proxy --> Providers["Ollama / OpenAI / Google / Mock"]
    Gateway -.->|"OTLP/HTTP (:4318)"| Collector["OTel Collector → HoneyHive"]
```

## Components

1. **Conversation Manager (`genai-cm`, Port `4004`)** — [cmService.js](../genai-platform/src/services/cmService.js)
   - Shared multi-channel session store (`web`, `cli`, etc.), general inbound guardrail check, and intent/agent router (`support-agent`, `coding-agent`, `general-agent`). See [cm-architecture.md](cm-architecture.md).

2. **Tenant Agent Runtime (`genai-agent`, Port `4005`)** — [agentService.js](../genai-platform/src/services/agentService.js)
   - Executes `/v1/agents/:agentId/handle` with Tenant RAG retrieval, MCP-style tool calls (`mcp.lookup_ticket`, `mcp.check_service_status`), and caller-invoked input/output guardrails.

3. **Portkey-style LLM Gateway (`genai-gateway`, Port `4000`)** — [gatewayService.js](../genai-platform/src/services/gatewayService.js)
   - Performs **no content inspection** (`contentInspection: false`). Enforces multi-tenant headers (`x-business-unit`, `x-client-id`, `x-workspace-id`), per-workspace RPM rate limiting (`429`), retry + fallback routing, and async Online Eval.

4. **Guardrails Service (`genai-guardrails`, Port `4001`)** — [guardrailsService.js](../genai-platform/src/services/guardrailsService.js)
   - Caller-invoked policy engine merging `baseline.json` (mandatory) + `templates/<name>.json` + `app customRules` via [policyLoader.js](../genai-platform/src/guardrails/policyLoader.js). See [guardrail-architecture.md](guardrail-architecture.md).

5. **LLM Proxy Service (`genai-llm-proxy`, Port `4002`)** — [llmProxyService.js](../genai-platform/src/services/llmProxyService.js)
   - Holds provider credentials and routes `provider/model` requests to Ollama (auto-discovered), OpenAI, Google Gemini, or `mock/demo`, with retry and fallback support.

6. **Evaluation Service (`genai-eval`, Port `4003`)** — [evalService.js](../genai-platform/src/services/evalService.js)
   - Runs Offline Eval regression datasets (`POST /v1/eval/offline`) and async Online Eval (`POST /v1/eval/online`). See [eval-architecture.md](eval-architecture.md).

7. **Platform SDK (`@mini-genai/sdk`)** — [sdk/src/index.js](../sdk/src/index.js)
   - Provides `client.conversations.*` (via `genai-cm`) and caller-invoked guardrails + `client.chat.completions` (via `genai-gateway`) with multi-tenant headers.

8. **Observability (`OpenTelemetry` → `HoneyHive`)**
   - All 6 services pre-load [instrumentation.js](../genai-platform/src/telemetry/instrumentation.js) with distinct `OTEL_SERVICE_NAME` values. See [otel-architecture.md](otel-architecture.md).

9. **Demo Chatbot (`app/`, Port `3000`)**
   - Node.js Express web app + CLI client (`npm run cli`) sharing sessions through `genai-cm` via `@mini-genai/sdk` and [guardrails.rules.json](../app/guardrails.rules.json).
