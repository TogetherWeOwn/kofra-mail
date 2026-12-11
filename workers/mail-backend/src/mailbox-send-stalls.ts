const STALL_AGE_MS = 24 * 60 * 60_000;
export const PRE_MARK_EXPIRIES = 5;

export class SendStalls {
  constructor(private readonly sql: SqlStorage) {}

  start(id: string, now: number): boolean {
    return this.sql.exec('INSERT OR IGNORE INTO mailbox_send_stalls (send_id, stall_since) VALUES (?, ?) RETURNING 1', id, now)
      .toArray().length > 0;
  }

  claim(id: string, now: number, expiresAt: number): void {
    this.sql.exec(`INSERT INTO mailbox_send_stalls (send_id, stall_since, lease_expires_at) VALUES (?, ?, ?)
      ON CONFLICT (send_id) DO UPDATE SET lease_expires_at = excluded.lease_expires_at`, id, now, expiresAt);
  }

  mark(id: string): void {
    this.sql.exec('UPDATE mailbox_send_stalls SET expiries = 0, lease_expires_at = NULL WHERE send_id = ?', id);
  }

  reached(id: string, now: number): void {
    this.sql.exec(`INSERT INTO mailbox_send_stalls (send_id, stall_since) VALUES (?, ?)
      ON CONFLICT (send_id) DO UPDATE SET stall_since = excluded.stall_since`, id, now);
  }

  expire(id: string, now: number): boolean {
    const [row] = this.sql.exec<{ expiries: number }>(`UPDATE mailbox_send_stalls SET expiries = expiries + 1, lease_expires_at = NULL
      WHERE send_id = ? AND lease_expires_at <= ? AND expiries < ? RETURNING expiries`, id, now, PRE_MARK_EXPIRIES).toArray();
    return row?.expiries === PRE_MARK_EXPIRIES;
  }

  release(id: string, now: number, beforeMark: boolean, quotaUntil?: number): void {
    this.sql.exec(`UPDATE mailbox_send_stalls SET lease_expires_at = NULL,
      expiries = CASE WHEN ? AND expiries < ? THEN 0 ELSE expiries END,
      stall_since = CASE WHEN stall_since + ? > ? THEN stall_since + ? ELSE stall_since END WHERE send_id = ?`,
    beforeMark ? 1 : 0, PRE_MARK_EXPIRIES, STALL_AGE_MS, now, quotaUntil === undefined ? 0 : Math.max(0, quotaUntil - now), id);
  }

  clear(id: string): void { this.sql.exec('DELETE FROM mailbox_send_stalls WHERE send_id = ?', id); }

  handoffNext(): number {
    const first = this.sql.exec<{ since: number | null }>(`SELECT min(h.since) AS since FROM mailbox_send_handoffs h WHERE EXISTS (
      SELECT 1 FROM mailbox_send_recipients r WHERE r.send_id = h.send_id AND r.kind = 'internal' AND r.state = 'pending')`).one().since;
    return first === null ? Infinity : first + STALL_AGE_MS;
  }

  next(): number {
    if (this.sql.exec(`SELECT 1 FROM mailbox_send_stalls WHERE expiries >= ${PRE_MARK_EXPIRIES} LIMIT 1`).toArray().length) return 0;
    const first = this.sql.exec<{ stall_since: number }>('SELECT stall_since FROM mailbox_send_stalls ORDER BY stall_since LIMIT 1').toArray()[0];
    return first ? first.stall_since + STALL_AGE_MS : Infinity;
  }
}
