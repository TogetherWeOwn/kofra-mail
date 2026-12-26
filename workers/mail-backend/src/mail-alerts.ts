import type { AlertEvent } from './deliver.ts';
import type { RefusalReason } from './bounded-mime.ts';
import type { HandoffStuckAlert } from './internal-handoff.ts';
import { isDeliveryId } from './outbox.ts';
import { isLinkId } from './file-links.ts';
import { isLinkUploadId } from './link-values.ts';
import {
  dailySendAlert, dailySendAlertKey, dailySendAlertPrefix, SEND_ALERT_DAY_MS, SUPPRESSION_DIGEST, type DailySendAlert, type SendEventCode,
} from './send-alert-events.ts';

export type LinkReportedAlert = { code: 'link_reported' | 'link_confirm_stale' | 'delete_failed'; key: string };
export type ViewRefusedAlert = { code: 'view_refused'; key: string };
export const VIEW_REFUSED_REASONS: readonly RefusalReason[] = ['html_to_text', 'qp_unsplittable', 'rfc822_encoded', 'headers', 'structure'];
const isMessageId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

const DLQ_PREFIX = 'delivery_dlq:';
const FAILED_PREFIX = 'delivery_failed:';
const STUCK_PREFIX = 'delivery_stuck:';
const HANDOFF_STUCK_PREFIX = 'handoff_stuck:';
const LINK_REPORTED_PREFIX = 'link_reported:';
const VIEW_REFUSED_PREFIX = 'view_refused:';
const isLinkProbeNonce = (value: string) => /^[0-9a-f]{24}$/.test(value);
const ALERT_PAGE = 12;
const PRUNE_PAGE = 100;

function occurrenceKey(prefix: string, deliveryId: string, redrives: number): string {
  return redrives > 0 ? `${prefix}${deliveryId}:${redrives}` : `${prefix}${deliveryId}`;
}

export class MailAlerts {
  private readonly db: D1Database;
  constructor(db: D1Database) { this.db = db; }

  async recordFailed(deliveryId: string, redrives: number, now: number): Promise<void> {
    await this.db.prepare('INSERT OR IGNORE INTO mail_alerts (key, source, created_at) VALUES (?, ?, ?)')
      .bind(occurrenceKey(FAILED_PREFIX, deliveryId, redrives), 'mail:delivery_failed', now).run();
  }

  async recordStuck(deliveryId: string, redrives: number, now: number): Promise<void> {
    await this.db.prepare('INSERT OR IGNORE INTO mail_alerts (key, source, created_at) VALUES (?, ?, ?)')
      .bind(occurrenceKey(STUCK_PREFIX, deliveryId, redrives), 'mail:delivery_stuck', now).run();
  }

  async recordDlq(deliveryId: string | null, queueId: string, now: number): Promise<void> {
    const key = DLQ_PREFIX + (deliveryId ?? `invalid:${queueId}`);
    await this.db.prepare('INSERT OR IGNORE INTO mail_alerts (key, source, created_at) VALUES (?, ?, ?)')
      .bind(key, 'mail:delivery_dlq', now).run();
  }

  async recordSend(environment: string, code: SendEventCode, now: number): Promise<void> {
    await this.db.prepare('INSERT OR IGNORE INTO mail_alerts (key, source, created_at) VALUES (?, ?, ?)')
      .bind(dailySendAlertKey(environment, code, now), `mail:${code}`, now).run();
  }

  async recordSuppression(environment: string, occurrence: string): Promise<void> {
    const prefix = dailySendAlertPrefix(environment, SUPPRESSION_DIGEST);
    const key = `send-suppression:${environment}:${occurrence}`;
    await this.db.batch([
      this.db.prepare(`INSERT OR IGNORE INTO mail_alerts (key, source, created_at, sent_at)
        SELECT ?, ? || CAST(time / ? AS INTEGER), time, time FROM (SELECT unixepoch() * 1000 AS time)`)
        .bind(key, prefix, SEND_ALERT_DAY_MS),
      this.db.prepare(`INSERT OR IGNORE INTO mail_alerts (key, source, created_at)
        SELECT source, ?, (CAST(sent_at / ? AS INTEGER) + 1) * ? FROM mail_alerts WHERE key = ?`)
        .bind(`mail:${SUPPRESSION_DIGEST}`, SEND_ALERT_DAY_MS, SEND_ALERT_DAY_MS, key),
    ]);
  }

  async suppressionCount(event: DailySendAlert): Promise<number> {
    const row = await this.db.withSession('first-primary').prepare(`SELECT count(*) AS count FROM mail_alerts
      WHERE sent_at >= ? AND sent_at < ? AND source = ?`)
      .bind(event.time, event.time + SEND_ALERT_DAY_MS, event.occurrence).first<{ count: number }>();
    return row?.count ?? 0;
  }

  async recordViewRefused(reason: string, messageId: string, now: number): Promise<void> {
    await this.db.prepare('INSERT OR IGNORE INTO mail_alerts (key, source, created_at) VALUES (?, ?, ?)')
      .bind(`${VIEW_REFUSED_PREFIX}${reason}:${messageId}`, 'mail:view_refused', now).run();
  }

  async pending(now: number): Promise<Array<{ key: string; event?: AlertEvent | DailySendAlert | HandoffStuckAlert | LinkReportedAlert | ViewRefusedAlert }>> {
    const { results } = await this.db.withSession('first-primary').prepare(`SELECT key FROM mail_alerts
      WHERE sent_at IS NULL AND created_at BETWEEN 0 AND ? ORDER BY created_at, key LIMIT ?`).bind(now, ALERT_PAGE).all<{ key: string }>();
    return results.map(({ key }) => {
      if (key.startsWith('send-event:')) return { key, event: dailySendAlert(key) };
      if (key.startsWith(HANDOFF_STUCK_PREFIX)) return { key, event: { code: 'handoff_stuck' as const, key: key.slice(key.lastIndexOf(':') + 1) } };
      if (key.startsWith(LINK_REPORTED_PREFIX)) {
        const linkId = key.slice(LINK_REPORTED_PREFIX.length);
        return { key, event: isLinkId(linkId) ? { code: 'link_reported' as const, key: linkId } : undefined };
      }
      for (const code of ['link_confirm_stale', 'delete_failed'] as const) {
        if (!key.startsWith(`${code}:`)) continue;
        const upload = key.slice(code.length + 1);
        return { key, event: isLinkUploadId(upload) || (code === 'delete_failed' && isLinkProbeNonce(upload)) ? { code, key: upload } : undefined };
      }
      if (key.startsWith(VIEW_REFUSED_PREFIX)) {
        const [reason, messageId] = key.slice(VIEW_REFUSED_PREFIX.length).split(':');
        return { key, event: (VIEW_REFUSED_REASONS as readonly string[]).includes(reason) && isMessageId(messageId) ? { code: 'view_refused' as const, key: `${reason}:${messageId}` } : undefined };
      }
      const prefix = [FAILED_PREFIX, STUCK_PREFIX, DLQ_PREFIX].find(p => key.startsWith(p)) ?? DLQ_PREFIX;
      const code = prefix === FAILED_PREFIX ? 'delivery_failed' : prefix === STUCK_PREFIX ? 'delivery_stuck' : 'delivery_dlq';
      const [id, generation] = key.slice(prefix.length).split(':');
      const occurrence = generation && /^[1-9][0-9]{0,8}$/.test(generation) ? Number(generation) : undefined;
      return { key, event: { code, deliveryId: isDeliveryId(id) ? id : undefined, ...(occurrence ? { occurrence } : {}) } };
    });
  }

  async reserveSend(key: string, now: number, dayEnd = 0): Promise<boolean> {
    const row = await this.db.prepare(`UPDATE mail_alerts SET created_at = ?
      WHERE key = ? AND sent_at IS NULL AND created_at <= ? AND ? <= unixepoch() * 1000
      RETURNING key`).bind(now + 60_000, key, now, dayEnd).first();
    return row !== null;
  }

  async deferred(key: string, now: number): Promise<void> {
    await this.db.prepare('UPDATE mail_alerts SET created_at = max(created_at, ?) WHERE key = ? AND sent_at IS NULL').bind(now, key).run();
  }

  async sent(key: string, now: number): Promise<void> {
    await this.db.prepare('UPDATE mail_alerts SET sent_at = ? WHERE key = ? AND sent_at IS NULL').bind(now, key).run();
  }

  async prune(before: number): Promise<void> {
    await this.db.prepare(`DELETE FROM mail_alerts WHERE key IN (
      SELECT fact.key FROM mail_alerts fact WHERE fact.sent_at < ? AND NOT EXISTS (
        SELECT 1 FROM mail_alerts digest WHERE digest.key = fact.source AND digest.sent_at IS NULL
      ) ORDER BY fact.sent_at, fact.key LIMIT ?
    )`).bind(before, PRUNE_PAGE).run();
  }
}
