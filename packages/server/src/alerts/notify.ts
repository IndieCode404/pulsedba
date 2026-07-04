import type { Store } from '../db/store.js';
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

async function getSetting(s: Store, key: string): Promise<string | null> {
  const r = await s.get<{ value: string }>('SELECT value FROM settings WHERE [key] = ?', key);
  return r?.value ?? null;
}

export async function dispatchNotifications(s: Store, p: NotifyPayload): Promise<void> {
  const channels = p.rule.channels.length ? p.rule.channels : ['ui'];
  for (const ch of channels) {
    try {
      if (ch === 'webhook') await sendWebhook(s, p);
      else if (ch === 'slack') await sendSlack(s, p);
      else if (ch === 'email') await sendEmail(s, p);
      // 'ui' is delivered by the frontend polling /api/alerts/events
    } catch (e) {
      console.error(`[notify] channel ${ch} failed:`, e instanceof Error ? e.message : e);
    }
  }
}

async function sendWebhook(s: Store, p: NotifyPayload): Promise<void> {
  const url = await getSetting(s, 'notify.webhook.url');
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

async function sendSlack(s: Store, p: NotifyPayload): Promise<void> {
  const url = await getSetting(s, 'notify.slack.webhook');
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

async function sendEmail(s: Store, p: NotifyPayload): Promise<void> {
  const host = await getSetting(s, 'notify.smtp.host');
  const to = await getSetting(s, 'notify.smtp.to');
  if (!host || !to) return;
  const { createTransport } = await import('nodemailer');
  const user = await getSetting(s, 'notify.smtp.user');
  const transport = createTransport({
    host,
    port: Number((await getSetting(s, 'notify.smtp.port')) ?? 587),
    secure: (await getSetting(s, 'notify.smtp.secure')) === 'true',
    auth: user ? { user, pass: (await getSetting(s, 'notify.smtp.pass')) ?? '' } : undefined,
  });
  await transport.sendMail({
    from: (await getSetting(s, 'notify.smtp.from')) ?? 'pulsedba@localhost',
    to,
    subject: `[PulseDBA ${p.rule.severity.toUpperCase()}] ${p.rule.name}`,
    text: `${p.message}\n\nRunbook:\n${p.runbook}`,
  });
}
