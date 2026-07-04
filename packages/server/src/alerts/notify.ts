import type { DatabaseSync } from 'node:sqlite';
import type { AlertRule } from './evaluator.js';

/**
 * Notification channels. LOCAL-FIRST GUARANTEE:
 * - 'ui' (default): in-app toast + browser Notification — never leaves the machine.
 * - 'webhook' / 'slack' / 'email': OFF unless the user explicitly configures an
 *   endpoint in Settings. These are the only code paths that make an outbound
 *   request, and only to the user's own configured destination.
 */
export interface NotifyPayload {
  rule: AlertRule;
  dsId: string;
  value: number;
  message: string;
  runbook: string;
}

function getSetting(db: DatabaseSync, key: string): string | null {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return r?.value ?? null;
}

export async function dispatchNotifications(db: DatabaseSync, p: NotifyPayload): Promise<void> {
  const channels = p.rule.channels.length ? p.rule.channels : ['ui'];
  for (const ch of channels) {
    try {
      if (ch === 'webhook') await sendWebhook(db, p);
      else if (ch === 'slack') await sendSlack(db, p);
      else if (ch === 'email') await sendEmail(db, p);
      // 'ui' is delivered by the frontend polling /api/alerts/events
    } catch (e) {
      console.error(`[notify] channel ${ch} failed:`, e instanceof Error ? e.message : e);
    }
  }
}

async function sendWebhook(db: DatabaseSync, p: NotifyPayload): Promise<void> {
  const url = getSetting(db, 'notify.webhook.url');
  if (!url) return; // not configured → no outbound call
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: 'pulsedba',
      severity: p.rule.severity,
      message: p.message,
      datasource: p.dsId,
      value: p.value,
      runbook: p.runbook,
      ts: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function sendSlack(db: DatabaseSync, p: NotifyPayload): Promise<void> {
  const url = getSetting(db, 'notify.slack.webhook');
  if (!url) return;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: `:rotating_light: *PulseDBA ${p.rule.severity.toUpperCase()}*\n${p.message}\n_${p.runbook}_`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
}

async function sendEmail(db: DatabaseSync, p: NotifyPayload): Promise<void> {
  const host = getSetting(db, 'notify.smtp.host');
  const to = getSetting(db, 'notify.smtp.to');
  if (!host || !to) return;
  const { createTransport } = await import('nodemailer');
  const transport = createTransport({
    host,
    port: Number(getSetting(db, 'notify.smtp.port') ?? 587),
    secure: getSetting(db, 'notify.smtp.secure') === 'true',
    auth: getSetting(db, 'notify.smtp.user')
      ? {
          user: getSetting(db, 'notify.smtp.user')!,
          pass: getSetting(db, 'notify.smtp.pass') ?? '',
        }
      : undefined,
  });
  await transport.sendMail({
    from: getSetting(db, 'notify.smtp.from') ?? 'pulsedba@localhost',
    to,
    subject: `[PulseDBA ${p.rule.severity.toUpperCase()}] ${p.rule.name}`,
    text: `${p.message}\n\nRunbook:\n${p.runbook}`,
  });
}
