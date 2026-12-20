# OpenTelemetry & Observability Architecture

## Overview

`mini-genai` uses **OpenTelemetry (OTel)** across the **6 shared PaaS microservices** (`genai-cm`, `genai-gateway`, `genai-guardrails`, `genai-llm-proxy`, `genai-eval`, `genai-registry`) and propagates W3C `traceparent` HTTP headers through standalone Layer-3 agents in `agents/` (`tenant-agent`, `polish-agent`, `calculator-agent`, `stock-advisor-agent`, and its A2A sub-agents `stock-technical-agent`, `stock-fundamental-agent`, `stock-scoring-agent`) via `@mini-genai/sdk`, stitching every hop—including A2A delegation—into a single distributed trace tree stored in **Local SQLite** (or exported to **HoneyHive** / **OTel Collector**).

Diagram source: [otel-architecture.drawio](otel-architecture.drawio)

---

## 1. Per-Service Instrumentation (`--import` + Monkey-Patching)

In [genai-platform/src/startAll.js](../genai-platform/src/startAll.js) (and individual `start:*` scripts in [genai-platform/package.json](../genai-platform/package.json)), each of the 5 platform microservice processes starts with:

```bash
OTEL_SERVICE_NAME=<service-name> node --import ./src/telemetry/instrumentation.js src/services/<service>.js
```

Using `--import` ensures [instrumentation.js](../genai-platform/src/telemetry/instrumentation.js) runs **before** the service imports `express` or `http`.
When `getNodeAutoInstrumentations()` initializes, it wraps Node.js's `http`, `express`, and `fetch` modules in memory. Each service registers its own `OTEL_SERVICE_NAME`:
- `genai-cm` (`:4004`)
- `genai-gateway` (`:4000`)
- `genai-guardrails` (`:4001`)
- `genai-llm-proxy` (`:4002`)
- `genai-eval` (`:4003`)
- `genai-registry` (`:4006`)

Standalone agents under `agents/` do not load `--import` directly; instead, they forward the incoming `traceparent` header into `@mini-genai/sdk` (and to downstream A2A sub-agents), so all platform calls triggered by an agent or sub-agent stay attached to the same `traceId`.

---

## 2. How Spans Are Stitched Within & Across Services

1. **Within a service (`AsyncLocalStorage`)**:
   - Functions like `runInputGuardrails()`, `runOutputGuardrails()`, and `invokeLLM()` do **not** accept `traceId` or `span` parameters.
   - OTel stores the active span in Node.js's `AsyncLocalStorage` and automatically preserves it across `await` boundaries, so child `startActiveSpan()` calls (`guardrails.input`, `guardrails.llm_judge`, `llm.proxy.<provider>`) inherit the same `traceId` and `parentSpanId`.
2. **Across platform services (`fetch` auto-instrumentation)**:
   - When `genai-cm` (`:4004`) or `genai-gateway` (`:4000`) calls `genai-guardrails` (`:4001`), `genai-llm-proxy` (`:4002`), or `genai-eval` (`:4003`) via `fetch`, OTel's instrumented `fetch` automatically injects the W3C **`traceparent`** header.
   - The receiving service's instrumented `http`/`express` layer extracts `traceparent` and continues the exact same `traceId` as a child span.
3. **Across standalone agents & A2A (`@mini-genai/sdk` `traceparent` forwarding)**:
   - `genai-cm` sends `traceparent` when routing to an agent in `agents/`.
   - The agent passes `traceparent` to `@mini-genai/sdk` (`guardrails.evaluate`, `chat.completions`) and—for A2A orchestrators like `stock-advisor-agent`—forwards the same `traceparent` in HTTP headers to `stock-technical-agent`, `stock-fundamental-agent`, and `stock-scoring-agent`.

### Resulting Distributed Trace Trees

#### Single-Agent Flow (e.g. `tenant-agent`, `polish-agent`, `calculator-agent`)

```text
Trace (traceId)
└── [genai-cm] HTTP POST /v1/conversations/turns
    └── [genai-cm] cm.conversation_turn
        ├── [genai-guardrails] guardrails.service.evaluate -> guardrails.input (+ guardrails.llm_judge if enabled)
        └── [agents/<agent>] (receives traceparent, forwards via @mini-genai/sdk)
            ├── [genai-guardrails] guardrails.service.evaluate -> guardrails.input (Caller-invoked)
            ├── [genai-gateway] genai.gateway.chat_completion (No Content Inspection)
            │   ├── [genai-llm-proxy] llm_proxy.service.completions -> llm.proxy.<provider>
            │   └── [genai-eval] eval.online (Async sidecar; optional LLM-as-a-Judge)
            └── [genai-guardrails] guardrails.service.evaluate -> guardrails.output (Caller-invoked)
```

#### A2A Multi-Agent Flow (`stock-advisor-agent` → sub-agents)

```text
Trace (traceId)
└── [genai-cm] cm.conversation_turn
    ├── [genai-guardrails] guardrails.input (CM Inbound Check)
    └── [agents/stock-advisor-agent :4012] (propagates traceparent to sub-agents & SDK)
        ├── [agents/stock-technical-agent :4013] -> Guardrails -> Gateway -> LLM Proxy -> Eval
        ├── [agents/stock-fundamental-agent :4014] -> Guardrails -> Gateway -> LLM Proxy -> Eval
        ├── [agents/stock-scoring-agent :4015] -> Guardrails -> Gateway -> LLM Proxy -> Eval
        └── [agents/stock-advisor-agent :4012] final synthesis -> Guardrails -> Gateway -> LLM Proxy -> Eval
```

---

## 3. Captured Attributes & Log Correlation

- **CM (`cmService.js`)**: `cm.session_id`, `cm.channel`, `cm.intent`, `cm.routed_agent`, `cm.turn_number`.
- **Gateway (`gatewayService.js`)**: `agent.id`, `session.id`, `llm.requested_model`, `guardrail.blocked`, `guardrail.output_blocked`.
- **Guardrails (`engine.js`)**: `guardrail.template`, `guardrail.app_rules_count`, `guardrail.decision` (`allow` / `redact` / `block`), `guardrail.findings_count`, `guardrail.reasons`, plus `guardrails.llm_judge` child span when L2 semantic judge runs.
- **LLM Proxy (`llmProxy.js`)**: OpenTelemetry GenAI semantic conventions (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.prompt`, `gen_ai.completion`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens`, `llm.latency_ms`).
- **Eval (`evalService.js`)**: `eval.online` / `eval.offline` spans with `eval.score`, `eval.passed`, and `eval.judge_mode` (`heuristic` / `llm_judge`).
- **Log Correlation (`requestLogger.js`)**: Shared middleware reads `trace.getActiveSpan()?.spanContext()?.traceId` and attaches `service` + `traceId` to every structured JSON log line.

---

## 4. Local SQLite Storage (Zero-Config Demo) & HoneyHive Export

To keep the demo zero-config without requiring a HoneyHive API key, `mini-genai` uses **SQLite** (Node.js built-in `node:sqlite` in WAL mode, stored at `genai-platform/data/platform.db`) as the local telemetry store:

- **Local Trace Exporter (`LocalSqliteSpanExporter`)**: [instrumentation.js](../genai-platform/src/telemetry/instrumentation.js) persists every span from all 5 platform microservices into the local `spans` table via [localDb.js](../genai-platform/src/db/localDb.js).
- **Platform Console UI (`http://localhost:4000/`)**:
  - **Traces & Waterfall** (`/v1/console/traces` & `/v1/console/traces/:traceId`): Renders the distributed span tree across all 5 services.
  - **Session Flow Animation** (`/v1/console/sessions/:sessionId/flow`): Combines `spans` and `conversation_turns` in SQLite to replay the actual runtime path (including CM routing, Guardrails blocks, Gateway, LLM Proxy, Eval, and A2A sub-agent calls) without fabricated hops.
- **Production Equivalent**: In production, high-volume OTel spans are stored in **ClickHouse** (used by HoneyHive/Langfuse) or **S3 + DuckDB**, while relational configs/datasets live in **PostgreSQL**.
- **Optional HoneyHive / OTel Collector Export**: When `HONEYHIVE_API_KEY` or `OTEL_OTLP_ENABLED=true` is set, `BatchSpanProcessor` also exports OTLP/HTTP traces to `OTEL_EXPORTER_OTLP_ENDPOINT` (`http://localhost:4318/v1/traces` for Docker Collector or `https://api.honeyhive.ai/opentelemetry/v1/traces` directly).
