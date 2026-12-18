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
   - Routes each turn to Layer-3 standalone agents:
     - `agents/polish-agent` (`:4010`) for article polishing/rewriting (with multi-turn style selection).
     - `agents/calculator-agent` (`:4011`) for math/calculation (which calls `mcps/calculator-mcp:4020`).
     - `agents/tenant-agent` (`:4005`) for `support-agent`, `coding-agent`, or `general-agent`.
4. **Agent Invocation & Distributed Tracing**
   - Propagates OTel `traceparent` to the target agent, which uses `@mini-genai/sdk` to invoke `genai-guardrails` (`:4001`) and `genai-gateway` (`:4000`) under the exact same `traceId`.
