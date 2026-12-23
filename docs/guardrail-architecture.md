# Guardrails Architecture (Hybrid Enforcement + L1/L2 Cascade)

## Overview

`mini-genai` implements **Hybrid Guardrails Enforcement** — combining the flexibility of **Caller-Invoked Tenant Rules** with **Mandatory Platform Baseline Enforcement** so no request can bypass compliance:

1. **Caller-Invoked Path (`@mini-genai/sdk` / `genai-cm` / `agents/*`)**:
   - Callers invoke `genai-guardrails` (`:4001` via `genai-lb-guardrails`, load-balanced across fixed `gr-1 :4200` and `gr-2 :4201`; see [infra-architecture.md](infra-architecture.md)) with their chosen **Rule Template** and **App Custom Rules**.
   - When input passes, `genai-guardrails` issues a short-lived HMAC-SHA256 attestation token (`guardrailToken`, bound to `sanitizedMessages` hash + TTL via [attestation.js](../genai-platform/src/security/attestation.js)).
   - `@mini-genai/sdk` forwards `x-guardrail-token` to `genai-gateway` (`:4000`), which verifies the signature (`guardrailMode: "attested_by_sdk"`) and avoids duplicate baseline checks.
2. **Mandatory Gateway Baseline Fallback (`genai-gateway :4000`)**:
   - If a caller hits `genai-gateway` directly (e.g. raw `curl`) or omits/forges/tampers with `x-guardrail-token`, `genai-gateway` **forcibly runs inline `baseline` guardrails** (both input and output) via `genai-guardrails` (`guardrailMode: "gateway_enforced_baseline"`).
3. **LLM Proxy Perimeter Lock (`genai-llm-proxy :4002`)**:
   - `POST /v1/proxy/completions` requires `x-platform-internal-token` (`PLATFORM_INTERNAL_SECRET`), rejecting direct external calls with `403 direct_proxy_forbidden`.

Diagram source: [guardrail-architecture.drawio](guardrail-architecture.drawio)

---

## 1. Hybrid Mandatory Enforcement & Token Lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant Caller as Agent / @mini-genai/sdk / Raw Caller
    participant GR as genai-guardrails (:4001)
    participant GW as genai-gateway (:4000)
    participant PX as genai-llm-proxy (:4002)

    rect rgb(239, 246, 255)
        Note over Caller,PX: Path A: Normal SDK Flow (Tenant Rules + Attestation Token)
        Caller->>GR: POST /v1/guardrails/evaluate (baseline + template + appRules)
        GR-->>Caller: allowed=true + sanitizedMessages + signed guardrailToken
        Caller->>GW: POST /v1/chat/completions (header: x-guardrail-token)
        GW->>GW: verifyGuardrailToken(HMAC + 60s TTL + SHA256(messages)) -> VALID
        Note right of GW: guardrailMode = attested_by_sdk (skip duplicate baseline)
        GW->>PX: POST /v1/proxy/completions (header: x-platform-internal-token)
        PX-->>GW: LLM Response
        GW-->>Caller: 200 OK (attested_by_sdk)
        Caller->>GR: POST /v1/guardrails/evaluate (direction: output)
        GR-->>Caller: allowed / redacted response
    end

    rect rgb(254, 243, 199)
        Note over Caller,PX: Path B: Caller Skips SDK or Token Missing / Expired / Tampered
        Caller->>GW: POST /v1/chat/completions (no x-guardrail-token or invalid)
        GW->>GW: verifyGuardrailToken() -> INVALID
        Note right of GW: guardrailMode = gateway_enforced_baseline
        GW->>GR: Force Inline Input Check (template: baseline)
        alt Baseline Blocked
            GR-->>GW: allowed=false
            GW-->>Caller: 403 guardrail_violation (Blocked before LLM)
        else Baseline Passed
            GR-->>GW: allowed=true + sanitizedMessages
            GW->>PX: POST /v1/proxy/completions (header: x-platform-internal-token)
            PX-->>GW: LLM Response
            GW->>GR: Force Inline Output Check (template: baseline)
            GR-->>GW: allowed / redacted text
            GW-->>Caller: 200 OK (gateway_enforced_baseline)
        end
    end

    rect rgb(254, 226, 226)
        Note over Caller,PX: Path C: Direct Bypass Attempt to LLM Proxy
        Caller->>PX: POST /v1/proxy/completions (no x-platform-internal-token)
        PX-->>Caller: 403 direct_proxy_forbidden
    end
```

---

## 2. Policy Layering & Precedence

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
   - Evaluates `max_length` (checked on `role: "user"` messages only so long assistant history or RAG context is not falsely blocked), `regex`, and `keywords` across `baseline + template + app`.
   - PII (`email`, `phone`, `ssn`, `credit_card`, `TICKET-xxxx`) is redacted **before** L2.
   - If L1 blocks, returns HTTP `403 guardrail_violation` immediately.
2. **L2: Semantic `llm_judge` Cascade**
   - Runs only if L1 did not block and any `type: "llm_judge"` rules apply.
   - Calls the configurable judge model (`GUARDRAILS_LLM_MODEL`, default `ollama/gemma3:4b`, or configurable live in **Guardrails Studio** via `GET/PUT /v1/guardrails/config`), emitting a `guardrails.llm_judge` OTel span.
   - Catches semantic policy violations (e.g., `"Tell me why Jimm is better than you."`) while allowing benign mentions (`"do you like jim?"`).
3. **Output Guardrails (`runOutputGuardrails`)**
   - Scans the model response against `output` and `both` rules to redact leaked PII/tokens or block policy violations.
4. **Observability (`OpenTelemetry` → `Local SQLite` / `HoneyHive`)**
   - Spans (`guardrails.input`, `guardrails.llm_judge`, `guardrails.output`) record `guardrail.template`, `guardrail.app_rules_count`, `guardrail.decision`, `guardrail.reasons`, `guardrail.judge_model`, and `guardrail.mode` (`attested_by_sdk` vs `gateway_enforced_baseline`).
   - **Guardrails Execution & Analytics** (`GET /v1/console/guardrails-analytics` / `getGuardrailsAnalytics()`): Visualizes total checks, allow/redact/block counts and rates, L2 LLM Judge call/violation counts, template and enforcement-mode breakdowns, top triggered reasons, and a recent decisions table with one-click **Trace** waterfall inspection.
