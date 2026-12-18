# mini-genai

A lightweight, centralised GenAI platform demo with **5 shared PaaS microservices**, **3 standalone Agents (`agents/`)**, an **MCP Server (`mcps/`)**, an official **Node.js SDK**, **Caller-Invoked Guardrails**, **Offline/Online Eval**, and **Local SQLite + OpenTelemetry tracing**:

- **Centralised PaaS Platform (`genai-platform/`)**:
  - `genai-cm` (`:4004`) — Multi-channel Conversation Manager (shared session memory, inbound rule check, intent routing)
  - `genai-gateway` (`:4000`) — Portkey-style LLM Gateway + Console UI (`http://localhost:4000/`) (no content inspection; multi-tenant headers, rate limits, retry/fallback)
  - `genai-guardrails` (`:4001`) — Caller-invoked Policy Engine (`baseline + template + app customRules`, L1 + L2 `llm_judge`)
  - `genai-llm-proxy` (`:4002`) — Model router for Ollama (auto-discovered), OpenAI, Google Gemini, and `mock/demo`
  - `genai-eval` (`:4003`) — Offline & Online Evaluation service
- **Standalone Agents (`agents/`)** (all call `genai-platform` via `@mini-genai/sdk`, and can run via CM or direct):
  - `tenant-agent` (`:4005`) — `support-agent`, `coding-agent`, `general-agent` (Tenant RAG + tools)
  - `polish-agent` (`:4010`) — Article Polish Agent (asks style: business/humorous/formal/concise)
  - `calculator-agent` (`:4011`) — Calculator Agent (calls `mcps/calculator-mcp`)
- **MCP Servers (`mcps/`)**:
  - `calculator-mcp` (`:4020`) — Arithmetic MCP tool server (`POST /mcp/tools/call`)
- **Platform SDK (`sdk/`)**: `@mini-genai/sdk` client package (`createGenAIClient`, `loadGuardrailRulesFile`)
- **Node.js Chatbot (`app/`)**: Web UI (`:3000`) + CLI integrated via `@mini-genai/sdk` and `app/guardrails.rules.json`
- **Documentation (`docs/`)**:
  - [Architecture Overview](docs/architecture.md) ([draw.io](docs/architecture.drawio))
  - [Conversation Manager Architecture](docs/cm-architecture.md) ([draw.io](docs/cm-architecture.drawio))
  - [Guardrails Architecture (Mode A)](docs/guardrail-architecture.md) ([draw.io](docs/guardrail-architecture.drawio))
  - [Evaluation Architecture](docs/eval-architecture.md) ([draw.io](docs/eval-architecture.drawio))
  - [OpenTelemetry & HoneyHive Architecture](docs/otel-architecture.md) ([draw.io](docs/otel-architecture.drawio))
  - [Setup & Demo Guide](docs/setup.md)

## Project Structure

```text
mini-genai/
├── README.md
├── app/                                      # Demo Node.js Chatbot (Web UI + CLI)
│   ├── .env.example
│   ├── guardrails.rules.json                 # App-specific guardrail rules (extends customer-support)
│   ├── package.json
│   ├── public/
│   │   └── index.html                        # Browser chat UI (Port 3000)
│   └── src/
│       ├── cli.js                            # Terminal CLI chatbot (channel: "cli")
│       └── server.js                         # Express BFF calling @mini-genai/sdk
├── agents/                                   # Standalone Layer-3 Agents (use @mini-genai/sdk)
│   ├── tenant-agent/                         # Port 4005 (support, coding, general + RAG)
│   ├── polish-agent/                         # Port 4010 (article polish + style selection)
│   └── calculator-agent/                     # Port 4011 (calls mcps/calculator-mcp)
├── mcps/                                     # External MCP Tool Servers
│   └── calculator-mcp/                       # Port 4020 (calculate tool)
├── sdk/                                      # @mini-genai/sdk client package
│   ├── package.json
│   └── src/
│       └── index.js                          # GenAIPlatformClient (conversations, guardrails, chat)
├── genai-platform/                           # Centralised Shared PaaS (5 microservices)
│   ├── .env.example
│   ├── docker-compose.yml                    # Local OTel Collector container
│   ├── package.json
│   ├── otel/
│   │   └── otel-collector-config.yaml        # OTel Collector -> HoneyHive OTLP pipeline
│   ├── public/
│   │   └── index.html                        # GenAI Platform Console UI (http://localhost:4000/)
│   └── src/
│       ├── config.js                         # Service ports, URLs, provider & gateway config
│       ├── startAll.js                       # Multi-process launcher for all 5 PaaS services
│       ├── db/
│       │   └── localDb.js                    # Local SQLite (node:sqlite) for traces & eval_runs
│       ├── telemetry/
│       │   └── instrumentation.js            # OTel NodeSDK (--import pre-load)
│       ├── guardrails/
│       │   ├── engine.js                     # L1 deterministic + L2 llm_judge engine
│       │   ├── policyLoader.js               # Merges baseline + template + app customRules
│       │   └── templates/
│       │       ├── baseline.json             # Mandatory platform baseline (cannot be disabled)
│       │       ├── default.json              # Default template
│       │       └── customer-support.json     # Customer support template
│       ├── proxy/
│       │   ├── llmProxy.js                   # Retry, fallback, and GenAI OTel span wrapper
│       │   └── providers.js                  # Ollama, OpenAI, Google Gemini, and Mock adapters
│       ├── eval/
│       │   ├── evaluators.js                 # Offline & Online evaluation metrics
│       │   └── datasets/
│       │       └── chatbot-golden.json       # Golden regression dataset for Offline Eval
│       └── services/
│           ├── cmService.js                  # genai-cm (:4004) — Conversation Manager
│           ├── gatewayService.js             # genai-gateway (:4000) — Portkey-style Gateway + Console
│           ├── guardrailsService.js          # genai-guardrails (:4001) — Policy evaluation API
│           ├── llmProxyService.js            # genai-llm-proxy (:4002) — Model discovery & routing
│           ├── evalService.js                # genai-eval (:4003) — Offline & Online Eval API
│           └── requestLogger.js              # Shared traceId-correlated JSON logger
└── docs/                                     # Architecture docs & draw.io diagrams
    ├── architecture.md / .drawio
    ├── cm-architecture.md / .drawio
    ├── guardrail-architecture.md / .drawio
    ├── eval-architecture.md / .drawio
    ├── otel-architecture.md / .drawio
    └── setup.md
```
