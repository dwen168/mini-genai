# mini-genai

A lightweight, centralised GenAI platform demo with **3 independent microservices**, an official **Node.js SDK**, **Mode A Guardrails**, and **distributed OpenTelemetry tracing to HoneyHive**:

- **Centralised Platform (`genai-platform/`)**:
  - `genai-gateway` (`:4000`) — Public API gateway & request orchestrator
  - `genai-guardrails` (`:4001`) — Policy engine (`baseline + template + app customRules`)
  - `genai-llm-proxy` (`:4002`) — Model router for Ollama, OpenAI, Google Gemini, and `mock/demo`
- **Platform SDK (`sdk/`)**: `@mini-genai/sdk` client package (`createGenAIClient`, `loadGuardrailRulesFile`)
- **Node.js Chatbot (`app/`)**: Web UI (`:3000`) + CLI integrated via `@mini-genai/sdk` and `app/guardrails.rules.json`
- **Documentation (`docs/`)**:
  - [Architecture Overview](docs/architecture.md) ([draw.io](docs/architecture.drawio))
  - [Guardrails Architecture (Mode A)](docs/guardrail-architecture.md) ([draw.io](docs/guardrail-architecture.drawio))
  - [OpenTelemetry & HoneyHive Architecture](docs/otel-architecture.md) ([draw.io](docs/otel-architecture.drawio))
  - [Setup & Demo Guide](docs/setup.md)
