# Contributing to PulseDBA

Thanks for helping build the open, local-first DBA tool! PRs welcome for connectors, advisors, dashboard templates, docs, and fixes.

## Ground rules

1. **Local-first is non-negotiable.** No telemetry, no external services, no CDN assets. The only outbound calls allowed are to endpoints the user explicitly configures.
2. **Read-only monitoring.** Connectors must never mutate the monitored system (the sole exception: the opt-in "create monitoring user" flow).
3. **Parameterize queries.** Never interpolate user input into SQL.
4. **License compatibility.** Dependencies must be Apache-2.0/MIT/BSD/ISC.

## Dev setup

```bash
npm install
npm run dev        # API with hot reload (tsx watch)
npm run dev:web    # UI at http://127.0.0.1:5173 (proxies /api)
npm test           # vitest unit + API smoke tests
npm run typecheck
```

## Writing a connector

A connector is one folder under `packages/server/src/connectors/<engine>/` exporting a `Connector` (see [types.ts](packages/server/src/connectors/types.ts)):

```ts
export const myConnector: Connector = {
  meta: {
    id: 'myengine',
    name: 'My Engine',
    category: 'relational',
    fields: [ /* drives the Get-Data wizard form; mark secrets with secret: true */ ],
    monitoringUserScript: '-- least-privilege grant script users can copy',
  },
  async testConnection(cfg) { /* return { ok, message, serverVersion } */ },
  async collect(cfg) {
    // one polling cycle → { metrics, topQueries?, findings?, capacity? }
    // use common metric names where possible: cpu_percent, connections,
    // cache_hit_ratio, disk_used_pct, replication_lag_sec, blocked_sessions
  },
  async sessions(cfg) { /* live sessions incl. blockedBy for blocking chains */ },
  createMonitoringUser: async (adminCfg, user, pass) => { /* optional */ },
};
```

Then register it in `registry.ts`. Checklist:

- [ ] Degrade gracefully when privileges/extensions/licensed views are missing (emit an `info` Finding, don't throw).
- [ ] Common metric names above so default alert rules and dashboard templates work.
- [ ] Engine-specific advisor findings with a concrete `recommendation` a DBA can act on.
- [ ] `monitoringUserScript` with least privileges.
- [ ] Connection timeouts (≤10s) and small/short-lived pools — monitoring must never load the target.
- [ ] Unit tests for any parsing/SQL-building logic; add your engine to demo seeding if practical.
- [ ] Heavy/native drivers go in `optionalDependencies` with a clear "driver not installed" message (see the Db2 connector).

## Dashboard templates

Export a dashboard as JSON from the UI and PR it into `packages/web/src/pages/Dashboards.tsx` (`TEMPLATES`) or attach it to a discussion.

## Commit style

Conventional commits (`feat:`, `fix:`, `docs:`…). CI must pass: typecheck + tests.
