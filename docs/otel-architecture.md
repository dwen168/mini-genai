# OpenTelemetry & Observability Architecture

## Overview

`mini-genai` uses **OpenTelemetry (OTel)** across the **6 shared PaaS microservices** (`genai-cm`, `genai-gateway`, `genai-guardrails`, `genai-llm-proxy`, `genai-eval`, `genai-registry`) and propagates W3C `traceparent` HTTP headers through standalone Layer-3 agents in `agents/` (`tenant-agent`, `polish-agent`, `calculator-agent`, `stock-advisor-agent`, and its A2A sub-agents `stock-technical-agent`, `stock-fundamental-agent`, `stock-scoring-agent`) via `@mini-genai/sdk`, stitching every hop—including A2A delegation—into a single distributed trace tree stored in **Local SQLite** (or exported to **HoneyHive** / **OTel Collector**).

Diagram source: [otel-architecture.drawio](otel-architecture.drawio)

---

## 1. Per-Service Instrumentation (`--import` + Monkey-Patching)

In [genai-platform/src/startAll.js](../genai-platform/src/startAll.js) (and individual `start:*` scripts in [genai-platform/package.json](../genai-platform/package.json)), each of the 6 instrumented platform microservices (`genai-cm`, `genai-guardrails`, `genai-registry`, `genai-gateway`, `genai-llm-proxy`, `genai-eval`; `genai-otel-collector :4318` runs uninstrumented as the telemetry sink) starts with:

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

Standalone agents under `agents/` import [`@mini-genai/sdk/otel`](../sdk/src/otel.js) as their first statement before `express` is loaded. This initializes `NodeSDK` with OTLP/HTTP export to `genai-otel-collector` (`:4318`) and auto-instruments incoming `http`/`express` requests and outgoing `fetch` calls, automatically extracting and propagating `traceparent` across CM → Agent → A2A Sub-Agents → Gateway.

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
            ├── [genai-gateway] genai.gateway.chat_completion (FinOps Quota + Hybrid Guardrail Gate)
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

- **CM (`cmService.js`)**: `cm.session_id`, `cm.channel`, `cm.user_prompt`, `cm.routed_agent`, `cm.registry_resolved`, `cm.general_guardrail_blocked`, `cm.handoff`, `cm.handoff_reason`, `cm.attempted_agent`.
- **Registry (`registryService.js`)**: `registry.matched_agent`, `registry.handoff_reason`.
- **Gateway (`gatewayService.js`)**: `tenant.business_unit`, `tenant.client_id`, `tenant.workspace_id`, `agent.id`, `session.id`, `llm.requested_model`, `llm.fallback_used`, `llm.fallback_from`, `gateway.rate_limited`, `finops.daily_limit`, `finops.daily_used`, `finops.quota_exceeded`, `guardrail.mode` (`attested_by_sdk` / `gateway_enforced_baseline`), `guardrail.attestation_reason`, `guardrail.blocked`, `guardrail.output_blocked`.
- **Guardrails (`guardrailsService.js` & `guardrails/engine.js`)**: `agent.id`, `session.id`, `guardrail.direction`, `guardrail.template`, `guardrail.app_rules_count`, `guardrail.enabled`, `guardrail.decision` (`allow` / `redact` / `block`), `guardrail.findings_count`, `guardrail.reasons`, `guardrail.rule_id`, plus `guardrails.llm_judge` child span (`guardrail.judge_model`, `guardrail.judge_violation`) when L2 semantic judge runs.
- **LLM Proxy (`llmProxy.js`)**: OpenTelemetry GenAI semantic conventions (`gen_ai.system`, `gen_ai.request.model`, `llm.model_id`, `gen_ai.request.temperature`, `gen_ai.prompt`, `gen_ai.completion`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens`, `llm.latency_ms`) plus `agent.id`, `session.id`, `tenant.business_unit`, `tenant.client_id`, `tenant.workspace_id`.
- **Eval (`evalService.js`)**: `eval.online` / `eval.offline` spans with `eval.mode`, `eval.dataset`, `eval.model`, `eval.total_cases`, `eval.passed_cases`, `eval.pass_rate`, `eval.target_trace_id`, `eval.overall_score`, `eval.passed`, `eval.metric.non_empty`, `eval.metric.no_pii_leakage`, `eval.metric.latency_within_sla`.
- **Log Correlation (`requestLogger.js`)**: Shared middleware reads `trace.getActiveSpan()?.spanContext()?.traceId` and attaches `service` + `traceId` to every structured JSON log line.

---

## 4. OTel Collector Pipeline (`:4318`) & Local SQLite Storage

To faithfully simulate a production OTel Collector pipeline without requiring Docker or a HoneyHive API key:

1. **OTLP Batch Export from Services & Agents**: [instrumentation.js](../genai-platform/src/telemetry/instrumentation.js) configures `BatchSpanProcessor` + `OTLPTraceExporter` (`http://localhost:4318/v1/traces`) on all 6 instrumented microservices (`genai-cm`, `genai-gateway`, `genai-guardrails`, `genai-llm-proxy`, `genai-eval`, `genai-registry`), and [`@mini-genai/sdk/otel`](../sdk/src/otel.js) configures the same OTLP/HTTP export for all 7 standalone agents under `agents/`, ignoring `/v1/traces` itself to prevent self-tracing loops. Services and agents do **not** write directly to SQLite `spans`.
2. **Local OTel Collector (`genai-otel-collector`, Port `4318`)**: [otelCollectorService.js](../genai-platform/src/services/otelCollectorService.js) runs uninstrumented as the centralized OTLP/HTTP receiver (`POST /v1/traces`), decodes `resourceSpans` / `scopeSpans` / `spans`, and persists them to SQLite `spans` via [localDb.js](../genai-platform/src/db/localDb.js) (while optionally forwarding to HoneyHive when `HONEYHIVE_API_KEY` is set).
3. **Platform Console UI (`http://localhost:4000/`)**:
   - **Traces & Waterfall** (`/v1/console/traces` & `/v1/console/traces/:traceId`): Renders the proportional distributed span waterfall across all 6 services.
   - **Session Flow Animation** (`GET /v1/console/sessions/:sessionId`): Reconstructs per-turn flow steps directly from the `spans` table in SQLite (filtering by `cm.session_id` / `session.id`) to replay the actual runtime path (including CM routing, Registry lookup, Guardrails blocks, Gateway, LLM Proxy, Eval, and A2A sub-agent calls).
4. **Production Equivalent**: In production, `otel-collector` exports to **ClickHouse** (used by HoneyHive/Langfuse) or **S3 + DuckDB**, while relational configs/datasets live in **PostgreSQL**. For containerized Collector testing, [docker-compose.yml](../genai-platform/docker-compose.yml) is also provided.

---

## 5. End-to-End Walkthrough Example (Session → Trace → Span → Log → OTLP → SQLite)

Suppose a user in Chatbot (`http://localhost:3000`) opens a chat window (`sessionId = "web-a1b2c3d4"`) and sends `"Hello! Tell me what you can do."`:

```mermaid
flowchart LR
    User["User Chat<br/>sessionId: web-a1b2c3d4"] -->|"POST /v1/conversations/turns"| CM["genai-cm (:4004)<br/>Creates traceId + Root Span<br/>JSON Log: { service, traceId }"]
    CM -->|"W3C traceparent<br/>00-traceId-spanId-01"| Guard["genai-guardrails (:4001)<br/>& genai-registry (:4006)"]
    CM -->|"W3C traceparent"| Agent["agents/tenant-agent (:4005)<br/>Forwards traceparent via SDK"]
    Agent -->|"SDK + traceparent"| GW["genai-gateway (:4000)<br/>-> Proxy (:4002) & Eval (:4003)"]

    CM -.->|"BatchSpanProcessor<br/>OTLP/HTTP JSON :4318"| Col["genai-otel-collector (:4318)<br/>Decodes resourceSpans<br/>Extracts session.id"]
    Guard -.->|"OTLP/HTTP :4318"| Col
    GW -.->|"OTLP/HTTP :4318"| Col

    Col -->|"insertSpans()"| DB[("SQLite platform.db<br/>spans table<br/>(trace_id, span_id, parent_span_id, session_id)")]
    DB -->|"Group by trace_id -> Tree"| WF["Console: Trace Waterfall"]
    DB -->|"Filter by session_id -> Turns"| SF["Console: Sessions & Flow"]
```

### Step 1: Root Span & `AsyncLocalStorage` Inside `genai-cm` (`:4004`)
1. `genai-cm` receives `POST /v1/conversations/turns`.
2. OTel's auto-instrumented `http`/`express` creates the Root Span (`spanId = "1111aaaa..."`, `parentSpanId = null`) and generates **`traceId = "067c6462b37ed324a19becf2642cef15"`**.
3. `cmService.js` starts `cm.conversation_turn` (`spanId = "2222bbbb..."`, `parentSpanId = "1111aaaa..."`) and tags it with `cm.session_id = "web-a1b2c3d4"`.
4. **Log Correlation**: `requestLogger.js` reads the active span from `AsyncLocalStorage` and writes a JSON log line carrying both `service` and `traceId`:
   ```json
   {"ts":"2026-12-22T00:05:00.120Z","level":"info","service":"genai-cm","traceId":"067c6462b37ed324a19becf2642cef15","method":"POST","path":"/v1/conversations/turns","status":200,"durationMs":1983.8}
   ```

### Step 2: Cross-Service Propagation via W3C `traceparent`
1. When `genai-cm` calls `genai-guardrails` (`:4001`), `genai-registry` (`:4006`), or `agents/tenant-agent` (`:4005`) via `fetch`, OTel's patched `fetch` automatically injects the W3C **`traceparent`** header:
   ```http
   traceparent: 00-067c6462b37ed324a19becf2642cef15-2222bbbb00000000-01
   ```
   *(Format: `<version>-<32-hex traceId>-<16-hex parentSpanId>-<traceFlags>`)*
2. `genai-guardrails` and `genai-registry` extract `traceId` and `parentSpanId` automatically via their auto-instrumented `http` layer—continuing the **exact same `traceId`**.
3. `agents/tenant-agent` (uninstrumented) reads `req.header('traceparent')` and passes it into `@mini-genai/sdk`, which forwards `traceparent` to `genai-guardrails` (`:4001`) and `genai-gateway` (`:4000`), which in turn forwards it to `genai-llm-proxy` (`:4002`) and async `genai-eval` (`:4003`).

### Step 3: Batch Export Over OTLP/HTTP JSON (`:4318/v1/traces`)
Each of the 6 instrumented platform microservices and 7 standalone agents buffers finished spans in `BatchSpanProcessor` (`scheduledDelayMillis: 400`) and sends an **OTLP/HTTP JSON** `ExportTraceServiceRequest` to `http://localhost:4318/v1/traces`:

```json
{
  "resourceSpans": [
    {
      "resource": {
        "attributes": [
          { "key": "service.name", "value": { "stringValue": "genai-gateway" } }
        ]
      },
      "scopeSpans": [
        {
          "spans": [
            {
              "traceId": "067c6462b37ed324a19becf2642cef15",
              "spanId": "5555eeee00000000",
              "parentSpanId": "4444dddd00000000",
              "name": "genai.gateway.chat_completion",
              "startTimeUnixNano": "1797895689833000000",
              "endTimeUnixNano": "1797895691783000000",
              "attributes": [
                { "key": "session.id", "value": { "stringValue": "web-a1b2c3d4" } },
                { "key": "agent.id", "value": { "stringValue": "general-agent" } },
                { "key": "guardrail.mode", "value": { "stringValue": "attested_by_sdk" } }
              ],
              "status": { "code": 0 }
            }
          ]
        }
      ]
    }
  ]
}
```

### Step 4: Collector Ingestion & SQLite Persistence (`otelCollectorService.js`)
1. `genai-otel-collector` (`:4318`) receives `POST /v1/traces` (plain JSON or `gzip`).
2. `parseOtlpTracePayload()` decodes `resource.attributes['service.name']`, converts nanosecond timestamps into `startTimeMs` and `durationMs`, flattens OTLP typed attributes (`stringValue` / `intValue` / `boolValue`), and extracts `sessionId = attrs['session.id'] || attrs['cm.session_id']`.
3. `insertSpans(rows)` writes every span into `genai-platform/data/platform.db` (`spans` table, indexed on `trace_id`, `session_id`, and `created_at`).

### Step 5: Reconstructing Views in Admin Console (`:4000`)
- **Hierarchical Trace Waterfall** (`GET /v1/console/traces/:traceId`): Groups all rows sharing `trace_id` and builds a parent→child tree via `span_id` and `parent_span_id`. Highlights error spans (`statusCode === 2`) with a red row tint, red timeline bar, and `ERR` badge. Includes a **Key spans only** toggle button to filter out low-level HTTP verb/network spans (`GET`/`POST`/`middleware`/`router`) while preserving error spans, keeping at least one key span per participating service, and re-parenting surviving spans to their nearest visible ancestor. (Console config endpoints `/v1/proxy/providers`, `/v1/eval/config`, and `/v1/guardrails/config` are ignored in `instrumentation.js` to avoid page-refresh trace noise.)
- **Multi-Turn Session Journey & Animation** (`GET /v1/console/sessions/:sessionId`): Queries `WHERE session_id = 'web-a1b2c3d4'` to gather every `trace_id` (Turn #1, Turn #2, ...) belonging to that chat session, linking business conversations directly to underlying microservice traces and JSON logs.

