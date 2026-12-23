# LLM Gateway & FinOps Architecture (`genai-gateway`)

## Overview

`genai-gateway` (exposed publicly on Port `4000` via `genai-lb`, backed by an autoscaled pool of `gw-1 :4100`, `gw-2 :4101`, `gw-3 :4102`, `OTEL_SERVICE_NAME=genai-gateway`) is the centralized **Data Plane & Control Plane Gateway** of `mini-genai` (modeled after Portkey LLM Gateway). Each instance stamps `x-gateway-instance` on responses; RPM rate limiting is per instance while FinOps daily quotas live in shared SQLite WAL (see [infra-architecture.md](infra-architecture.md)).

It enforces **multi-tenancy**, **RPM rate limiting**, **FinOps daily tenant quotas & cost metering**, **Hybrid Guardrails attestation/fallback**, **authenticated routing to `genai-llm-proxy`**, **async Online Eval**, and serves the **Platform Console UI** (`http://localhost:4000/`).

Diagram source: [gateway-architecture.drawio](gateway-architecture.drawio)

---

## 1. Request Execution Pipeline (`POST /v1/chat/completions`)

```mermaid
flowchart TD
    Req["Incoming Request<br/>(SDK / Agent / Raw HTTP)"] --> Headers["1. Extract Multi-Tenant Headers<br/>x-business-unit, x-client-id, x-workspace-id"]
    Headers --> RPM{"2. Workspace RPM<br/>Rate Limit Check"}
    RPM -->|Exceeded| Err429R["429 rate_limit_exceeded"]
    RPM -->|Pass| FinOps{"3. FinOps Daily Quota<br/>checkAndConsumeDailyQuota(workspaceId)<br/>(Default: 10 req/day)"}
    FinOps -->|Exceeded| Err429Q["429 daily_quota_exceeded<br/>(Cut off before Guardrails L2 & LLM)"]
    FinOps -->|Pass| Attest{"4. Verify x-guardrail-token<br/>(HMAC + 60s TTL + SHA256(messages))"}
    Attest -->|Valid| ModeSDK["guardrailMode = attested_by_sdk"]
    Attest -->|"Missing / Invalid"| ForceIn["guardrailMode = gateway_enforced_baseline<br/>Force inline baseline input check (:4001)"]
    ForceIn -->|Blocked| Err403["403 guardrail_violation"]
    ForceIn -->|Allowed| ModeGW["Proceed with sanitizedMessages"]
    ModeSDK --> Proxy["5. Forward to genai-llm-proxy (:4002)<br/>with x-platform-internal-token"]
    ModeGW --> Proxy
    Proxy --> OutCheck{"6. If gateway_enforced_baseline:<br/>Force inline baseline output check (:4001)"}
    OutCheck -->|Blocked| Err403
    OutCheck -->|Pass| Meter["7. Record Token Usage & Est. Cost (SQLite)<br/>+ Fire-and-forget Online Eval (:4003)"]
    Meter --> Resp["200 OK + platform_meta (finops, guardrailMode, traceId)"]
```

---

## 2. Core Capabilities ([gatewayService.js](../genai-platform/src/services/gatewayService.js))

1. **Multi-Tenant Isolation & RPM Rate Limiting**:
   - Extracts `x-business-unit`, `x-client-id`, and `x-workspace-id` into OTel span attributes (`tenant.*`).
   - Sliding-window per-workspace RPM limiter (`GATEWAY_RATE_LIMIT_RPM`, overridable via `x-rate-limit-rpm`).

2. **FinOps Daily Quota, Immutable Usage Log & Analytics ([localDb.js](../genai-platform/src/db/localDb.js))**:
   - **Mutable Quota Bucket (`tenant_quotas` + `tenant_usage_daily`)**: Enforced **before** LLM execution (default `__default__ = 10 req/day`). Once a workspace reaches its daily limit, `genai-gateway` cuts off LLM authorization with `429 daily_quota_exceeded`. Resetting today's quota zeroes out `tenant_usage_daily` while keeping the workspace visible.
   - **Immutable Usage Audit Log (`usage_events`)**: Append-only event table recording every call (`trace_id`, `session_id`, `workspace_id`, `agent_id`, `model`, `total_tokens`, `estimated_cost_usd`, `latency_ms`, `status_code`, `guardrail_mode`, `blocked_reason`, `created_at`) — **never erased by quota resets**.
   - Control Plane APIs: `GET /v1/finops/quotas`, `PUT /v1/finops/quotas/:workspaceId`, `POST /v1/finops/usage/:workspaceId/reset`, and `GET /v1/finops/analytics` (hourly trend & per-agent usage frequency).

3. **Hybrid Guardrails Decision Gate (Decoupled from LLM Proxy)**:
   - **`genai-gateway` owns the Hybrid Decision Gate** (while `genai-guardrails` executes the actual L1/L2 rules, and `genai-llm-proxy` has **no knowledge of Guardrails or `x-guardrail-token`**):
     - **Valid `x-guardrail-token`** ([attestation.js](../genai-platform/src/security/attestation.js)): marks `guardrailMode = "attested_by_sdk"` and skips duplicate baseline checks.
     - **Missing / expired / tampered token**: marks `guardrailMode = "gateway_enforced_baseline"` and forcibly runs `baseline` (input + output) via `genai-guardrails` (`:4001`) before/after calling Proxy.

```mermaid
flowchart LR
    In["Request enters genai-gateway (:4000)"] --> Gate{"Hybrid Decision Gate<br/>verifyGuardrailToken(x-guardrail-token)"}
    Gate -->|"Valid (HMAC + 60s TTL + msg hash)"| SDK["guardrailMode = attested_by_sdk<br/>(Skip duplicate baseline)"]
    Gate -->|"Missing / Expired / Tampered"| Force["guardrailMode = gateway_enforced_baseline<br/>Force baseline input+output via :4001"]
    Force -->|Blocked| Block["403 guardrail_violation"]
    SDK --> Proxy["Forward to genai-llm-proxy (:4002)<br/>+ x-platform-internal-token<br/>(Proxy has no knowledge of Guardrails)"]
    Force -->|Allowed| Proxy
```

4. **Internal Proxy Auth & Console UI**:
   - Attaches `x-platform-internal-token` when calling `genai-llm-proxy` (`:4002`) — Proxy only enforces this internal service token and never inspects Guardrail tokens or FinOps quotas.
   - Serves the **Platform Console UI** (`http://localhost:4000/`) and proxies Control Plane endpoints for **Agent Registry**, **Guardrails Studio**, **Eval Studio**, **LLM Proxy**, and **FinOps & Quotas**.
