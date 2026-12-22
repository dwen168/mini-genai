# Conversation Manager (CM) Architecture

## Overview

`genai-cm` (Port `4004`, `OTEL_SERVICE_NAME=genai-cm`) is the shared **multi-channel Conversation Manager** of `mini-genai`.

- **Conversational Channels** (Web UI, CLI, future Slack/Mobile bots) talk to `genai-cm` via `@mini-genai/sdk` (`client.conversations.send()`).
- **Non-Conversational Callers** (batch pipelines, webhooks, A2A sub-agents, offline eval runners) bypass `genai-cm` and call `genai-guardrails` (`:4001`) + `genai-gateway` (`:4000`) directly via `@mini-genai/sdk`.
- **Hybrid Safety**: `genai-cm` runs general inbound guardrail checks (`baseline` + L2 `llm_judge`) before routing, Layer-3 agents and direct callers invoke `genai-guardrails` (`:4001`) to get a signed `x-guardrail-token`, and `genai-gateway` (`:4000`) enforces FinOps daily quotas + mandatory `baseline` fallback for unattested calls.

Diagram source: [cm-architecture.drawio](cm-architecture.drawio)

---

## Responsibilities of `genai-cm` ([cmService.js](../genai-platform/src/services/cmService.js))

1. **General Conversational Rule Check**
   - Calls `genai-guardrails` (`:4001/v1/guardrails/evaluate`) before routing or storing the turn.
   - Blocks disallowed inputs with HTTP `403` (and records the blocked turn in SQLite `conversation_turns` for Session Flow observability) without forwarding to downstream agents.

2. **Dynamic Intent & Agent Routing (via `genai-registry :4006`)**
   - Calls `POST http://localhost:4006/v1/registry/resolve` (with local fallback if Registry is offline) to dynamically resolve the target agent and apply its Registry-configured `defaultModel`, `fallbackModel`, and `guardrailTemplate`:
     - `agents/polish-agent` (`:4010`): article polishing/rewriting (multi-turn style selection).
     - `agents/calculator-agent` (`:4011`): math/calculation (calls `mcps/calculator-mcp` on `:4020`).
     - `agents/stock-advisor-agent` (`:4012`): primary stock analysis orchestrator (discovers sub-agents `stock-technical-agent` `:4013`, `stock-fundamental-agent` `:4014`, and `stock-scoring-agent` `:4015` via `genai-registry`).
     - `agents/stock-technical-agent` (`:4013`) & `agents/stock-fundamental-agent` (`:4014`): can also be routed directly by `genai-cm` when the user asks specifically for technical or fundamental analysis.
     - `agents/tenant-agent` (`:4005`): `support-agent`, `coding-agent`, or `general-agent` (with RAG + MCP tools).
     - Any newly registered agent in the Console **Agent Registry** tab works automatically without changing CM code.

3. **Shared Multi-Channel Session Store & Human Handoff (`eject / transfer`)**
   - Exposes `GET / POST / DELETE /v1/conversations/*` to maintain per-`sessionId` `history[]`, `channels[]`, `activeAgent`, and `status` (`open` / `handed_off`), and persists turn metadata to SQLite (`conversation_turns` table) for the Platform Console's **Session Flow** animation.
   - Automatically triggers **Human Handoff** (`routedAgent: "human-handoff"`, `queue: "live-agent-queue"`, `handoff: true`) when:
     - The user explicitly requests a human agent (`"human agent"` / `"live agent"` / `"transfer to human"`),
     - `genai-registry` finds no suitable/enabled agent (`no_agent_found` / `requested_agent_unavailable`),
     - The downstream agent is unreachable or returns a 5xx failure (`agent_unavailable`, including when a required A2A sub-agent is deleted/disabled in Registry), or
     - The agent indicates it cannot answer (`agent_unable_to_answer`).
   - Records `cm.handoff = true` and `cm.handoff_reason` in OTel spans.

4. **Agent Invocation & Distributed Tracing**
   - Propagates W3C OTel `traceparent` to the target agent, which uses `@mini-genai/sdk` to invoke `genai-guardrails` (`:4001`), `genai-gateway` (`:4000`), `genai-llm-proxy` (`:4002`), and `genai-eval` (`:4003`) under the exact same `traceId`.
