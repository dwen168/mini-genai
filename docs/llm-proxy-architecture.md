# LLM Proxy Architecture (`genai-llm-proxy`)

## Overview

`genai-llm-proxy` (Port `4002`, `OTEL_SERVICE_NAME=genai-llm-proxy`) is the centralized **model routing, resilience, and provider adapter** microservice of `mini-genai` (mirroring the Portkey LLM Gateway data-plane provider layer).

- **`genai-gateway` (`:4000`)** routes all agent/application LLM completions through `genai-llm-proxy` (`POST /v1/proxy/completions` with `x-platform-internal-token`) so that provider credentials, retry/fallback policies, dynamic model discovery, and OpenTelemetry GenAI semantic conventions are managed in one place.
- **`genai-guardrails` (`:4001`)** L2 `llm_judge` ([engine.js](../genai-platform/src/guardrails/engine.js)) imports and calls `invokeLLM()` from [llmProxy.js](../genai-platform/src/proxy/llmProxy.js) **in-process** rather than over HTTP to `:4002`, reusing the same retry/fallback, provider adapters, and `llm.proxy.<provider>` OTel spans. (Note: `genai-eval` currently executes heuristic evaluation without calling `genai-llm-proxy`.)

Diagram source: [llm-proxy-architecture.drawio](llm-proxy-architecture.drawio)

---

## 1. Perimeter Lock & Resilience Flow

```mermaid
sequenceDiagram
    autonumber
    participant Ext as External Caller / Agent (Bypass)
    participant GW as genai-gateway (:4000)
    participant PX as genai-llm-proxy (:4002)
    participant LLM as Ollama / OpenAI / Google / Mock

    rect rgb(254, 226, 226)
        Note over Ext,PX: Direct Access Blocked (Forces all callers through Gateway + Guardrails)
        Ext->>PX: POST /v1/proxy/completions (no x-platform-internal-token)
        PX-->>Ext: 403 direct_proxy_forbidden
    end

    rect rgb(240, 253, 244)
        Note over GW,LLM: Authorized Gateway Flow (After Hybrid Guardrails Passed)
        GW->>PX: POST /v1/proxy/completions (header: x-platform-internal-token)
        PX->>PX: Verify token == PLATFORM_INTERNAL_SECRET
        PX->>LLM: Attempt primary model (up to retries + 1)
        alt Primary succeeds
            LLM-->>PX: Completion + usage
            PX-->>GW: 200 OK (fallbackUsed: false)
        else Primary fails & fallbackModel configured
            PX->>LLM: Invoke fallbackModel
            LLM-->>PX: Fallback completion
            PX-->>GW: 200 OK (fallbackUsed: true, fallbackFrom)
        end
    end
```

---

## 2. Core Components

1. **Service Entrypoint ([llmProxyService.js](../genai-platform/src/services/llmProxyService.js))**:
   - `POST /v1/proxy/completions`: Enforces **`x-platform-internal-token`** (`PLATFORM_INTERNAL_SECRET`, returning `403 direct_proxy_forbidden` to prevent external callers from bypassing `genai-gateway` and Guardrails), validates `messages`, wraps the call in `llm_proxy.service.completions` OTel span, and delegates to `invokeLLM()`.
   - `GET /v1/models`: Combines static `MODEL_CATALOG` entries (`mock`, `openai`, `google`) with live **Ollama auto-discovery** (`GET <OLLAMA_BASE_URL>/api/tags` with 1.5s timeout).
   - `GET / PUT /v1/proxy/providers`: Reads and updates runtime provider settings (`ollama.baseUrl`, `openai.baseUrl` / `apiKey`, `google.baseUrl` / `apiKey`) in memory (`config.providers`) from the Platform Console **Models & Routing** tab (proxied via `genai-gateway`).

2. **Resilience & Routing Engine ([llmProxy.js](../genai-platform/src/proxy/llmProxy.js))**:
   - **`invokeLLM()`**: Executes up to `retries + 1` attempts against the primary `modelId` (`provider/model`).
   - **Automatic Fallback**: If all primary attempts fail and `fallbackModel` is specified (and differs from `modelId`), automatically routes to `fallbackModel` and returns `fallbackUsed: true`, `fallbackFrom`, and `primaryError`.

3. **Provider Adapters ([providers.js](../genai-platform/src/proxy/providers.js))**:
   - `mock` (`callMock`): Deterministic zero-dependency demo responses (`mock/demo`).
   - `ollama` (`callOllama`): Local Ollama `/api/chat` adapter.
   - `openai` (`callOpenAI`): OpenAI-compatible `/chat/completions` adapter (also supports OpenAI-compatible endpoints via custom `baseUrl`).
   - `google` (`callGoogle`): Google Gemini `generateContent` REST adapter.

---

## 3. Observability & OTel GenAI Semantic Conventions

Each upstream provider attempt creates a child span `llm.proxy.<provider>` carrying:
- `gen_ai.system`, `gen_ai.request.model`, `llm.model_id`, `gen_ai.request.temperature`
- `gen_ai.prompt`, `gen_ai.completion`
- `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.total_tokens`
- `llm.latency_ms`
- Multi-tenant & correlation attributes: `agent.id`, `session.id`, `tenant.business_unit`, `tenant.client_id`, `tenant.workspace_id`

All spans are exported via OTLP/HTTP (`BatchSpanProcessor`) to `genai-otel-collector` (`:4318`), which persists them into `genai-platform/data/platform.db` (`spans` table) and optionally forwards to HoneyHive.
