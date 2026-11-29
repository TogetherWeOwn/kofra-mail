import type { Alert } from './deliver.ts';
import type { MailAlerts } from './mail-alerts.ts';
import { STUCK_RETRIES, type Outbox } from './outbox.ts';
import { SEND_ALERT_DAY_MS, SUPPRESSION_DIGEST, type DailySendAlert } from './send-alert-events.ts';
import type { HandoffStuckAlert } from './internal-handoff.ts';
import type { LinkReportedAlert, ViewRefusedAlert } from './mail-alerts.ts';

export const RETENTION_MS = 35 * 24 * 60 * 60 * 1000;

type ReconcilePorts = {
  outbox: Pick<Outbox, 'due' | 'reserve' | 'alertDue' | 'alerted'>;
  mailAlerts?: Pick<MailAlerts, 'pending' | 'reserveSend' | 'sent' | 'deferred' | 'prune' | 'recordFailed' | 'recordStuck' | 'suppressionCount'>;
  now(): number;
  send(id: string): Promise<void>;
  alert: (event: Parameters<Alert>[0] | HandoffStuckAlert | LinkReportedAlert | ViewRefusedAlert) => Promise<void>;
  sendAlert?(event: DailySendAlert): Promise<void>;
};

export async function reconcile(ports: ReconcilePorts): Promise<{ enqueueErrors: number; alertErrors: number }> {
  const { outbox } = ports;
  const now = ports.now();
  let enqueueErrors = 0;
  let alertErrors = 0;
  for (const row of await outbox.due(now)) {
    if (row.retries >= STUCK_RETRIES) await ports.mailAlerts?.recordStuck(row.id, row.redrives, now);
    // The consumer decides terminal outcomes after calling the mailbox.
    if (await outbox.reserve(row.id, row.lease, now)) {
      try { await ports.send(row.id); } catch { enqueueErrors++; }
      // Failed or ambiguous sends retain their reservation and become due again at the next deadline.
    }
  }
  const { mailAlerts } = ports;
  for (const { id, redrives } of await outbox.alertDue()) {
    if (mailAlerts) {
      // Move the obligation into the persisted, rotating alert queue.
      await mailAlerts.recordFailed(id, redrives, now);
    } else {
      try { await ports.alert({ code: 'delivery_failed', deliveryId: id }); }
      catch { alertErrors++; continue; }
    }
    await outbox.alerted(id, redrives, now);
  }
  if (mailAlerts) {
    for (const { key, event } of await mailAlerts.pending(now)) {
      if (!event) {
        console.log({ metric: 'mail_alert_invalid' });
        await mailAlerts.sent(key, ports.now());
        continue;
      }
      if ('environment' in event) {
        const dayEnd = event.code === SUPPRESSION_DIGEST ? event.time + SEND_ALERT_DAY_MS : undefined;
        if (!ports.sendAlert || !await mailAlerts.reserveSend(key, now, dayEnd)) continue;
        try {
          if (event.code === SUPPRESSION_DIGEST) event.count = await mailAlerts.suppressionCount(event);
          await ports.sendAlert(event);
        }
        catch { alertErrors++; continue; } // The reservation rotates the failed attempt.
      } else {
        try { await ports.alert(event); }
        catch { alertErrors++; await mailAlerts.deferred(key, ports.now()); continue; }
      }
      await mailAlerts.sent(key, ports.now());
    }
    await mailAlerts.prune(now - RETENTION_MS);
  }
  // Completed deliveries are pruned by their mailbox after a confirmed backup.
  return { enqueueErrors, alertErrors };
}
