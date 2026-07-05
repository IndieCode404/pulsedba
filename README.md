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

## How monitoring works

PulseDBA is **agentless and pull-based**, like commercial repository tools (SentryOne, SQL Monitor, DPA) — but open source and with no license server. Nothing is installed on the servers you monitor:

- **Monitored targets** — you add each server by connection info + a **read-only monitoring user** (the wizard gives you the least-privilege `GRANT` script, or creates the user for you). A scheduler polls each target on its interval, runs DMV/catalog queries, and stores the results.
- **PulseDBA host** — a workstation or small VM running Node.js 22+ and this app. Optionally PowerShell + [dbatools](https://dbatools.io) for richer SQL Server inventory.
- **Repository** — one database that holds all captured history (metrics, inventory, findings, alerts, cost). PulseDBA **creates its own tables automatically** on first run.

## Storage / the repository

All captured data is stored in the repository. Two backends:

### SQLite (default — zero setup)
Nothing to configure. A single file is created at `~/.pulsedba/pulsedba.sqlite` (WAL mode) on first run, along with every table. Ideal for a single DBA or a laptop.

### SQL Server repository (recommended for teams)
Store everything in your own SQL Server. **The database is not auto-created by default** — PulseDBA auto-creates its *tables*, but expects the database to exist so the app's login can stay scoped to a single database (and so you control file placement, sizing, recovery model, and collation). This matches how SentryOne / SQL Monitor repositories are set up.

**One-time setup** (run once on your repository server):

```sql
CREATE DATABASE PulseDBA;
GO
CREATE LOGIN pulsedba_app WITH PASSWORD = 'a-strong-password';
CREATE USER pulsedba_app FOR LOGIN pulsedba_app;
ALTER ROLE db_owner ADD MEMBER pulsedba_app;   -- db_owner on THIS database only
```

Then point PulseDBA at it via environment variables:

```bash
PULSEDBA_STORE=mssql
PULSEDBA_REPO_SERVER=your-repo-sqlserver
PULSEDBA_REPO_PORT=1433
PULSEDBA_REPO_DATABASE=PulseDBA
PULSEDBA_REPO_USER=pulsedba_app
PULSEDBA_REPO_PASSWORD=a-strong-password
PULSEDBA_REPO_ENCRYPT=true            # set false / PULSEDBA_REPO_TRUST_CERT=true for self-signed
```

(Or place the same values in `~/.pulsedba/repository.json`; the `password` there may be vault-encrypted.) On first start PulseDBA runs its T-SQL migration and creates all tables in that database.

**Optional auto-create.** If you'd rather skip the `CREATE DATABASE` step, set `PULSEDBA_REPO_AUTOCREATE=true`. PulseDBA will connect to `master`, create the database if it's missing, then build its tables. This requires the repo login to have the server `dbcreator` role, so it is **off by default** — the pre-create script above is the recommended norm.

### Repository schema (what's stored where)

| Table | Contents |
|---|---|
| `datasources` | Registered targets (server, engine, environment, **encrypted** credentials, interval) |
| `metrics` / `metrics_hourly` | Time-series `(ds_id, name, ts, value, dims)` + hourly rollups — CPU, disk %, connections, replication/AG lag, backup age, patch lag, … |
| `inventory_instances` / `inventory_databases` | Server + database inventory (version, edition, build, sizes, recovery model, last backup) |
| `query_stats` | Top queries per poll (wait/CPU/IO) |
| `advisor_findings` | Health & best-practice findings with recommendations |
| `alert_rules` / `alert_events` | Alert configuration and fired events |
| `login_seen` / `security_snapshots` / `failed_login_cursor` | Security audit state (new logins, admin drift, failed-login deltas) |
| `cost_records` / `budgets` | Cloud & AI spend and budgets |
| `dashboards` / `settings` | Saved dashboards and configuration |

Design rule: signals that trend or alert reuse the generic `metrics` + `advisor_findings` tables; dedicated tables are added only for rich current-state grids. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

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
