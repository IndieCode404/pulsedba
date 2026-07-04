import type { DatabaseSync } from 'node:sqlite';
import { nowSec } from '../db/index.js';
import type { SecurityAuditResult, SessionInfo } from '../connectors/types.js';

/**
 * Security audit engine:
 *  1. Failed-login tracking (per-engine sources: default trace, audit trail,
 *     connection logs) → `failed_logins` metric + spike findings.
 *  2. New-login detection: first time a (user, host) pair is seen on a source
 *     → informational finding. A 24h learning window after the source is
 *     added suppresses noise from the initial baseline.
 *  3. Admin-privilege drift: snapshots of admin-level principals compared on
 *     every poll → warning finding listing added/removed admins.
 */
const LEARNING_WINDOW_SEC = 24 * 3600;
const FAILED_LOGIN_SPIKE = 5;

export function ensureSecuritySchema(db: DatabaseSync): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS login_seen (
  ds_id TEXT NOT NULL,
  user TEXT NOT NULL,
  host TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  PRIMARY KEY (ds_id, user, host)
);
CREATE TABLE IF NOT EXISTS security_snapshots (
  ds_id TEXT NOT NULL,
  kind TEXT NOT NULL,               -- 'admin_principals'
  snapshot TEXT NOT NULL,           -- JSON array
  ts INTEGER NOT NULL,
  PRIMARY KEY (ds_id, kind)
);
CREATE TABLE IF NOT EXISTS failed_login_cursor (
  ds_id TEXT PRIMARY KEY,
  last_count REAL NOT NULL,
  ts INTEGER NOT NULL
);
`);
}

function addFinding(
  db: DatabaseSync,
  dsId: string,
  severity: 'info' | 'warning' | 'critical',
  code: string,
  title: string,
  detail: string,
  recommendation: string,
): void {
  const exists = db.prepare(
    `SELECT id FROM advisor_findings WHERE ds_id = ? AND code = ? AND title = ? AND resolved = 0`,
  ).get(dsId, code, title);
  if (exists) return;
  db.prepare(
    `INSERT INTO advisor_findings (ds_id, ts, severity, code, title, detail, recommendation)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(dsId, nowSec(), severity, code, title, detail, recommendation);
}

/** New (user, host) detection from live session data — works on every engine. */
export function auditNewLogins(
  db: DatabaseSync,
  dsId: string,
  dsCreatedAt: number,
  sessions: SessionInfo[],
): void {
  ensureSecuritySchema(db);
  const now = nowSec();
  const learning = now - dsCreatedAt < LEARNING_WINDOW_SEC;
  const seen = db.prepare('SELECT 1 FROM login_seen WHERE ds_id = ? AND user = ? AND host = ?');
  const ins = db.prepare(
    'INSERT OR IGNORE INTO login_seen (ds_id, user, host, first_seen) VALUES (?, ?, ?, ?)',
  );
  for (const s of sessions) {
    const user = s.user ?? '';
    const host = s.host ?? 'unknown';
    if (!user) continue;
    const known = seen.get(dsId, user, host);
    ins.run(dsId, user, host, now);
    if (!known && !learning) {
      addFinding(
        db, dsId, 'info', 'security.login.new',
        `New login pattern: ${user}@${host}`,
        `User "${user}" connected from "${host}" for the first time on this source.`,
        'Verify this is an expected user/application host. If unexpected, review the account and its grants immediately.',
      );
    }
  }
}

/** Process a connector's securityAudit() result: failed logins + admin drift. */
export function processSecurityAudit(
  db: DatabaseSync,
  dsId: string,
  ts: number,
  audit: SecurityAuditResult,
): { metrics: { name: string; value: number }[] } {
  ensureSecuritySchema(db);
  const metrics: { name: string; value: number }[] = [];

  // --- failed logins: cumulative counter → delta since last poll
  if (audit.failedLoginCount !== undefined && audit.failedLoginCount !== null) {
    const cur = audit.failedLoginCount;
    const prev = db.prepare('SELECT last_count FROM failed_login_cursor WHERE ds_id = ?').get(dsId) as
      | { last_count: number } | undefined;
    const delta = prev === undefined ? 0 : Math.max(0, cur - prev.last_count);
    db.prepare(
      `INSERT INTO failed_login_cursor (ds_id, last_count, ts) VALUES (?, ?, ?)
       ON CONFLICT(ds_id) DO UPDATE SET last_count = excluded.last_count, ts = excluded.ts`,
    ).run(dsId, cur, ts);
    metrics.push({ name: 'failed_logins', value: delta });
    if (delta >= FAILED_LOGIN_SPIKE) {
      const who = audit.recentFailedLogins
        ?.slice(0, 5)
        .map((f) => `${f.user ?? '?'}@${f.host ?? '?'}`)
        .join(', ');
      addFinding(
        db, dsId, 'warning', 'security.login.failed_spike',
        `${delta} failed logins since last check`,
        who ? `Recent failures: ${who}.` : 'Multiple authentication failures detected.',
        'Check for brute-force attempts or a misconfigured application retrying with bad credentials. Consider locking the account or blocking the source host.',
      );
    }
  }

  // --- admin privilege drift
  if (audit.adminPrincipals) {
    const current = [...new Set(audit.adminPrincipals)].sort();
    const prevRow = db.prepare(
      `SELECT snapshot FROM security_snapshots WHERE ds_id = ? AND kind = 'admin_principals'`,
    ).get(dsId) as { snapshot: string } | undefined;
    if (prevRow) {
      const prev = JSON.parse(prevRow.snapshot) as string[];
      const added = current.filter((p) => !prev.includes(p));
      const removed = prev.filter((p) => !current.includes(p));
      if (added.length || removed.length) {
        addFinding(
          db, dsId, 'warning', 'security.privilege.drift',
          `Admin privilege change detected${added.length ? `: +${added.join(', +')}` : ''}${removed.length ? ` / -${removed.join(', -')}` : ''}`,
          `Admin-level principals changed. Added: [${added.join(', ') || 'none'}]. Removed: [${removed.join(', ') || 'none'}]. Current admins: ${current.join(', ')}.`,
          'Confirm this change went through your change-management process. Unexpected admin grants are a common escalation indicator — revoke and investigate if unplanned.',
        );
      }
    }
    db.prepare(
      `INSERT INTO security_snapshots (ds_id, kind, snapshot, ts) VALUES (?, 'admin_principals', ?, ?)
       ON CONFLICT(ds_id, kind) DO UPDATE SET snapshot = excluded.snapshot, ts = excluded.ts`,
    ).run(dsId, JSON.stringify(current), ts);
    metrics.push({ name: 'admin_principals', value: current.length });
  }

  return { metrics };
}
