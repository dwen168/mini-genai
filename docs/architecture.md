# Mini GenAI Platform — Architecture

## Overview

`mini-genai` demonstrates a centralised GenAI platform split into **3 independent microservices** (`genai-gateway`, `genai-guardrails`, `genai-llm-proxy`). Client applications integrate via `@mini-genai/sdk`, and every request is orchestrated by the Gateway with **Guardrails**, **LLM Proxy routing**, and **distributed OpenTelemetry tracing** to **HoneyHive**.

```mermaid
flowchart LR
    User["User / Browser / CLI"] --> App["Node.js Chatbot (app/)<br/>Port 3000 + @mini-genai/sdk"]
    App -->|"POST /v1/chat/completions<br/>{ template, customRules }"| Gateway["genai-gateway<br/>Port 4000"]

    subgraph Platform["Centralised GenAI Platform (genai-platform/)"]
      Gateway -->|"1. Input Check<br/>3. Output Check<br/>(traceparent)"| Guardrails["genai-guardrails<br/>Port 4001<br/>Baseline + Template + App Rules"]
      Gateway -->|"2. Invoke Model<br/>(traceparent)"| Proxy["genai-llm-proxy<br/>Port 4002<br/>Provider Router & Keys"]
    end

    Proxy --> Ollama["Local Ollama<br/>(ollama/*)"]
    Proxy --> OpenAI["OpenAI API<br/>(openai/*)"]
    Proxy --> Google["Google Gemini API<br/>(google/*)"]
    Proxy --> Mock["Built-in Mock<br/>(mock/demo)"]

    Gateway -.->|"OTLP/HTTP (:4318)"| Collector["OTel Collector<br/>(Docker)"]
    Guardrails -.->|"OTLP/HTTP (:4318)"| Collector
    Proxy -.->|"OTLP/HTTP (:4318)"| Collector
    Collector -.->|"OTLP/HTTP + Bearer Token"| HoneyHive["HoneyHive"]
```

## Components

1. **API Gateway Service (`genai-gateway`, Port `4000`)** — [gatewayService.js](../genai-platform/src/services/gatewayService.js)
   - Single public entry point for apps and `@mini-genai/sdk` (`GET /v1/models`, `GET /v1/guardrails/templates`, `POST /v1/guardrails/evaluate`, `POST /v1/chat/completions`).
   - Orchestrates `Input Guardrails → LLM Proxy → Output Guardrails` over HTTP, propagating OTel `traceparent` headers automatically.

2. **Guardrails Service (`genai-guardrails`, Port `4001`)** — [guardrailsService.js](../genai-platform/src/services/guardrailsService.js)
   - Merges `baseline.json` (mandatory) + `templates/<name>.json` + `app customRules` via [policyLoader.js](../genai-platform/src/guardrails/policyLoader.js).
   - Evaluates input and output payloads (`allow`, `redact`, or `block` HTTP `403`). See [guardrail-architecture.md](guardrail-architecture.md).

3. **LLM Proxy Service (`genai-llm-proxy`, Port `4002`)** — [llmProxyService.js](../genai-platform/src/services/llmProxyService.js)
   - Holds provider credentials and routes `provider/model` requests to Ollama, OpenAI, Google Gemini, or `mock/demo`.
   - Emits OpenTelemetry GenAI semantic attributes (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.*`).

4. **Platform SDK (`@mini-genai/sdk`)** — [sdk/src/index.js](../sdk/src/index.js)
   - Used by client apps to load `guardrails.rules.json` and call `genai-gateway` cleanly (`client.chat.completions`, `client.guardrails.evaluate`, `client.models.list`).

5. **Observability (`OpenTelemetry` → `HoneyHive`)**
   - Each service pre-loads [instrumentation.js](../genai-platform/src/telemetry/instrumentation.js) with its own `OTEL_SERVICE_NAME`, forming a distributed trace across all 3 processes. See [otel-architecture.md](otel-architecture.md).

6. **Demo Chatbot (`app/`, Port `3000`)**
   - Node.js Express web app + CLI client (`npm run cli`) integrated via `@mini-genai/sdk` with its own [guardrails.rules.json](../app/guardrails.rules.json).
