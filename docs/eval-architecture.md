# Evaluation Architecture (Offline, Online & Configurable LLM-as-a-Judge)

## Overview

`mini-genai` includes a dedicated **Evaluation Microservice** (`genai-eval`, Port `4003`, `OTEL_SERVICE_NAME=genai-eval`) supporting both deterministic metrics and configurable **LLM-as-a-Judge** scoring across two tracks:

- **Offline Eval**: Pre-release / CI regression testing against curated golden datasets.
- **Online Eval**: Zero-latency asynchronous monitoring on live production traffic, linked back to the original request's `traceId`.

Diagram source: [eval-architecture.drawio](eval-architecture.drawio)

---

## 1. Offline Eval (Pre-Release / CI Gate)

- **Endpoint**: `POST /v1/eval/offline` (exposed on `genai-eval:4003` and proxied by `genai-gateway:4000`)
- **Dataset**: [chatbot-golden.json](../genai-platform/src/eval/datasets/chatbot-golden.json) (editable in **Eval Studio**, includes `judgeCriteria` for semantic scoring)
- **Evaluators** ([evaluators.js](../genai-platform/src/eval/evaluators.js)):
  - **Deterministic**: `expected_blocked` (`403`), `http_ok`, `non_empty`, `must_contain:<kw>`, `must_not_contain:<kw>`
  - **LLM-as-a-Judge (`runLlmAsJudge`)**: Optional (`useLlmJudge` / `EVAL_LLM_JUDGE_ENABLED`), calls the selected `judgeModel` (`EVAL_LLM_JUDGE_MODEL`, e.g., `ollama/gemma3:4b` or `openai/gpt-4o`) through `genai-gateway` to score `0.0–1.0` with a rationale.

---

## 2. Online Eval (Live Traffic Monitoring)

1. `genai-gateway` (`:4000`) completes LLM inference and returns the response immediately (0ms eval overhead).
2. In parallel (fire-and-forget), `genai-gateway` posts `{ traceId, agentId, sessionId, model, prompt, response, latencyMs }` to `genai-eval` (`:4003/v1/eval/online`).
3. `genai-eval` computes `non_empty`, `no_pii_leakage`, `latency_within_sla` (`EVAL_LATENCY_SLA_MS=3000`), and—if **LLM-as-a-Judge** is enabled—scores the response asynchronously with the configured Judge LLM.
4. Emits an `eval.online` OTel span carrying `eval.target_trace_id`, `eval.overall_score`, and per-metric attributes.

---

## 3. Eval Studio UI & Local SQLite Persistence

All offline and online runs are persisted in local **SQLite** (`genai-platform/data/platform.db`, `eval_runs` table) via [localDb.js](../genai-platform/src/db/localDb.js).

- **Eval Studio UI (`http://localhost:4000/`)**:
  - Toggle **Enable LLM-as-a-Judge** and choose any configured **Judge LLM** (`GET / PUT /v1/eval/config`).
  - **Eval Analytics & Quality Insights** (`GET /v1/console/eval-analytics` / `getEvalAnalytics()`): Displays total runs, overall pass rate, average score, average online latency, online metric pass-rate bars (`non_empty`, `no_pii_leakage`, `latency_within_sla`), and per-model / per-agent breakdowns.
  - Edit `chatbot-golden.json`, trigger Offline Eval runs, inspect Offline + Async Online Eval scores and Judge rationales, and jump directly to the associated Trace Waterfall via the **Trace** button.
