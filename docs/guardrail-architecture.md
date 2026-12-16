# Guardrails Architecture (Mode A: SDK + Centralised Policy Engine)

## Overview

`mini-genai` implements **Mode A (Centralised Enforcement)** for guardrails: applications integrate via the official `@mini-genai/sdk` and declare their chosen **Rule Template** and **App-Specific Custom Rules**, while `genai-platform` merges and enforces the full policy server-side.

This prevents client apps or agents from bypassing safety controls, guarantees a single audit trail in OpenTelemetry/HoneyHive, and keeps app-specific business rules decoupled from the platform codebase.

Diagram source: [guardrail-architecture.drawio](guardrail-architecture.drawio)

## Policy Layering & Precedence

When a request arrives at `genai-platform`, [policyLoader.js](../genai-platform/src/guardrails/policyLoader.js) resolves the effective policy in three layers:

1. **Platform Baseline (`baseline.json`) — Mandatory**
   - Always applied and **cannot be disabled or overridden** by applications.
   - Covers prompt injection detection, high-risk banned keywords, SSN/credit card PII redaction, and global max prompt length.
2. **Rule Template (`templates/<name>.json`) — Reusable**
   - Predefined platform templates that apps can opt into (e.g., `default`, `customer-support`).
   - `customer-support.json` adds phone number redaction and tightens `maxPromptChars` to `2000`.
3. **App Custom Rules (`app/guardrails.rules.json`) — Business-Specific**
   - Maintained inside each app repository and passed through `@mini-genai/sdk`.
   - For example, `app/guardrails.rules.json` blocks competitor mentions (`chatbot_block_competitors`) and redacts internal ticket IDs (`TICKET-xxxxx`).

Effective `maxPromptChars` is always `min(baseline, template, envMax)` so an app can tighten limits but never loosen platform safety bounds.

## Execution Flow

1. **App & SDK (`app/` + `sdk/`)**:
   - The chatbot loads [guardrails.rules.json](../app/guardrails.rules.json) via `loadGuardrailRulesFile()` and initializes `createGenAIClient()`.
   - Calls `genai.chat.completions(...)` (or `genai.guardrails.evaluate(...)` for standalone checks), sending `{ template, customRules }` alongside the request.
2. **Input Guardrails (`runInputGuardrails`)**:
   - Evaluates all `input` and `both` rules from `baseline + template + app`.
   - Decisions:
     - `block` → Immediately returns HTTP `403 guardrail_violation` without calling the LLM.
     - `redact` → Masks sensitive values (e.g., `[REDACTED_EMAIL]`, `[REDACTED_PHONE]`, `[REDACTED_TICKET]`) before forwarding to the LLM Proxy.
     - `allow` → Forwards unchanged.
3. **LLM Proxy (`invokeLLM`)**:
   - Only invoked if input guardrails allow the request.
4. **Output Guardrails (`runOutputGuardrails`)**:
   - Scans the model response against `output` and `both` rules to redact leaked PII/tokens or block policy violations.
5. **Observability (`OpenTelemetry -> HoneyHive`)**:
   - Both `guardrails.input` and `guardrails.output` spans record `guardrail.template`, `guardrail.app_rules_count`, `guardrail.decision`, and `guardrail.findings_count`, exported via OTLP/HTTP to the OTel Collector and HoneyHive.
