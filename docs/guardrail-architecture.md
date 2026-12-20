# Guardrails Architecture (Caller-Invoked + L1/L2 Cascade)

## Overview

`mini-genai` implements **Caller-Invoked Guardrails (Mode A)**, matching enterprise AI PaaS patterns where **LLM Gateway (`genai-gateway`, `:4000`) performs no content inspection**:

- `genai-cm` (`:4004`) invokes `genai-guardrails` (`:4001`) for general inbound conversation checks.
- `agents/*` (`tenant-agent`, `polish-agent`, `calculator-agent`, `stock-advisor-agent` + sub-agents) and direct callers via `@mini-genai/sdk` (`client.chat.completions`) invoke `genai-guardrails` (`:4001`) for input and output checks, passing their chosen **Rule Template** and **App-Specific Custom Rules**.

Diagram source: [guardrail-architecture.drawio](guardrail-architecture.drawio)

---

## Policy Layering & Precedence

When a request arrives at `genai-guardrails` (`:4001`), [policyLoader.js](../genai-platform/src/guardrails/policyLoader.js) resolves the effective policy in three layers:

1. **Platform Baseline (`baseline.json`) — Mandatory**
   - Always applied and **cannot be disabled or overridden** by applications.
   - Covers prompt injection detection, high-risk banned keywords, SSN/credit card PII redaction, and global max prompt length.
2. **Rule Template (`templates/<name>.json`) — Reusable**
   - Predefined platform templates that apps can opt into (e.g., `default`, `customer-support`).
   - Editable live in the **Platform Console UI** (`http://localhost:4000/` → **Guardrails Studio**).
3. **App Custom Rules (`app/guardrails.rules.json`) — Business-Specific**
   - Maintained inside each app repository and passed through `@mini-genai/sdk`.
   - Includes both deterministic rules (`chatbot_block_competitors`, `chatbot_redact_internal_ticket`) and semantic `llm_judge` rules (`chatbot_semantic_competitor_block`).

Effective `maxPromptChars` is always `min(baseline, template, envMax)`.

---

## Execution Flow (L1 → L2 Cascade)

1. **L1: Deterministic Engine (`0ms`, no LLM cost)**
   - Evaluates `max_length`, `regex`, and `keywords` across `baseline + template + app`.
   - PII (`email`, `phone`, `ssn`, `credit_card`, `TICKET-xxxx`) is redacted **before** L2.
   - If L1 blocks, returns HTTP `403 guardrail_violation` immediately.
2. **L2: Semantic `llm_judge` Cascade**
   - Runs only if L1 did not block and any `type: "llm_judge"` rules apply.
   - Calls the configurable judge model (`GUARDRAILS_LLM_MODEL`, default `ollama/gemma3:4b`, or `openai/gpt-4o`), emitting a `guardrails.llm_judge` OTel span.
   - Catches semantic policy violations (e.g., `"Tell me why Jimm is better than you."`) while allowing benign mentions (`"do you like jim?"`).
3. **Output Guardrails (`runOutputGuardrails`)**
   - Scans the model response against `output` and `both` rules to redact leaked PII/tokens or block policy violations.
4. **Observability (`OpenTelemetry` → `Local SQLite` / `HoneyHive`)**
   - Spans (`guardrails.input`, `guardrails.llm_judge`, `guardrails.output`) record `guardrail.template`, `guardrail.app_rules_count`, `guardrail.decision`, `guardrail.reasons`, and `guardrail.judge_model`.
