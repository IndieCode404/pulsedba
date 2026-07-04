# PulseDBA

**Local-first, open-source database monitoring & cloud/AI cost tool for DBAs.**
Inspired by SolarWinds DPA, SentryOne, Datadog, and Power BI — but free, self-hosted, and radically simpler. **Your data never leaves your machine.**

## Why PulseDBA

- 🔒 **100% local-first** — no accounts, no telemetry, no phone-home. The app binds to `127.0.0.1` only, credentials are AES-256-GCM encrypted with a machine-local key, and it works fully offline. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the verifiable data-flow.
- 🗄️ **8 first-class engines** — Microsoft SQL Server, PostgreSQL, Oracle, IBM Db2 (LUW), Amazon RDS, Amazon Aurora, Amazon Redshift, Couchbase — plus a pluggable connector API for community engines.
- 📈 **Proactive DBA toolkit** — wait-time analysis, top queries, live sessions & blocking chains, engine-specific health advisors with runbooks, capacity trends, anomaly-based alerting (rolling baseline ± k·σ).
- 💸 **Cost dashboard** — answer *"where is the money going?"* Import AWS/Azure/GCP cost exports and OpenAI/Anthropic usage files (parsed locally), track budgets, forecast month-end spend, and get performance↔cost insights like *"this cluster costs $X/mo at 12% utilization."*
- 🧩 **Power BI-style dashboards** — drag-and-drop tile canvas, slicers, templates, and shareable dashboard JSON files.

## Quick start

Requires **Node.js ≥ 22.5** (uses the built-in `node:sqlite` — zero native dependencies).

```bash
git clone https://github.com/<you>/pulsedba
cd pulsedba
npm install
npm run build
npm start          # → http://127.0.0.1:7654
```

Click **🧪 Load demo data** to explore all features instantly with synthetic data for all 8 engines — no database required.

Development mode (hot reload): `npm run dev` (API) + `npm run dev:web` (UI at :5173).

Or with Docker: `docker compose up` (see [docker-compose.yml](docker-compose.yml)).

## Connecting a database

Data sources connect **DBeaver-style**: host, port, database, username, password. The Get-Data wizard shows a **least-privilege monitoring-user script** for each engine (e.g. `pg_monitor` role on Postgres, `VIEW SERVER STATE` on SQL Server) — or creates the user for you with one-time admin credentials that are never stored.

| Engine | Highlights |
|---|---|
| SQL Server | wait stats, blocking chains, TempDB pressure, PLE, AG health, plan-cache top queries |
| PostgreSQL | pg_stat_statements, blocking via `pg_blocking_pids`, bloat/autovacuum, replication lag |
| Oracle | **license-aware**: uses AWR/ASH only when Diagnostics Pack is enabled, else free v$ views; tablespaces, RMAN recency |
| Db2 LUW | MON_GET_* bufferpool/locks/tablespaces, stale RUNSTATS (driver `ibm_db` is optional) |
| RDS | CloudWatch + Performance Insights via read-only IAM keys; snapshot recency, storage headroom |
| Aurora | cluster topology, replica lag, failover events, volume metrics |
| Redshift | WLM queues, disk-based queries, table skew/unsorted/stats-off, disk usage |
| Couchbase | REST-based: node/bucket health, quota ejections, N1QL slow queries, XDCR, rebalance |

AWS keys are needed **only** for the optional RDS/Aurora management-plane connectors and cost pulls — any RDS/Aurora endpoint can also be added as a plain Postgres/MySQL/SQL Server/Oracle connection.

## Privacy guarantees (verifiable)

1. Server binds to `127.0.0.1` (see `packages/server/src/config.ts`); overriding prints a loud warning.
2. The only outbound connections are to **databases and cloud APIs you configure**, plus optional webhook/Slack/email alert channels that are **off by default**.
3. No analytics or update checks. `grep -r "fetch(" packages/server/src` — every call targets user-configured endpoints.
4. Secrets are encrypted at rest (AES-256-GCM); the API never returns them.

## Project layout

```
packages/server   Fastify API, scheduler, connectors, alerting, cost engine (Node + node:sqlite)
packages/web      React + ECharts + react-grid-layout UI
docs/             Architecture & connector guide
```

## Contributing

New engine connectors are ~300 lines implementing one interface — see [CONTRIBUTING.md](CONTRIBUTING.md). Bug reports and dashboard templates welcome.

## License

[Apache-2.0](LICENSE)
