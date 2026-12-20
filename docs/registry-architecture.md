# Agent Registry Architecture (`genai-registry`)

## Overview

`genai-registry` (Port `4006`, `OTEL_SERVICE_NAME=genai-registry`) is the **Control Plane Agent Directory & Governance Registry** of `mini-genai`.

It decouples agent discovery, intent routing, A2A sub-agent lookup, and per-agent LLM/Guardrail configuration from `genai-cm` and primary orchestrators—so adding or reconfiguring an agent no longer requires modifying routing code.

Diagram source: [registry-architecture.drawio](registry-architecture.drawio)

---

## 1. Core Responsibilities ([registryService.js](../genai-platform/src/services/registryService.js))

1. **Agent Directory & CRUD**:
   - `GET /v1/registry/agents`: Lists registered agents (supports `?enabledOnly=true`, `?cmRoutableOnly=true`, and live `?checkHealth=true` probing).
   - `GET /v1/registry/agents/:agentId`: Returns full metadata for a specific agent (endpoint, `handlePath`, `invokeUrl`, `defaultModel`, `fallbackModel`, `guardrailTemplate`, `capabilities`).
   - `POST /v1/registry/agents` & `PUT /v1/registry/agents/:agentId`: Registers or updates an agent live.
   - `DELETE /v1/registry/agents/:agentId`: Removes an agent from the directory.

2. **Dynamic Intent & Capability Resolution (`POST /v1/registry/resolve`)**:
   - Accepts `{ message, requestedAgent, capability }` and resolves the best matching enabled agent in priority order:
     1. User human-handoff intent (`"转人工"` / `"human agent"`) → returns `matchType: "handoff"` (`user_requested_handoff`)
     2. Explicit `requestedAgent` (if missing/disabled → `matchType: "handoff"`, `requested_agent_unavailable`)
     3. `capability` match (for A2A or tool-based discovery)
     4. `intentKeywords` match across `cmRoutable` agents (prioritizing specialized agents before `general-agent`)
     5. Fallback to `general-agent` (if deleted/disabled → `matchType: "handoff"`, `no_agent_found`)
   - Emits an OTel span `registry.resolve` with `registry.matched_agent` or `registry.handoff_reason`.

3. **Live Health Probing**:
   - Deduplicates shared `healthUrl`s (e.g., `tenant-agent :4005` hosts `support-agent`, `coding-agent`, `general-agent`) and probes `/health` with a 1.2s timeout.

4. **Per-Agent LLM & Guardrail Binding**:
   - Each registered agent stores `defaultModel` (empty = inherit from caller, or pin e.g. `ollama/llama3.1:8b` / `openai/gpt-4o`), `fallbackModel`, and `guardrailTemplate`.

---

## 2. Consumers & Data Flow

- **Conversation Manager (`genai-cm :4004`)**: Queries `POST /v1/registry/resolve` on every turn, routes to `agent.invokeUrl`, and passes `agent.defaultModel || callerModel` + `agent.guardrailTemplate`.
- **A2A Primary Orchestrators (`agents/stock-advisor-agent :4012`)**: Queries `GET /v1/registry/agents/:agentId` for `stock-technical-agent`, `stock-fundamental-agent`, and `stock-scoring-agent` to discover their `invokeUrl` and per-agent `defaultModel`. If a sub-agent is deleted or disabled in the Registry, the orchestrator strictly fails rather than falling back to hardcoded ports, allowing `genai-cm` to trigger Human Handoff.
- **Platform Console UI (`http://localhost:4000/`)**: **Agent Registry** tab (proxied via `genai-gateway`) allows admins to register/edit/delete agents, probe health, and bind per-agent LLMs live.

---

## 3. Storage ([localDb.js](../genai-platform/src/db/localDb.js))

- Stored in SQLite `genai-platform/data/platform.db` (`agent_registry` table).
- Automatically seeds the 9 built-in agents on first boot (`support-agent`, `coding-agent`, `general-agent`, `polish-agent`, `calculator-agent`, `stock-advisor-agent`, `stock-technical-agent`, `stock-fundamental-agent`, `stock-scoring-agent`).
