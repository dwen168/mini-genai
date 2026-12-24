# Setup & Demo Guide

## Prerequisites
- Node.js 20+ (tested on Node 26)
- Docker (optional, for running the local OpenTelemetry Collector)
- Ollama (optional, for local models — `genai-llm-proxy` auto-discovers installed Ollama models)
- OpenAI / Anthropic / Google Gemini / HoneyHive API keys (optional — `mock/demo` works out of the box)

## 1. Configure & Start `genai-platform` (7 Shared PaaS Services)

```bash
cd genai-platform
cp .env.example .env
npm install
npm start
```

`npm start` launches the full runtime via [startAll.js](../genai-platform/src/startAll.js), including L7 load balancers, autoscaled Gateway / fixed Guardrails pools, single-instance platform services, and (unless `START_COMPONENTS=platform` is set) the MCP server, all 7 standalone agents, and the Chatbot web app:
- `genai-lb` on `http://localhost:4000` → autoscaled `genai-gateway` pool (`gw-1 :4100`, `gw-2 :4101`, `gw-3 :4102`) + Platform Console UI (including **Infrastructure** tab)
- `genai-lb-guardrails` on `http://localhost:4001` → fixed `genai-guardrails` pool (`gr-1 :4200`, `gr-2 :4201`, L1 + L2 `llm_judge`)
- `genai-llm-proxy` on `http://localhost:4002` (provider routing + retry/fallback, requires `x-platform-internal-token`)
- `genai-eval` on `http://localhost:4003` (offline + async online eval)
- `genai-cm` on `http://localhost:4004` (Conversation Manager)
- `genai-registry` on `http://localhost:4006` (Agent & MCP Registry)
- `genai-otel-collector` on `http://localhost:4318` (OTLP/HTTP receiver → SQLite `spans`)

## 1b. Start Standalone Agents (`agents/`) & MCP Servers (`mcps/`)

In separate terminals:
```bash
cd mcps/calculator-mcp && npm install && npm start            # Port 4020
cd agents/tenant-agent && npm install && npm start            # Port 4005 (support/coding/general)
cd agents/polish-agent && npm install && npm start            # Port 4010 (article polish)
cd agents/calculator-agent && npm install && npm start        # Port 4011 (uses calculator-mcp)
cd agents/stock-technical-agent && npm install && npm start   # Port 4013 (A2A sub-agent)
cd agents/stock-fundamental-agent && npm install && npm start # Port 4014 (A2A sub-agent)
cd agents/stock-scoring-agent && npm install && npm start     # Port 4015 (A2A sub-agent)
cd agents/stock-advisor-agent && npm install && npm start     # Port 4012 (A2A primary orchestrator)
```

You can also run each platform service individually in separate terminals:
```bash
npm run start:guardrails
npm run start:proxy
npm run start:eval
npm run start:gateway
npm run start:cm
npm run start:registry
npm run start:otel
```

### Optional: Configure Real Providers (`.env` or Console UI)
You can configure providers in `genai-platform/.env` **or** live in the **LLM Proxy** tab of the Platform Console (`http://localhost:4000/`):
- **Ollama**: Ensure Ollama is running (`ollama serve`) and pull a model (e.g., `ollama pull gemma3:4b`). `GET /v1/models` automatically lists all installed Ollama models.
- **L2 Semantic Guardrail Judge**: Configure `GUARDRAILS_LLM_MODEL` in `.env` or in **Guardrails Studio** (defaults to `ollama/gemma3:4b`; can be set to `openai/gpt-4o` or any configured model).
- **Cloud Providers (OpenAI / Anthropic / Google Gemini)**: Set API keys in `.env` (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`) or configure them via the **LLM Proxy** tab (stored in SQLite).

## 2. Optional: Start OpenTelemetry Collector -> HoneyHive

1. Set `HONEYHIVE_API_KEY` and `HONEYHIVE_PROJECT` in `genai-platform/.env`.
2. Start the collector:
   ```bash
   cd genai-platform
   docker compose up -d
   ```
3. Traces emitted by all 6 services to `http://localhost:4318/v1/traces` will be logged by the collector's `debug` exporter and forwarded to HoneyHive.

> **Direct export alternative**: If you don't want to run Docker, set `OTEL_EXPORTER_OTLP_ENDPOINT=https://api.honeyhive.ai/opentelemetry/v1/traces` and `HONEYHIVE_API_KEY=...` in `genai-platform/.env`.

## 3. Start the Node.js Chatbot (`app/`)

In another terminal:
```bash
cd app
cp .env.example .env
npm install
npm start
```

Open `http://localhost:3000` in your browser. `app/` connects to `genai-cm` (`:4004`) and `genai-gateway` (`:4000`) using `@mini-genai/sdk` and its own [guardrails.rules.json](../app/guardrails.rules.json).

### Or use the CLI chatbot (even sharing a session with Web!)
```bash
cd app
npm run cli
# Or share a specific sessionId across channels:
SESSION_ID=shared-demo npm run cli
```

## 4. Demo Scenarios

1. **Normal request & Agent Routing**: Select `mock/demo` (or any local `ollama/*` model) and click **Normal**. Observe `agent=general-agent`, `turns=2`, and `traceId`.
2. **Template + App Redaction**: Click **Test Template + App Redaction**. Notice CM routes to `support-agent`, email & phone are masked by `customer-support`, and `TICKET-12345` is masked as `[REDACTED_TICKET]`.
3. **App Custom Rule Block**: Click **Test App Custom Rule Block**. Blocked with HTTP `403` by `chatbot_block_competitors`.
4. **CM General Guardrail / Baseline Block**: Click **Test Baseline Injection Block**. Blocked with HTTP `403` before reaching the LLM.
5. **A2A Stock Analysis**: Ask e.g. `"Analyze NVDA stock over the past 3 months"`. CM routes to `stock-advisor-agent` (`:4012`), which delegates via A2A to `stock-technical-agent` (`:4013`), `stock-fundamental-agent` (`:4014`), and `stock-scoring-agent` (`:4015`)—all sharing one `traceId`. Asking specifically for `"technical analysis of NVDA"` routes directly to `stock-technical-agent`.
6. **Human Handoff (`eject / transfer`)**: Send `"Please transfer me to a human agent"` (or `"human agent"`), or disable/delete an agent in **Agent Registry** and trigger it. CM automatically hands off to `live-agent-queue` (`handoff=true`) with full context preserved and `cm.handoff=true` recorded in OTel.
7. **Offline & Online Eval**:
   - Run App E2E regression suite: `curl -X POST http://localhost:4000/v1/eval/offline -H "Content-Type: application/json" -d '{"targetType":"app","targetId":"demo-chatbot","dataset":"app-e2e-golden","model":"mock/demo"}'`
   - Inspect live async online evals: `curl http://localhost:4000/v1/eval/runs`
8. **Platform Console UI & Distributed Trace Inspection**:
   - Open **`http://localhost:4000/`** (no HoneyHive API key needed — backed by `genai-otel-collector :4318` + local **SQLite** `genai-platform/data/platform.db`):
     - **Overview**: Live status of all 7 PaaS services and `agents/tenant-agent`.
     - **Sessions**: Track any customer `sessionId` turn-by-turn (routed agents, guardrails, RAG/MCP hits, and components touched).
     - **Session Flow**: Enter a `sessionId` to animate the exact runtime path from SQLite traces + `conversation_turns` (supports **Pause / Resume**, dashed direct/CLI bypass paths, block reason details, and A2A sub-agent paths).
     - **Traces**: Click any `traceId` to inspect the hierarchical, proportional-bar OTel waterfall across all services.
     - **Guardrails Studio**: Edit `baseline`, `default`, `customer-support` rules, configure L2 `llm_judge`, and test in the sandbox.
     - **Eval Studio**: Select Target (`App` or `Agent`, auto-loading its bound golden dataset like `app-e2e-golden` or `agent-calculator-golden`), toggle **LLM-as-a-Judge**, run multi-dimensional Offline Eval, and inspect per-dimension + Online Eval analytics.
     - **Models & Routing**: Configure Ollama / OpenAI / Google Gemini API keys, base URLs, default models, and test provider connectivity.
     - **Agent Registry**: Register/edit agents & MCP servers, probe live `/health` status, configure intent keywords & A2A capabilities, and bind per-agent Default LLM & Guardrail templates.
     - **FinOps & Quotas**: View per-workspace daily request count (default `10` req/day), tokens, estimated USD cost, immutable `usage_events` hourly trends & agent usage frequency, and adjust or reset quotas.
