# Evaluation Architecture (Offline Eval & Online Eval)

## Overview

`mini-genai` includes a dedicated **Evaluation Microservice** (`genai-eval`, Port `4003`, `OTEL_SERVICE_NAME=genai-eval`) that supports the industry-standard dual-track evaluation model:

- **Offline Eval**: Pre-release / CI regression testing against curated golden datasets.
- **Online Eval**: Zero-latency asynchronous monitoring on live production traffic, linked back to the original request's `traceId`.

Diagram source: [eval-architecture.drawio](eval-architecture.drawio)

---

## 1. Offline Eval (Pre-Release / CI Gate)

Offline Eval validates prompt changes, model upgrades, or guardrail policy updates before release.

- **Endpoint**: `POST /v1/eval/offline` (exposed on `genai-eval:4003` and proxied by `genai-gateway:4000`)
- **Dataset**: [chatbot-golden.json](../genai-platform/src/eval/datasets/chatbot-golden.json) (includes normal prompts, PII/ticket redaction cases, app custom rule blocks, and baseline injection blocks)
- **Evaluators** ([evaluators.js](../genai-platform/src/eval/evaluators.js)):
  - `expected_blocked` (verifies HTTP `403 guardrail_violation`)
  - `http_ok` & `non_empty`
  - `must_contain:<kw>` & `must_not_contain:<kw>`
- **Output**: Returns `{ runId, dataset, model, totalCases, passedCases, passRate, traceId, results[] }` and emits an `eval.offline` OTel span.

### Example Trigger
```bash
curl -X POST http://localhost:4000/v1/eval/offline \
  -H "Content-Type: application/json" \
  -d '{"dataset":"chatbot-golden","model":"mock/demo"}'
```

---

## 2. Online Eval (Live Traffic Monitoring)

Online Eval continuously scores real user interactions **without adding latency** to the user-facing response.

1. `genai-gateway` (`:4000`) completes Guardrails + LLM Proxy and immediately returns the chat response to `app/`.
2. In parallel (fire-and-forget), `genai-gateway` posts `{ traceId, agentId, sessionId, model, prompt, response, latencyMs }` to `genai-eval` (`:4003/v1/eval/online`).
3. `genai-eval` evaluates:
   - `non_empty`: response is non-empty (`0` or `1`)
   - `no_pii_leakage`: ensures no raw email or SSN leaked (`0` or `1`)
   - `latency_within_sla`: compares `latencyMs` against `EVAL_LATENCY_SLA_MS` (default `3000ms`)
4. Emits an `eval.online` OTel span carrying `eval.target_trace_id`, `eval.overall_score`, and per-metric attributes, and stores the record in `GET /v1/eval/runs`.

---

## 3. Local SQLite Persistence & Eval Studio UI

All offline and online evaluation runs are persisted in the local **SQLite** database (`genai-platform/data/platform.db`, `eval_runs` table) via [localDb.js](../genai-platform/src/db/localDb.js), keeping the demo zero-dependency.

- **Eval Studio UI**: Open `http://localhost:4000/` → **Eval Studio** to edit `chatbot-golden.json`, trigger Offline Eval runs, and inspect Offline + Async Online Eval scores.
- **API**:
```bash
curl http://localhost:4000/v1/eval/runs
```
Returns recent offline and online evaluation runs, each linked to its `targetTraceId` / `traceId` for correlation in the Console Traces tab or HoneyHive.
