# Security Policy

## Design

- **Loopback only:** the server binds to `127.0.0.1`; there is deliberately no authentication layer because the app is never network-exposed. Overriding the bind address prints a warning and is at your own risk — put a reverse proxy with auth in front if you must.
- **Secrets at rest:** connection credentials are encrypted with AES-256-GCM. The 256-bit master key lives at `~/.pulsedba/master.key` with owner-only permissions (chmod 600 / icacls) and never leaves the machine.
- **Secrets in transit within the app:** the REST API never returns stored secrets; admin credentials used by the "create monitoring user" flow are used once in memory and never persisted or logged.
- **Least privilege:** every connector ships a minimal-grant monitoring-user script; monitoring connections are read-only.
- **No telemetry:** zero analytics, update checks, or third-party requests. Outbound traffic goes only to endpoints you configure (your databases, your cloud billing APIs, your optional alert webhooks).
- **Supply chain:** no native npm dependencies in the default install (storage uses Node's built-in `node:sqlite`); `npm audit` runs in CI.

## Reporting a vulnerability

Open a GitHub security advisory (Security → Report a vulnerability) rather than a public issue. We aim to acknowledge within 72 hours.
