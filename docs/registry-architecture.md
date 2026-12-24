# Agent & MCP Registry Architecture (`genai-registry`)

## Overview

`genai-registry` (Port `4006`, `OTEL_SERVICE_NAME=genai-registry`) is the **Control Plane Directory & Dynamic Service Discovery Registry** for Agents and MCP servers of `mini-genai`. (Business Applications are registered separately in **`genai-app-registry`**, Port `4007`, [appRegistryService.js](../genai-platform/src/services/appRegistryService.js).)

All `a2a_subagent` entries (`stock-technical-agent`, `stock-fundamental-agent`, `stock-scoring-agent`) are marked `cmRoutable: false` so Conversation Manager routes all stock queries through `stock-advisor-agent` (`a2a_orchestrator`), preventing sub-agent routing hijacks.

All Layer-3 **Agents** (conversational, A2A orchestrators, A2A sub-agents) and **MCP Tool Servers** (`calculator-mcp`) are persisted in SQLite (`genai-platform/data/platform.db`, table `agent_registry`). At runtime, `genai-cm`, A2A orchestrators, and MCP-calling agents query `genai-registry` dynamically instead of hardcoding endpoints, models, or routing rules.

Diagram source: [registry-architecture.drawio](registry-architecture.drawio)

---

## 1. End-to-End Request Routing & Dynamic Discovery Flow

```mermaid
flowchart TD
    User["1. User Request (Web / CLI / API)<br/>e.g. 'analyze NVDA stock' or 'calculate 7*9' or 'human agent'"] --> CM["2. genai-cm (:4004)<br/>Inbound Guardrail Check"]
    CM -->|"POST /v1/registry/resolve<br/>{ message, requestedAgent }"| Reg["3. genai-registry (:4006)<br/>resolve endpoint"]
    Reg -->|"SELECT * FROM agent_registry<br/>WHERE enabled = 1"| DB[("4. SQLite platform.db<br/>agent_registry table")]
    DB -->|"Return enabled rows:<br/>endpoint_url + handle_path -> invokeUrl,<br/>default_model, guardrail_template,<br/>intent_keywords, cm_routable"| Reg

    Reg --> CheckHandoff{"5a. User asked for<br/>human agent?"}
    CheckHandoff -->|Yes| Handoff["Human Handoff<br/>live-agent-queue (handoff=true)"]
    CheckHandoff -->|No| CheckExplicit{"5b. Explicit requestedAgent<br/>provided?"}
    CheckExplicit -->|"Found & enabled"| Matched["6. Return matched Agent<br/>{ invokeUrl, defaultModel, guardrailTemplate }"]
    CheckExplicit -->|"Missing / disabled"| Handoff
    CheckExplicit -->|None| CheckKw{"5c. Keyword match across<br/>cm_routable=1 agents<br/>(sub-agent > orchestrator > std)"}
    CheckKw -->|Matched| Matched
    CheckKw -->|No match| CheckGeneral{"5d. general-agent<br/>enabled?"}
    CheckGeneral -->|Yes| Matched
    CheckGeneral -->|No| Handoff

    Matched -->|"7. CM calls invokeUrl<br/>with defaultModel || callerModel"| Target{"8. Target Agent Type"}
    Target -->|"calculator-agent (:4011)"| CalcMCP["GET /v1/registry/agents/calculator-mcp<br/>-> http://localhost:4020/mcp/tools/call"]
    Target -->|"stock-advisor-agent (:4012)"| A2A["GET /v1/registry/agents/:subId<br/>-> stock-technical / fundamental / scoring"]
    Target -->|"tenant-agent / polish-agent"| DirectAgent["Agent handles via @mini-genai/sdk<br/>(Guardrails -> Gateway -> LLM Proxy -> Eval)"]

    CalcMCP -->|"404 / disabled"| Handoff
    A2A -->|"404 / disabled"| Handoff
```

---

## 2. How Dynamic Service Discovery Works Step-by-Step

1. **Single Source of Truth in SQLite (`agent_registry`)**:
   - Defined in [localDb.js](../genai-platform/src/db/localDb.js). Every row stores `agent_id`, `endpoint_url`, `handle_path`, `health_url`, `agent_type` (`conversational` | `a2a_orchestrator` | `a2a_subagent` | `mcp_server` | `non_conversational`), `default_model`, `fallback_model`, `guardrail_template`, `intent_keywords_json`, `capabilities_json`, `cm_routable`, and `enabled`.
   - On startup, `seedDefaultAgents()` pre-populates **10 built-in entries** (9 Agents + `calculator-mcp`).
   - `mapAgentRow()` dynamically computes `invokeUrl = endpoint_url + handle_path` (e.g. `http://localhost:4012/handle` or `http://localhost:4020/mcp/tools/call`).

2. **Runtime Lookup (No Static Hardcoding)**:
   - **CM Intent Routing**: [cmService.js](../genai-platform/src/services/cmService.js) calls `POST /v1/registry/resolve`. `genai-registry` queries SQLite for `enabled = 1` entries, filters `cm_routable = 1` for keyword routing, and returns the winning entry's `invokeUrl` and `defaultModel`.
   - **A2A Sub-Agent Discovery**: [stock-advisor-agent/server.js](../agents/stock-advisor-agent/server.js) calls `GET /v1/registry/agents/:agentId` for `stock-technical-agent`, `stock-fundamental-agent`, and `stock-scoring-agent`. If any sub-agent is deleted or disabled in the Registry, it fails immediately (no silent fallback to hardcoded ports) so CM triggers **Human Handoff**.
   - **MCP Tool Discovery**: [calculator-agent/server.js](../agents/calculator-agent/server.js) calls `GET /v1/registry/agents/calculator-mcp` to obtain `http://localhost:4020/mcp/tools/call`.

3. **Live Control Plane Updates**:
   - Editing an entry in the Platform Console **Agent Registry** tab (`PUT /v1/registry/agents/:agentId`) updates SQLite immediately. The very next request picks up the new `invokeUrl`, `defaultModel`, `intentKeywords`, or `enabled` flag without restarting `genai-cm` or any orchestrator.

---

## 3. Core APIs ([registryService.js](../genai-platform/src/services/registryService.js))

- `GET /health`: Service health and count of registered entries.
- `GET /v1/registry/agents`: Lists entries (supports `?enabledOnly=true`, `?cmRoutableOnly=true`, and `?checkHealth=true` which deduplicates shared `healthUrl`s and probes `/health` with a 1.2s timeout).
- `GET /v1/registry/agents/:agentId`: Fetches a single Agent or MCP server definition (`404` if missing).
- `POST /v1/registry/agents` & `PUT /v1/registry/agents/:agentId`: Registers or updates an Agent / MCP server.
- `DELETE /v1/registry/agents/:agentId`: Removes an entry from `agent_registry`.
- `POST /v1/registry/resolve`: Resolves the target agent for CM and emits an OTel span `registry.resolve` with `registry.matched_agent` or `registry.handoff_reason`.
