# Infrastructure, Load Balancing & Autoscaling Architecture

## Overview

`mini-genai` runs a multi-process runtime topology orchestrated by [startAll.js](../genai-platform/src/startAll.js), placing lightweight Layer-7 reverse-proxy load balancers ([loadBalancerService.js](../genai-platform/src/services/loadBalancerService.js)) in front of both the autoscaled `genai-gateway` pool and the fixed `genai-guardrails` pool.

All callers (Chatbot App, Conversation Manager, standalone agents, and Batch/Load Demo) continue targeting the well-known public ports `:4000` (Gateway) and `:4001` (Guardrails) transparently.

Diagram source: [infra-architecture.drawio](infra-architecture.drawio)

---

## 1. L7 Load Balancers ([loadBalancerService.js](../genai-platform/src/services/loadBalancerService.js))

Two separate instances of `loadBalancerService.js` run on the public platform ports:

| LB Process | Public Port | Backend Pool | Autoscaler |
| :--- | :--- | :--- | :--- |
| `genai-lb` | `:4000` | `gw-1` (`:4100`), `gw-2` (`:4101`), `gw-3` (`:4102`, on demand) | Yes (1–3 instances) |
| `genai-lb-guardrails` | `:4001` | `gr-1` (`:4200`), `gr-2` (`:4201`) | Fixed (`GUARDRAILS_INSTANCES=2`) |

### Key L7 Behaviors
- **Per-Request Scheduling**: Evaluates `pickBackend()` on every incoming HTTP request (not per TCP Keep-Alive connection), supporting `round-robin` (default) and `least-connections`.
- **Active Health Checks**: Polls `GET /health` on every backend every `2000ms` (collecting `pid`, `rssMb`, and `uptimeSec`). Transitions `DOWN` after **2 consecutive failures** and `UP` after **2 consecutive passes**.
- **Retry on Refuse**: On `ECONNREFUSED` / connection error, immediately marks the failed backend `DOWN`, records a retry, and forwards the buffered request to the next `UP` backend.
- **Control Plane Endpoints** (exposed directly on each LB):
  - `GET /lb/health` — readiness check for orchestrator startup
  - `GET /lb/status` — pool status, per-backend `rps5s`, `sharePct`, `inFlight`, `latencyEwmaMs`, state-transition `events`, and `autoscaler` snapshot
  - `POST /lb/backends` / `DELETE /lb/backends/:id` — dynamic registration/deregistration used by the autoscaler
  - `POST /lb/backends/:id/drain` & `/undrain` — removes or restores an instance in rotation without stopping it
  - `PUT /lb/strategy` — live switch between `round-robin` and `least-connections`
  - `PUT /lb/autoscaler` — stores latest autoscaler decision state published by `startAll.js`

---

## 2. HPA-Style Autoscaler & Process Supervisor ([startAll.js](../genai-platform/src/startAll.js))

1. **Process Supervisor**:
   - Spawns single-instance services (`genai-otel-collector :4318`, `genai-llm-proxy :4002`, `genai-eval :4003`, `genai-registry :4006`, `genai-cm :4004`), both pools + LBs, and restarts crashed `gw-N` / `gr-N` processes after `3s`.
   - `SIGINT` / `SIGTERM` shuts down the entire process tree.
2. **Autoscaler Loop (every `5s`)**:
   - Reads `totalRps5s` from `http://localhost:4000/lb/status`.
   - Computes `desired = clamp(ceil(totalRps / 50), 1, 3)` (default target `50 rps/inst`, configurable via `AUTOSCALER_TARGET_RPS`).
   - **Scale Out (`10s` stabilization)**: When `desired > current` for 10s, spawns the next `gw-N` (`:4100..4102`), waits for `GET /health`, and registers it via `POST /lb/backends`.
   - **Scale In (`60s` stabilization)**: When `desired < current` for 60s, drains the highest-index backend (`POST /lb/backends/:id/drain`), waits for `inFlight === 0` (up to 3s), deregisters via `DELETE /lb/backends/:id`, and sends `SIGTERM`.
3. **Component Launcher**:
   - Waits for `http://localhost:4000/lb/health`, then launches Wave 1 (`calculator-mcp` + 6 agents) and Wave 2 (`stock-advisor-agent` + `chatbot-app`). Set `START_COMPONENTS=platform` to skip launching agents/app.

---

## 3. Infrastructure Console & Load Demo (`http://localhost:4000/`)

The **Infrastructure** tab in the Admin Console renders a live 6-column topology (`Callers → genai-lb → Gateway Instances → Platform Services → Telemetry & Models → SQLite`) with SVG Bezier curves and `<animateMotion>` traffic pulses whose speed and dot density scale continuously with real `rps5s`.

- **API Endpoints** ([gatewayService.js](../genai-platform/src/services/gatewayService.js)):
  - `GET /v1/console/infra`: Aggregates `genai-lb` & `genai-lb-guardrails` `/lb/status`, singleton health, registered agent health, SQLite WAL file sizes, and host CPU/load.
  - `POST /v1/console/infra/drain/:id` & `/undrain/:id`, `PUT /v1/console/infra/strategy`.
  - `DELETE /v1/console/infra/demo-data`: Calls `deleteInfraDemoData()` in [localDb.js](../genai-platform/src/db/localDb.js) to remove `ws-infra-demo` spans, eval runs, usage events, and daily counters.
- **Load Demo**: Browser-based traffic generator with a **5–150 RPS slider** targeting `POST /v1/chat/completions` (`model: "mock/demo"`, `x-workspace-id: "ws-infra-demo"`, exempt from the default 10 req/day quota) to demonstrate live scale-out and scale-in.

---

## 4. Shared-Nothing Constraints & Production Equivalents

- **Per-Instance RPM Limiter**: Each `genai-gateway` process keeps its 60 RPM sliding window in memory (effective limit scales with `N × limit`), whereas **FinOps daily quotas** (`tenant_quotas` / `tenant_usage_daily`) and `usage_events` live in SQLite WAL and remain consistent across instances.
- **Single-Host SQLite WAL**: Shared across `genai-gateway` instances, `genai-eval`, `genai-registry`, and `genai-otel-collector` on one host; production equivalent is Postgres + ClickHouse/S3.
- **Single-Instance `genai-cm`**: Stores multi-turn conversation state in memory; horizontal scaling requires externalizing sessions to Redis or a database.
- **Single-Process LBs**: `genai-lb` and `genai-lb-guardrails` are single local processes; production equivalents are Nginx, cloud ALB/NLB, or Kubernetes Services.
