# Setup & Demo Guide

## Prerequisites
- Node.js 20+ (tested on Node 26)
- Docker (optional, for running the local OpenTelemetry Collector)
- Ollama (optional, for local models)
- OpenAI / Google Gemini / HoneyHive API keys (optional — `mock/demo` works out of the box)

## 1. Configure & Start `genai-platform` (3 Microservices)

```bash
cd genai-platform
cp .env.example .env
npm install
npm start
```

`npm start` launches all 3 independent processes via [startAll.js](../genai-platform/src/startAll.js):
- `genai-gateway` on `http://localhost:4000`
- `genai-guardrails` on `http://localhost:4001`
- `genai-llm-proxy` on `http://localhost:4002`

You can also run each service individually in separate terminals:
```bash
npm run start:guardrails
npm run start:proxy
npm run start:gateway
```

### Optional: Configure Real Providers
Edit `genai-platform/.env`:
- **Ollama**: Ensure Ollama is running (`ollama serve`) and pull a model (`ollama pull llama3.2`).
- **OpenAI**: Set `OPENAI_API_KEY=sk-...`.
- **Google Gemini**: Set `GOOGLE_API_KEY=...`.

## 2. Optional: Start OpenTelemetry Collector -> HoneyHive

1. Set `HONEYHIVE_API_KEY` and `HONEYHIVE_PROJECT` in `genai-platform/.env`.
2. Start the collector:
   ```bash
   cd genai-platform
   docker compose up -d
   ```
3. Traces emitted by all 3 services to `http://localhost:4318/v1/traces` will be logged by the collector's `debug` exporter and forwarded to HoneyHive.

> **Direct export alternative**: If you don't want to run Docker, set `OTEL_EXPORTER_OTLP_ENDPOINT=https://api.honeyhive.ai/opentelemetry/v1/traces` and `HONEYHIVE_API_KEY=...` in `genai-platform/.env`.

## 3. Start the Node.js Chatbot (`app/`)

In a second terminal:
```bash
cd app
cp .env.example .env
npm install
npm start
```

Open `http://localhost:3000` in your browser. `app/` connects to `genai-gateway` (`:4000`) using `@mini-genai/sdk` and its own [guardrails.rules.json](../app/guardrails.rules.json).

### Or use the CLI chatbot
```bash
cd app
npm run cli
```

## 4. Demo Scenarios

1. **Normal request**: Select `mock/demo` (or any configured model) and click **Normal**. Observe the response, latency, and `traceId`.
2. **Template + App Redaction**: Click **Test Template + App Redaction**. Email & phone are masked by the `customer-support` template, and `TICKET-12345` is masked by `app/guardrails.rules.json` (`[REDACTED_TICKET]`).
3. **App Custom Rule Block**: Click **Test App Custom Rule Block**. Blocked with HTTP `403` by `chatbot_block_competitors`.
4. **Baseline Injection Block**: Click **Test Baseline Injection Block**. Blocked with HTTP `403` by `baseline.json`.
5. **Distributed Trace Inspection**: Search the `traceId` in your console logs or HoneyHive dashboard to see spans across `genai-gateway`, `genai-guardrails`, and `genai-llm-proxy` sharing the same `traceId`.
