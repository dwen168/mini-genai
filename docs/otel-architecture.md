# OpenTelemetry & HoneyHive Architecture

## Overview

`mini-genai` uses **OpenTelemetry (OTel)** across all **3 independent microservices** (`genai-gateway`, `genai-guardrails`, `genai-llm-proxy`) to automatically detect incoming HTTP requests, propagate `traceparent` headers across service boundaries, stitch all stages into a single distributed trace tree, correlate logs with `traceId`, and export traces to **HoneyHive**.

Diagram source: [otel-architecture.drawio](otel-architecture.drawio)

---

## 1. Per-Service Instrumentation (`--import` + Monkey-Patching)

In [genai-platform/src/startAll.js](../genai-platform/src/startAll.js) (and individual `start:*` scripts in [genai-platform/package.json](../genai-platform/package.json)), each service process starts with:

```bash
OTEL_SERVICE_NAME=<service-name> node --import ./src/telemetry/instrumentation.js src/services/<service>.js
```

Using `--import` ensures [instrumentation.js](../genai-platform/src/telemetry/instrumentation.js) runs **before** the service imports `express` or `http`.
When `getNodeAutoInstrumentations()` initializes, it wraps Node.js's `http`, `express`, and `fetch` modules in memory. Each service registers its own `OTEL_SERVICE_NAME` (`genai-gateway`, `genai-guardrails`, `genai-llm-proxy`).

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
└── [genai-gateway] HTTP POST /v1/chat/completions
    └── [genai-gateway] genai.chat_completion
        ├── [genai-gateway] HTTP POST :4001/v1/guardrails/evaluate
        │   └── [genai-guardrails] guardrails.service.evaluate
        │       └── [genai-guardrails] guardrails.input
        ├── [genai-gateway] HTTP POST :4002/v1/proxy/completions
        │   └── [genai-llm-proxy] llm_proxy.service.completions
        │       └── [genai-llm-proxy] llm.proxy.<provider>
        │           └── [genai-llm-proxy] HTTP POST <provider_url>
        └── [genai-gateway] HTTP POST :4001/v1/guardrails/evaluate
            └── [genai-guardrails] guardrails.service.evaluate
                └── [genai-guardrails] guardrails.output
```

---

## 3. Captured Attributes & Log Correlation

- **Gateway (`gatewayService.js`)**: `agent.id`, `session.id`, `llm.requested_model`, `guardrail.blocked`, `guardrail.output_blocked`.
- **Guardrails (`engine.js`)**: `guardrail.template`, `guardrail.app_rules_count`, `guardrail.decision` (`allow` / `redact` / `block`), `guardrail.findings_count`, `guardrail.reasons`.
- **LLM Proxy (`llmProxy.js`)**: OpenTelemetry GenAI semantic conventions (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.prompt`, `gen_ai.completion`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens`, `llm.latency_ms`).
- **Log Correlation (`requestLogger.js`)**: Shared middleware reads `trace.getActiveSpan()?.spanContext()?.traceId` and attaches `service` + `traceId` to every structured JSON log line.

---

## 4. Export Pipeline (`OTel Collector` → `HoneyHive`)

- **Local Debug (`ConsoleSpanExporter`)**: Set `OTEL_CONSOLE_EXPORTER=true` in `genai-platform/.env` to print full span JSON to stdout.
- **OTLP Collector (`docker-compose.yml` + `otel/otel-collector-config.yaml`)**: Each service's `BatchSpanProcessor` sends spans via OTLP/HTTP to `http://localhost:4318/v1/traces`. The Collector batches them and forwards to HoneyHive (`https://api.honeyhive.ai/opentelemetry`) with `Authorization: Bearer <HONEYHIVE_API_KEY>`, `hh-project`, and `hh-source`.
- **Direct Mode**: Point `OTEL_EXPORTER_OTLP_ENDPOINT` directly to `https://api.honeyhive.ai/opentelemetry/v1/traces` to bypass the local Docker Collector.
