import { nowSec } from '../db/index.js';
import type { Store } from '../db/store.js';
import type { SecurityAuditResult, SessionInfo } from '../connectors/types.js';

/**
 * Security audit engine:
 *  1. Failed-login tracking (per-engine sources) → `failed_logins` metric + spike findings.
 *  2. New-login detection: first time a (user, host) pair is seen on a source
 *     → informational finding (24h learning window after the source is added).
 *  3. Admin-privilege drift: snapshots compared on every poll → warning finding.
 */
const LEARNING_WINDOW_SEC = 24 * 3600;
const FAILED_LOGIN_SPIKE = 5;

async function addFinding(
  s: Store,
  dsId: string,
  severity: 'info' | 'warning' | 'critical',
  code: string,
  title: string,
  detail: string,
  recommendation: string,
): Promise<void> {
  const exists = await s.get(
    'SELECT id FROM advisor_findings WHERE ds_id = ? AND code = ? AND title = ? AND resolved = 0',
    dsId, code, title,
  );
  if (exists) return;
  await s.run(
    `INSERT INTO advisor_findings (ds_id, ts, severity, code, title, detail, recommendation)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    dsId, nowSec(), severity, code, title, detail, recommendation,
  );
}

/** New (user, host) detection from live session data — works on every engine. */
export async function auditNewLogins(
  s: Store,
  dsId: string,
  dsCreatedAt: number,
  sessions: SessionInfo[],
): Promise<void> {
  const now = nowSec();
  const learning = now - dsCreatedAt < LEARNING_WINDOW_SEC;
  for (const sess of sessions) {
    const user = sess.user ?? '';
    const host = sess.host ?? 'unknown';
    if (!user) continue;
    const known = await s.get(
      'SELECT 1 AS x FROM login_seen WHERE ds_id = ? AND login_user = ? AND host = ?',
      dsId, user, host,
    );
    await s.insertIfAbsent(
      'login_seen',
      { ds_id: dsId, login_user: user, host },
      { first_seen: now },
    );
    if (!known && !learning) {
      await addFinding(
        s, dsId, 'info', 'security.login.new',
        `New login pattern: ${user}@${host}`,
        `User "${user}" connected from "${host}" for the first time on this source.`,
        'Verify this is an expected user/application host. If unexpected, review the account and its grants immediately.',
      );
    }
  }
}

/** Process a connector's securityAudit() result: failed logins + admin drift. */
export async function processSecurityAudit(
  s: Store,
  dsId: string,
  ts: number,
  audit: SecurityAuditResult,
): Promise<{ metrics: { name: string; value: number }[] }> {
  const metrics: { name: string; value: number }[] = [];

  // --- failed logins: cumulative counter → delta since last poll
  if (audit.failedLoginCount !== undefined && audit.failedLoginCount !== null) {
    const cur = audit.failedLoginCount;
    const prev = await s.get<{ last_count: number }>(
      'SELECT last_count FROM failed_login_cursor WHERE ds_id = ?', dsId,
    );
    const delta = prev === undefined ? 0 : Math.max(0, cur - prev.last_count);
    await s.upsert('failed_login_cursor', { ds_id: dsId }, { last_count: cur, ts });
    metrics.push({ name: 'failed_logins', value: delta });
    if (delta >= FAILED_LOGIN_SPIKE) {
      const who = audit.recentFailedLogins
        ?.slice(0, 5)
        .map((f) => `${f.user ?? '?'}@${f.host ?? '?'}`)
        .join(', ');
      await addFinding(
        s, dsId, 'warning', 'security.login.failed_spike',
        `${delta} failed logins since last check`,
        who ? `Recent failures: ${who}.` : 'Multiple authentication failures detected.',
        'Check for brute-force attempts or a misconfigured application retrying with bad credentials. Consider locking the account or blocking the source host.',
      );
    }
  }

  // --- admin privilege drift
  if (audit.adminPrincipals) {
    const current = [...new Set(audit.adminPrincipals)].sort();
    const prevRow = await s.get<{ snapshot: string }>(
      `SELECT snapshot FROM security_snapshots WHERE ds_id = ? AND kind = 'admin_principals'`, dsId,
    );
    if (prevRow) {
      const prev = JSON.parse(prevRow.snapshot) as string[];
      const added = current.filter((p) => !prev.includes(p));
      const removed = prev.filter((p) => !current.includes(p));
      if (added.length || removed.length) {
        await addFinding(
          s, dsId, 'warning', 'security.privilege.drift',
          `Admin privilege change detected${added.length ? `: +${added.join(', +')}` : ''}${removed.length ? ` / -${removed.join(', -')}` : ''}`,
          `Admin-level principals changed. Added: [${added.join(', ') || 'none'}]. Removed: [${removed.join(', ') || 'none'}]. Current admins: ${current.join(', ')}.`,
          'Confirm this change went through your change-management process. Unexpected admin grants are a common escalation indicator — revoke and investigate if unplanned.',
        );
      }
    }
    await s.upsert(
      'security_snapshots',
      { ds_id: dsId, kind: 'admin_principals' },
      { snapshot: JSON.stringify(current), ts },
    );
    metrics.push({ name: 'admin_principals', value: current.length });
  }

  return { metrics };
}
