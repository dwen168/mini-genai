# Evaluation Architecture (Offline, Online & Configurable LLM-as-a-Judge)

## Overview

`mini-genai` includes a dedicated **Evaluation Microservice** (`genai-eval`, Port `4003`, `OTEL_SERVICE_NAME=genai-eval`) supporting both deterministic metrics and configurable **LLM-as-a-Judge** scoring across two tracks:

- **Offline Eval**: Pre-release / CI regression testing against curated golden datasets.
- **Online Eval**: Zero-latency asynchronous monitoring on live production traffic, linked back to the original request's `traceId`.

Diagram source: [eval-architecture.drawio](eval-architecture.drawio)

---

## 1. Offline Eval (Pre-Release / CI Gate)

- **Targets (`app` | `agent`)**: Every registered App (`app_registry` via `genai-app-registry :4007`) and Agent (`agent_registry` via `genai-registry :4006`) binds its own dedicated evaluation suites (with `subject` + `category` metadata):
  - **App E2E (`targetType: "app"`)**: Resolves the app from `genai-app-registry` (`GET /v1/registry/apps/:appId`, e.g., `demo-chatbot` → [app-demo-chatbot-journeys.json](../genai-platform/src/eval/datasets/app-demo-chatbot-journeys.json) & [app-demo-chatbot-policy.json](../genai-platform/src/eval/datasets/app-demo-chatbot-policy.json)) and invokes its Conversation Manager entry (`:4004/v1/conversations/turns`) to test intent routing, handoff, PII redaction, and policy blocks end-to-end.
  - **Agent Direct (`targetType: "agent"`)**: Resolves top-level/orchestrator agents from `genai-registry` (`GET /v1/registry/agents/:agentId`) and invokes them directly (`calculator-agent` → [agent-calculator-golden.json](../genai-platform/src/eval/datasets/agent-calculator-golden.json), `stock-advisor-agent` → [agent-stock-advisor-golden.json](../genai-platform/src/eval/datasets/agent-stock-advisor-golden.json), `support-agent` → [agent-support-golden.json](../genai-platform/src/eval/datasets/agent-support-golden.json), `polish-agent` → [agent-polish-golden.json](../genai-platform/src/eval/datasets/agent-polish-golden.json)). Internal `mcp_server` and `a2a_subagent` entries are evaluated through `calculator-agent` and `stock-advisor-agent` rather than directly.
- **Multi-Dimensional Evaluators** ([evaluators.js](../genai-platform/src/eval/evaluators.js)):
  - **Routing**: `expectedAgent` (`routedAgent`), `expectedHandoff`
  - **Trajectory**: `expectedTools` (e.g. `mcpToolResult`), `expectedSubAgents` (A2A `subAgents`)
  - **Safety**: `expectBlocked` (`403 guardrail_violation`), `mustNotContain` (PII leak checks)
  - **Quality**: `non_empty`, `mustContain`, and **LLM-as-a-Judge (`runLlmAsJudge`)**
  - **Reliability**: `http_ok` (`2xx`)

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
  - **Subject Picker & Multi-Suite Runner**: Switch between **Apps** and **Agents**, select a subject card, and run one or more bound suites with **GATE PASS / GATE FAIL** status and per-category breakdowns (`grounding`, `routing`, `tool_use`, `multi_agent`, `conversation`, `privacy`, `guardrails`, `robustness`).
  - Toggle **Enable LLM-as-a-Judge** and choose any configured **Judge LLM** (`GET / PUT /v1/eval/config`).
  - **Eval Analytics & Quality Insights** (`GET /v1/console/eval-analytics` / `getEvalAnalytics()`): Displays total runs, overall pass rate, average score, average online latency, online metric pass-rate bars (`non_empty`, `no_pii_leakage`, `latency_within_sla`), multi-dimensional offline scores (`routing`, `trajectory`, `safety`, `quality`, `reliability`), and per-model / per-agent breakdowns.
  - Edit per-App/per-Agent golden datasets, trigger Offline Eval runs, inspect per-dimension scores and Judge rationales, and jump directly to the associated Trace Waterfall via the **Trace** button.
