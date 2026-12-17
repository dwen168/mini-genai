# Setup & Demo Guide

## Prerequisites
- Node.js 20+ (tested on Node 26)
- Docker (optional, for running the local OpenTelemetry Collector)
- Ollama (optional, for local models — `genai-llm-proxy` auto-discovers installed Ollama models)
- OpenAI / Google Gemini / HoneyHive API keys (optional — `mock/demo` works out of the box)

## 1. Configure & Start `genai-platform` (6 Microservices)

```bash
cd genai-platform
cp .env.example .env
npm install
npm start
```

`npm start` launches all 6 independent processes via [startAll.js](../genai-platform/src/startAll.js):
- `genai-gateway` on `http://localhost:4000` (Portkey-style: multi-tenant headers, rate limits, retry/fallback, no content inspection)
- `genai-guardrails` on `http://localhost:4001` (caller-invoked guardrails)
- `genai-llm-proxy` on `http://localhost:4002` (provider routing + retry/fallback)
- `genai-eval` on `http://localhost:4003` (offline + async online eval)
- `genai-cm` on `http://localhost:4004` (Conversation Manager)
- `genai-agent` on `http://localhost:4005` (Tenant Agent Runtime: RAG + MCP tools)

You can also run each service individually in separate terminals:
```bash
npm run start:guardrails
npm run start:proxy
npm run start:eval
npm run start:gateway
npm run start:cm
```

### Optional: Configure Real Providers
Edit `genai-platform/.env`:
- **Ollama**: Ensure Ollama is running (`ollama serve`) and pull a model (e.g., `ollama pull gemma3:4b`). `GET /v1/models` automatically lists all installed Ollama models.
- **L2 Semantic Guardrail Judge**: Configure `GUARDRAILS_LLM_MODEL` in `genai-platform/.env` (defaults to `ollama/gemma3:4b`; can be set to `openai/gpt-4o` or any configured model).
- **OpenAI**: Set `OPENAI_API_KEY=sk-...`.
- **Google Gemini**: Set `GOOGLE_API_KEY=...`.

## 2. Optional: Start OpenTelemetry Collector -> HoneyHive

1. Set `HONEYHIVE_API_KEY` and `HONEYHIVE_PROJECT` in `genai-platform/.env`.
2. Start the collector:
   ```bash
   cd genai-platform
   docker compose up -d
   ```
3. Traces emitted by all 5 services to `http://localhost:4318/v1/traces` will be logged by the collector's `debug` exporter and forwarded to HoneyHive.

> **Direct export alternative**: If you don't want to run Docker, set `OTEL_EXPORTER_OTLP_ENDPOINT=https://api.honeyhive.ai/opentelemetry/v1/traces` and `HONEYHIVE_API_KEY=...` in `genai-platform/.env`.

## 3. Start the Node.js Chatbot (`app/`)

In a second terminal:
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
5. **Offline & Online Eval**:
   - Run offline regression suite: `curl -X POST http://localhost:4000/v1/eval/offline -H "Content-Type: application/json" -d '{"dataset":"chatbot-golden","model":"mock/demo"}'`
   - Inspect live async online evals: `curl http://localhost:4000/v1/eval/runs`
6. **Distributed Trace Inspection**: Search the `traceId` in your console logs or HoneyHive dashboard to see spans across `genai-cm`, `genai-gateway`, `genai-guardrails`, `genai-llm-proxy`, and `genai-eval`.
