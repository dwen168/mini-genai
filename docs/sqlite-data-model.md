# SQLite Data Model (`platform.db`)

Mini GenAI Platform uses Node.js built-in `node:sqlite` (`DatabaseSync`) for local persistence. The schema and all read/write helpers are centralized in [localDb.js](../genai-platform/src/db/localDb.js).

## 1. Storage Configuration & Runtime Behavior

- **Database Path**: Defaults to `genai-platform/data/platform.db`, overridable via the `LOCAL_DB_PATH` environment variable.
- **Concurrency & Durability**:
  - `PRAGMA journal_mode = WAL;` (allows concurrent reads/writes across platform microservice processes)
  - `PRAGMA synchronous = NORMAL;`
  - `timeout: 5000` (ms write-lock busy timeout)
- **Initialization & Migrations**: `getDb()` lazily initializes all 7 tables, indexes, and default seed rows on first access, and performs safe column checks for existing databases (e.g., `spans.session_id`, `agent_registry.eval_dataset`, `app_registry.eval_dataset`).
- **Relationships**: Tables do not declare physical `FOREIGN KEY` constraints; instead, they are logically linked via `trace_id`, `session_id`, `workspace_id`, and `agent_id` so each microservice can persist telemetry and state independently.

---

## 2. Entity Relationship Diagram (Logical)

```mermaid
erDiagram
    spans {
        INTEGER id PK
        TEXT trace_id
        TEXT span_id
        TEXT parent_span_id
        TEXT service_name
        TEXT span_name
        TEXT session_id
        INTEGER status_code
        REAL duration_ms
        INTEGER start_time_ms
        TEXT attributes_json
        TEXT created_at
    }

    eval_runs {
        TEXT run_id PK
        TEXT mode
        TEXT dataset
        TEXT model
        TEXT target_trace_id
        INTEGER passed
        REAL score
        TEXT summary_json
        TEXT created_at
    }

    agent_registry {
        TEXT agent_id PK
        TEXT name
        TEXT description
        TEXT endpoint_url
        TEXT handle_path
        TEXT health_url
        TEXT agent_type
        TEXT default_model
        TEXT fallback_model
        TEXT guardrail_template
        TEXT intent_keywords_json
        TEXT capabilities_json
        INTEGER cm_routable
        INTEGER enabled
        TEXT updated_at
    }

    tenant_quotas {
        TEXT workspace_id PK
        INTEGER daily_request_limit
        INTEGER enabled
        TEXT updated_at
    }

    tenant_usage_daily {
        TEXT workspace_id PK
        TEXT usage_date PK
        INTEGER request_count
        INTEGER total_tokens
        REAL estimated_cost_usd
    }

    usage_events {
        INTEGER id PK
        TEXT trace_id
        TEXT session_id
        TEXT workspace_id
        TEXT business_unit
        TEXT agent_id
        TEXT model
        TEXT provider
        INTEGER prompt_tokens
        INTEGER completion_tokens
        INTEGER total_tokens
        REAL estimated_cost_usd
        REAL latency_ms
        INTEGER status_code
        TEXT guardrail_mode
        TEXT blocked_reason
        TEXT created_at
    }

    spans ||--o{ eval_runs : "trace_id -> target_trace_id"
    spans ||--o{ usage_events : "trace_id / session_id"
    agent_registry ||--o{ usage_events : "agent_id"
    tenant_quotas ||--o{ tenant_usage_daily : "workspace_id"
    tenant_quotas ||--o{ usage_events : "workspace_id"
```

---

## 3. Table Definitions

### 3.1 `spans` — Distributed Tracing & Session Reconstruction

Stores OpenTelemetry spans ingested by `genai-otel-collector` (`:4318`) or written directly by instrumented services in local fallback mode. Powers the **Traces**, **Sessions**, and **Session Flow** views in the Admin Console.

| Column | Type | Constraints / Default | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | Auto-incrementing row ID |
| `trace_id` | `TEXT` | `NOT NULL` | 32-char hex OTel Trace ID |
| `span_id` | `TEXT` | `NOT NULL` | 16-char hex Span ID |
| `parent_span_id` | `TEXT` | Nullable | Parent Span ID (`NULL` for root spans) |
| `service_name` | `TEXT` | `NOT NULL` | Emitting service name (e.g. `genai-cm`, `genai-gateway`, `genai-llm-proxy`) |
| `span_name` | `TEXT` | `NOT NULL` | Operation name (e.g. `genai.gateway.chat_completion`, `guardrails.input`) |
| `session_id` | `TEXT` | Nullable | Session ID (extracted from `s.sessionId`, `session.id`, or `cm.session_id` on insert) |
| `status_code` | `INTEGER` | `DEFAULT 0` | OTel status code (`0` = UNSET/OK, `1` = OK, `2` = ERROR) |
| `duration_ms` | `REAL` | `DEFAULT 0` | Span duration in milliseconds |
| `start_time_ms` | `INTEGER` | `NOT NULL` | Start timestamp in Unix milliseconds |
| `attributes_json` | `TEXT` | `DEFAULT '{}'` | JSON-serialized map of span attributes |
| `created_at` | `TEXT` | `NOT NULL` | Insertion timestamp (ISO-8601) |

**Indexes**:
- `idx_spans_trace_id` (`trace_id`)
- `idx_spans_created_at` (`created_at DESC`)
- `idx_spans_session_id` (`session_id`)

---

### 3.2 `eval_runs` — Online & Offline Evaluation Results

Stores asynchronous online evaluation runs (`online`) and offline dataset benchmark runs (`offline`) executed by `genai-eval` (`:4004`).

| Column | Type | Constraints / Default | Description |
| :--- | :--- | :--- | :--- |
| `run_id` | `TEXT` | `PRIMARY KEY` | Unique evaluation run identifier |
| `mode` | `TEXT` | `NOT NULL` | Evaluation mode (`online` or `offline`) |
| `dataset` | `TEXT` | Nullable | Dataset name for offline benchmarks |
| `model` | `TEXT` | Nullable | Evaluated or judge model identifier |
| `target_trace_id` | `TEXT` | Nullable | Associated `trace_id` for online evaluations |
| `passed` | `INTEGER` | `NOT NULL` | Pass flag (`1` = passed, `0` = failed) |
| `score` | `REAL` | `NOT NULL` | Overall evaluation score |
| `summary_json` | `TEXT` | `NOT NULL` | JSON-serialized metrics and per-case details |
| `created_at` | `TEXT` | `NOT NULL` | Creation timestamp (ISO-8601) |

**Indexes**:
- `idx_eval_runs_created_at` (`created_at DESC`)

---

### 3.3 `agent_registry` — Agent Directory & Per-Agent Bindings

Managed by `genai-registry` (`:4006`), storing metadata, routing keywords, and per-agent LLM / guardrail bindings for conversational agents, A2A sub-agents, and MCP servers.

| Column | Type | Constraints / Default | Description |
| :--- | :--- | :--- | :--- |
| `agent_id` | `TEXT` | `PRIMARY KEY` | Unique agent ID (e.g. `support-agent`, `stock-technical-agent`, `calculator-mcp`) |
| `name` | `TEXT` | `NOT NULL` | Display name |
| `description` | `TEXT` | `DEFAULT ''` | Functional description used for CM routing and Console display |
| `endpoint_url` | `TEXT` | `NOT NULL` | Base service URL (e.g. `http://localhost:4005`) |
| `handle_path` | `TEXT` | `DEFAULT '/handle'` | Invocation path (e.g. `/v1/agents/support-agent/handle`) |
| `health_url` | `TEXT` | `DEFAULT ''` | Health check endpoint URL |
| `agent_type` | `TEXT` | `DEFAULT 'conversational'` | Type: `conversational`, `a2a_subagent`, or `mcp_server` |
| `default_model` | `TEXT` | `DEFAULT ''` | Bound default LLM (`''` inherits from caller) |
| `fallback_model` | `TEXT` | `DEFAULT 'mock/demo'` | Fallback LLM when the default model is unavailable |
| `guardrail_template` | `TEXT` | `DEFAULT 'default'` | Bound guardrail policy template |
| `eval_dataset` | `TEXT` | `DEFAULT ''` | Bound offline evaluation dataset name (e.g. `agent-calculator-golden`) |
| `intent_keywords_json` | `TEXT` | `DEFAULT '[]'` | JSON array of intent keywords for CM routing |
| `capabilities_json` | `TEXT` | `DEFAULT '[]'` | JSON array of capability tags (e.g. `["rag", "mcp"]`) |
| `cm_routable` | `INTEGER` | `DEFAULT 1` | Whether CM can route directly to this entry (`1` = yes, `0` = no; typically `0` for sub-agents and MCP servers) |
| `enabled` | `INTEGER` | `DEFAULT 1` | Active flag (`1` = enabled, `0` = disabled) |
| `updated_at` | `TEXT` | `NOT NULL` | Last updated timestamp (ISO-8601) |

**Seeding**: On startup, `getDb()` runs `seedDefaultAgents(db)` using `INSERT OR IGNORE`, preserving any user edits or custom registrations.

---

### 3.4 `tenant_quotas` — FinOps Daily Quota Policies

Stores per-workspace daily request limits enforced by `genai-gateway`.

| Column | Type | Constraints / Default | Description |
| :--- | :--- | :--- | :--- |
| `workspace_id` | `TEXT` | `PRIMARY KEY` | Workspace ID; `'__default__'` defines the platform-wide fallback policy |
| `daily_request_limit` | `INTEGER` | `NOT NULL DEFAULT 10` | Maximum allowed requests per day |
| `enabled` | `INTEGER` | `NOT NULL DEFAULT 1` | Quota enforcement toggle (`1` = enforced, `0` = disabled) |
| `updated_at` | `TEXT` | `NOT NULL` | Last updated timestamp (ISO-8601) |

**Seeding**: `getDb()` ensures `('__default__', 10, 1, now)` and `('ws-infra-demo', 100000, 0, now)` (exempting the Infrastructure Load Demo from daily quota cutoffs; cleanable via `DELETE /v1/console/infra/demo-data` / `deleteInfraDemoData()`) exist on startup. Workspaces without an explicit row inherit the `__default__` policy via `getEffectiveTenantQuota(workspaceId)`.

---

### 3.5 `tenant_usage_daily` — FinOps Daily Usage Counters

Tracks per-workspace, per-day (`YYYY-MM-DD`) request counts, token consumption, and estimated cost for pre-LLM quota enforcement.

| Column | Type | Constraints / Default | Description |
| :--- | :--- | :--- | :--- |
| `workspace_id` | `TEXT` | `NOT NULL` (composite PK) | Workspace ID |
| `usage_date` | `TEXT` | `NOT NULL` (composite PK) | Calendar date (`YYYY-MM-DD`) |
| `request_count` | `INTEGER` | `NOT NULL DEFAULT 0` | Requests consumed today (checked and incremented in `checkAndConsumeDailyQuota`) |
| `total_tokens` | `INTEGER` | `NOT NULL DEFAULT 0` | Cumulative tokens today (updated post-response via `recordTenantTokenUsage`) |
| `estimated_cost_usd` | `REAL` | `NOT NULL DEFAULT 0` | Cumulative estimated cost in USD |

**Primary Key**: `PRIMARY KEY (workspace_id, usage_date)`.
**Reset Behavior**: Triggering **Reset today** in the Console resets `request_count`, `total_tokens`, and `estimated_cost_usd` to `0` for that workspace's current date without deleting historical rows in `usage_events`.

---

### 3.6 `usage_events` — Immutable Request & FinOps Audit Log

Records every request processed by `genai-gateway` (succeeded, guardrail-blocked, or quota-rejected) for FinOps trend analytics, agent invocation frequency, and auditing.

| Column | Type | Constraints / Default | Description |
| :--- | :--- | :--- | :--- |
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | Auto-incrementing event ID |
| `trace_id` | `TEXT` | Nullable | Associated OTel Trace ID |
| `session_id` | `TEXT` | Nullable | Associated Session ID |
| `workspace_id` | `TEXT` | `NOT NULL` | Caller Workspace ID |
| `business_unit` | `TEXT` | `DEFAULT 'default-bu'` | Caller Business Unit (BU) |
| `agent_id` | `TEXT` | `NOT NULL` | Calling Agent ID |
| `model` | `TEXT` | `DEFAULT ''` | Resolved or requested model |
| `provider` | `TEXT` | `DEFAULT ''` | Model provider (e.g. `ollama`, `openai`, `mock`) |
| `prompt_tokens` | `INTEGER` | `DEFAULT 0` | Input token count |
| `completion_tokens` | `INTEGER` | `DEFAULT 0` | Output token count |
| `total_tokens` | `INTEGER` | `DEFAULT 0` | Total token count |
| `estimated_cost_usd` | `REAL` | `DEFAULT 0` | Estimated request cost in USD |
| `latency_ms` | `REAL` | `DEFAULT 0` | End-to-end gateway latency in milliseconds |
| `status_code` | `INTEGER` | `NOT NULL` | HTTP status code (e.g. `200`, `403`, `429`) |
| `guardrail_mode` | `TEXT` | `DEFAULT ''` | Guardrail mode (`attested_by_sdk`, `gateway_enforced_baseline`, etc.) |
| `blocked_reason` | `TEXT` | `DEFAULT ''` | Block/rejection reason (`''` if allowed) |
| `created_at` | `TEXT` | `NOT NULL` | Event timestamp (ISO-8601) |

**Indexes**:
- `idx_usage_events_created_at` (`created_at DESC`)
- `idx_usage_events_agent_id` (`agent_id`)
- `idx_usage_events_workspace_id` (`workspace_id`)

### 3.7 `app_registry` — Application Directory & E2E Eval Bindings

Managed by `genai-registry` (`:4006`), storing registered business applications (e.g. `demo-chatbot`), their entrypoints (`cm` or `http`), guardrail policies, and bound E2E evaluation datasets.

| Column | Type | Constraints / Default | Description |
| :--- | :--- | :--- | :--- |
| `app_id` | `TEXT` | `PRIMARY KEY` | Unique application ID (e.g. `demo-chatbot`) |
| `name` | `TEXT` | `NOT NULL` | Display name |
| `description` | `TEXT` | `DEFAULT ''` | Application description |
| `entry_type` | `TEXT` | `DEFAULT 'cm'` | Invocation mode (`cm` or `http`) |
| `endpoint_url` | `TEXT` | `NOT NULL` | Base entry URL (e.g. `http://localhost:4004`) |
| `invoke_path` | `TEXT` | `DEFAULT '/v1/conversations/turns'` | Invocation path |
| `health_url` | `TEXT` | `DEFAULT ''` | Health check URL (e.g. `http://localhost:3000/health`) |
| `channel` | `TEXT` | `DEFAULT 'web'` | Channel identifier |
| `default_model` | `TEXT` | `DEFAULT 'mock/demo'` | Default LLM model |
| `guardrail_template` | `TEXT` | `DEFAULT 'customer-support'` | Bound guardrail template |
| `eval_dataset` | `TEXT` | `DEFAULT ''` | Bound E2E evaluation dataset (e.g. `app-e2e-golden`) |
| `custom_rules_json` | `TEXT` | `DEFAULT '[]'` | JSON array of app-level guardrail rules |
| `workspace_id` | `TEXT` | `DEFAULT 'ws-default'` | Workspace ID |
| `enabled` | `INTEGER` | `DEFAULT 1` | Active flag (`1` = enabled, `0` = disabled) |
| `updated_at` | `TEXT` | `NOT NULL` | Last updated timestamp (ISO-8601) |

---

## 4. Service Read/Write Mapping

| Table | Primary Writers | Primary Readers |
| :--- | :--- | :--- |
| `spans` | `genai-otel-collector` (`otelCollectorService.js`); direct fallback via `instrumentation.js` | `genai-gateway` (Console `/v1/console/traces`, `/v1/console/sessions`, `/v1/console/sessions/:sessionId`, `getGuardrailsAnalytics()`) |
| `eval_runs` | `genai-eval` (`evalService.js`) | `genai-eval`, `genai-gateway` (`getEvalAnalytics()`), Admin Console Eval Studio |
| `agent_registry` | `genai-registry` (`registryService.js`), `seedDefaultAgents` on startup | `genai-registry` (CM `/v1/registry/resolve`, Console Agent Registry) |
| `tenant_quotas` | `genai-gateway` (FinOps admin endpoints), `__default__` seed on startup | `genai-gateway` (`checkAndConsumeDailyQuota`, `listTenantFinOpsSummary`) |
| `tenant_usage_daily` | `genai-gateway` (pre-LLM quota increment, post-LLM token/cost update, reset endpoint) | `genai-gateway` (quota enforcement, Console FinOps dashboard) |
| `usage_events` | `genai-gateway` (logged on every `/v1/chat/completions` outcome) | `genai-gateway` (`getFinOpsAnalytics()` trends and breakdowns) |
