# PulseDBA Architecture

## Local-first data flow (the privacy proof)

```
┌────────────────────────────── your machine ──────────────────────────────┐
│                                                                          │
│  Browser (127.0.0.1:7654) ──► Fastify API ──► node:sqlite (~/.pulsedba)  │
│                                   │                                      │
│                             Scheduler (per-source poll)                  │
│                                   │                                      │
│                             Connector registry                           │
│                                   │                                      │
└───────────────────────────────────┼──────────────────────────────────────┘
                                    ▼ (outbound ONLY to endpoints YOU configure)
              your databases · your AWS billing API · your webhook (opt-in)
```

- Metrics, query stats, findings, alert events, dashboards, and cost records all live in a single SQLite file (`~/.pulsedba/pulsedba.sqlite`, WAL mode) using Node's built-in `node:sqlite` — no external database, no native npm modules.
- Retention: raw metrics 30 days; hourly rollups 1 year (see `scheduler/runMaintenance`).
- Credentials: wizard input is split by the connector's field specs into non-secret config (JSON column) and secrets (AES-256-GCM blob via `vault/`). Decryption happens only inside connector calls.

## Components (packages/server/src)

| Module | Responsibility |
|---|---|
| `connectors/` | One folder per engine implementing the `Connector` interface (`types.ts`); `registry.ts` is the single extension point |
| `scheduler/` | 1s tick; collects each enabled source when its interval elapses; no overlapping collections per source; hourly rollup + pruning |
| `alerts/` | Rule evaluation after every collection: threshold ops with duration gates, anomaly mode using trailing-7-day mean ± k·σ (min 30 samples); channels: UI (default), webhook/Slack/email (opt-in) |
| `cost/` | CSV importers (AWS CE/CUR, Azure, GCP, LLM usage, generic), bundled LLM token price table, OLS month-end forecasting, budgets, perf↔cost insights (idle instances, MoM spikes) |
| `demo/` | Deterministic synthetic generator for all 8 engines (LCG-seeded) — also the E2E test fixture |
| `routes/` | REST API; secrets never serialized |

## Frontend (packages/web)

React + react-router. Charts: ECharts (Apache-2.0). Canvas: react-grid-layout (MIT).
Pages: Overview, Data Sources (Get-Data wizard incl. monitoring-user step), Performance (trend, waits, live sessions/blocking, top queries, capacity), Advisors, Alerts, Cost, Dashboards (tile canvas + slicers + JSON import/export), Settings.
All assets are bundled — no CDN, works offline. Strict CSP is set by the server.

## Engine notes

- **Oracle licensing guard:** `v$parameter.control_management_pack_access` is checked; AWR/ASH views are only queried when it includes `DIAGNOSTIC`, otherwise free `v$sqlstats`/`v$system_event` are used and an informational finding explains the fallback.
- **Db2:** `ibm_db` downloads IBM's clidriver at install, so it is an *optional* dependency; the connector reports install guidance if absent.
- **Couchbase:** REST admin API + N1QL over HTTP — avoids the native SDK entirely.
- **RDS/Aurora:** management-plane connectors (CloudWatch/PI/RDS APIs, read-only IAM); in-database metrics come from adding the endpoint as a regular engine connection.

## Testing

- Unit: vault crypto, alert evaluator (threshold/duration/anomaly), CSV importers, token pricing, forecasting, duration parsing.
- E2E smoke: Fastify `inject` over a real SQLite file with demo data — covers connectors metadata, overview, metrics, sessions, cost, alerts, dashboards, and a secret-leak regression test.
- CI additionally runs Postgres/SQL Server service containers for live connector tests (skipped locally when Docker is unavailable).
