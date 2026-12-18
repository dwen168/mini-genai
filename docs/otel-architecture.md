# OpenTelemetry & HoneyHive Architecture

## Overview

`mini-genai` uses **OpenTelemetry (OTel)** across the **5 shared PaaS microservices** (`genai-cm`, `genai-gateway`, `genai-guardrails`, `genai-llm-proxy`, `genai-eval`) and propagates W3C `traceparent` headers through the standalone Layer-3 agents (`agents/tenant-agent`, `agents/polish-agent`, `agents/calculator-agent`) via `@mini-genai/sdk`, stitching all stages into a single distributed trace tree stored in **Local SQLite** (or **HoneyHive**).

Diagram source: [otel-architecture.drawio](otel-architecture.drawio)

---

## 1. Per-Service Instrumentation (`--import` + Monkey-Patching)

In [genai-platform/src/startAll.js](../genai-platform/src/startAll.js) (and individual `start:*` scripts in [genai-platform/package.json](../genai-platform/package.json)), each service process starts with:

```bash
OTEL_SERVICE_NAME=<service-name> node --import ./src/telemetry/instrumentation.js src/services/<service>.js
```

Using `--import` ensures [instrumentation.js](../genai-platform/src/telemetry/instrumentation.js) runs **before** the service imports `express` or `http`.
When `getNodeAutoInstrumentations()` initializes, it wraps Node.js's `http`, `express`, and `fetch` modules in memory. Each service registers its own `OTEL_SERVICE_NAME` (`genai-cm`, `genai-agent`, `genai-gateway`, `genai-guardrails`, `genai-llm-proxy`, `genai-eval`).

---

## 2. How Spans Are Stitched Within & Across Services

1. **Within a service (`AsyncLocalStorage`)**:
   - Functions like `runInputGuardrails()` and `invokeLLM()` do **not** accept `traceId` or `span` parameters.
   - OTel stores the active span in Node.js's `AsyncLocalStorage` and automatically preserves it across `await` boundaries, so child `startActiveSpan()` calls inherit the same `traceId` and `parentSpanId`.
2. **Across services (`traceparent` HTTP Header)**:
   - When `genai-gateway` (`:4000`) calls `genai-guardrails` (`:4001`) or `genai-llm-proxy` (`:4002`) via `fetch`, OTel's instrumented `fetch` automatically injects the W3C **`traceparent`** header.
   - The receiving service's instrumented `http`/`express` layer extracts `traceparent` and continues the exact same `traceId` as a child span.

### Resulting Distributed Trace Tree

```text
Trace (traceId)
└── [genai-cm] HTTP POST /v1/conversations/turns
    └── [genai-cm] cm.conversation_turn
        ├── [genai-guardrails] guardrails.input (CM Inbound Check)
        └── [genai-cm] HTTP POST :4005/v1/agents/:agentId/handle
            └── [genai-agent] agent.handle.<agentId> (RAG + MCP Tools)
                ├── [genai-guardrails] guardrails.input (Caller-invoked)
                ├── [genai-gateway] genai.gateway.chat_completion (No Content Inspection)
                │   ├── [genai-llm-proxy] llm.proxy.<provider> -> <provider_url>
                │   └── [genai-eval] eval.online (Async sidecar)
                └── [genai-guardrails] guardrails.output (Caller-invoked)
```

---

## 3. Captured Attributes & Log Correlation

- **Gateway (`gatewayService.js`)**: `agent.id`, `session.id`, `llm.requested_model`, `guardrail.blocked`, `guardrail.output_blocked`.
- **Guardrails (`engine.js`)**: `guardrail.template`, `guardrail.app_rules_count`, `guardrail.decision` (`allow` / `redact` / `block`), `guardrail.findings_count`, `guardrail.reasons`.
- **LLM Proxy (`llmProxy.js`)**: OpenTelemetry GenAI semantic conventions (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.prompt`, `gen_ai.completion`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens`, `llm.latency_ms`).
- **Log Correlation (`requestLogger.js`)**: Shared middleware reads `trace.getActiveSpan()?.spanContext()?.traceId` and attaches `service` + `traceId` to every structured JSON log line.

---

## 4. Local SQLite Storage (Zero-Config Demo) & HoneyHive Export

To keep the demo zero-config without requiring a HoneyHive API key, `mini-genai` uses **SQLite** (Node.js built-in `node:sqlite` in WAL mode, stored at `genai-platform/data/platform.db`) as the simplest local database:

- **Local Trace Exporter (`LocalSqliteSpanExporter`)**: [instrumentation.js](../genai-platform/src/telemetry/instrumentation.js) persists every span from all 6 microservices into the local `spans` table via [localDb.js](../genai-platform/src/db/localDb.js).
- **Platform Console UI (`http://localhost:4000/`)**: Queries SQLite (`GET /v1/console/traces` & `/v1/console/traces/:traceId`) to render the distributed trace waterfall across all 6 services.
- **Production Equivalent**: In production, high-volume OTel spans are stored in **ClickHouse** (used by HoneyHive/Langfuse) or **S3 + DuckDB**, while relational configs/datasets live in **PostgreSQL**.
- **Optional HoneyHive / OTel Collector Export**: When `HONEYHIVE_API_KEY` or `OTEL_OTLP_ENABLED=true` is set, `BatchSpanProcessor` also exports OTLP/HTTP traces to `OTEL_EXPORTER_OTLP_ENDPOINT` (`http://localhost:4318/v1/traces` for Docker Collector or `https://api.honeyhive.ai/opentelemetry/v1/traces` directly).
