# Conversation Manager (CM) Architecture

## Overview

`genai-cm` (Port `4004`, `OTEL_SERVICE_NAME=genai-cm`) is the shared **multi-channel Conversation Manager** of `mini-genai`.

- **Conversational Channels** (Web UI, CLI, future Slack/Mobile bots) talk to `genai-cm` via `@mini-genai/sdk` (`client.conversations.send()`).
- **Non-Conversational Agents** (batch pipelines, webhooks, offline eval runners) bypass `genai-cm` and call `genai-gateway` (`:4000`) directly.
- **Double Safety Net**: `genai-cm` runs general conversational rule checks before routing, while `genai-gateway` still enforces `baseline.json` for every path (including direct callers).

Diagram source: [cm-architecture.drawio](cm-architecture.drawio)

---

## Responsibilities of `genai-cm` ([cmService.js](../genai-platform/src/services/cmService.js))

1. **General Conversational Rule Check**
   - Calls `genai-guardrails` (`:4001/v1/guardrails/evaluate`) before routing or storing the turn.
   - Blocks disallowed inputs with HTTP `403` without polluting session history.
2. **Intent / Agent Routing**
   - Routes each turn to a specialized agent profile (`support-agent`, `coding-agent`, or `general-agent`), attaching its `systemPrompt`, `agent_id`, and default guardrail `template`.
   - Callers can also explicitly pin an `agent` in the request.
3. **Shared Multi-Channel Session Store**
   - Maintains `history[]` and `channels[]` per `sessionId` (`POST /v1/conversations/turns`, `GET /v1/conversations/:sessionId`, `DELETE /v1/conversations/:sessionId`).
   - Any channel using the same `sessionId` (e.g., starting on `web` and continuing on `cli`) shares the exact same conversation memory.
4. **Tenant Agent Runtime Invocation & Distributed Tracing**
   - Routes `[systemPrompt, ...history]` to `genai-agent` (`:4005/v1/agents/:agentId/handle`), which performs Tenant RAG + MCP tools + caller-invoked guardrails before calling `genai-gateway` (`:4000/v1/chat/completions`), propagating OTel `traceparent` across `genai-cm` → `genai-agent` → `genai-gateway` → `genai-guardrails` / `genai-llm-proxy` / `genai-eval`.
