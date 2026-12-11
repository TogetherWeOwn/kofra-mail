import { TIMERS_SCHEMA } from './mailbox-schema.ts';

// One mailbox object has one Durable Object alarm. Every scheduled job is a row
// here, and the alarm is armed at the earliest row.

export const TIMER_BATCH = 64;
export const TIMER_RETRY_MS = 60_000;
export const TIMER_HANDLER_BUDGET_MS = 30_000;
export const TIMER_RUN_BUDGET_MS = 60_000;
export const TIMER_LEASE_MS = 5 * 60_000;
export const JOURNAL_FLUSH = 'journal_flush';
export const JOURNAL_FLUSH_REF = 'lane';

export type TimerRow = { due_at: number; kind: string; ref: string; claim?: string | null };

type SyncStep<T> = T extends PromiseLike<unknown> ? [never] : [];

export type TimerRun = {
  ref: string;
  now: number;
  local<T>(step: (timers: TimerTable) => T, ...sync: SyncStep<T>): Promise<T>;
};

export type TimerKind = {
  run(timer: TimerRun): Promise<void>;
  rebuild?(timers: TimerTable, now: number): undefined;
};

const KIND = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_REF = 256;

export function validTimerKind(kind: unknown): kind is string { return typeof kind === 'string' && KIND.test(kind); }

function check(kind: string, ref: string, at?: number) {
  if (!validTimerKind(kind) || typeof ref !== 'string' || !ref.length || ref.length > MAX_REF ||
      // The platform alarm takes only positive times; anything due now is armed as overdue.
      (at !== undefined && (!Number.isSafeInteger(at) || at < 1))) {
    throw new Error('Invalid mailbox timer');
  }
}

export class TimerTable {
  private revoked = false;

  constructor(private readonly sql: SqlStorage) {
    sql.exec(TIMERS_SCHEMA);
  }

  revoke(): void { this.revoked = true; }

  private live(): SqlStorage {
    if (this.revoked) throw new Error('Mailbox timer step has ended');
    return this.sql;
  }

  due(kind: string, ref: string): number | null {
    const row = this.live().exec<{ due_at: number }>('SELECT due_at FROM timers WHERE kind = ? AND ref = ?', kind, ref).toArray()[0];
    return row?.due_at ?? null;
  }

  set(kind: string, ref: string, at: number): void {
    check(kind, ref, at);
    this.live().exec(`INSERT INTO timers (due_at, kind, ref, claim, requested) VALUES (?, ?, ?, NULL, NULL)
      ON CONFLICT(kind, ref) DO UPDATE SET due_at = excluded.due_at, claim = NULL, requested = NULL`, at, kind, ref);
  }

  lower(kind: string, ref: string, at: number): void {
    check(kind, ref, at);
    this.live().exec(`INSERT INTO timers (due_at, kind, ref, claim, requested) VALUES (?, ?, ?, NULL, NULL)
      ON CONFLICT(kind, ref) DO UPDATE SET
        due_at = min(due_at, excluded.due_at),
        claim = CASE WHEN excluded.due_at < due_at THEN NULL ELSE claim END,
        requested = CASE WHEN excluded.due_at < due_at THEN NULL WHEN claim IS NULL THEN requested
          ELSE min(coalesce(requested, excluded.due_at), excluded.due_at) END`, at, kind, ref);
  }

  delete(kind: string, ref: string): void {
    check(kind, ref);
    this.live().exec('DELETE FROM timers WHERE kind = ? AND ref = ?', kind, ref);
  }

  claim(kind: string, ref: string, at: number, token: string): void {
    check(kind, ref, at);
    this.live().exec(`INSERT INTO timers (due_at, kind, ref, claim) VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, ref) DO UPDATE SET due_at = excluded.due_at, claim = excluded.claim`, at, kind, ref, token);
  }

  owned(kind: string, ref: string, token: string): boolean {
    return this.live().exec('SELECT 1 FROM timers WHERE kind = ? AND ref = ? AND claim = ?', kind, ref, token).toArray().length === 1;
  }

  setIfOwned(kind: string, ref: string, token: string, at: number): void {
    check(kind, ref, at);
    this.live().exec(`UPDATE timers SET due_at = min(?, coalesce(requested, ?)), claim = NULL, requested = NULL
      WHERE kind = ? AND ref = ? AND claim = ?`, at, at, kind, ref, token);
  }

  settleIfOwned(kind: string, ref: string, token: string, fallback: number): void {
    check(kind, ref, fallback);
    this.live().exec(`UPDATE timers SET due_at = coalesce(requested, ?), claim = NULL, requested = NULL
      WHERE kind = ? AND ref = ? AND claim = ?`, fallback, kind, ref, token);
  }

  deleteIfOwned(kind: string, ref: string, token: string): void {
    this.live().exec(`UPDATE timers SET due_at = requested, claim = NULL, requested = NULL
      WHERE kind = ? AND ref = ? AND claim = ? AND requested IS NOT NULL`, kind, ref, token);
    this.live().exec('DELETE FROM timers WHERE kind = ? AND ref = ? AND claim = ?', kind, ref, token);
  }

  earliest(): number | null {
    const row = this.live().exec<{ due_at: number }>('SELECT due_at FROM timers ORDER BY due_at, kind, ref LIMIT 1').toArray()[0];
    return row?.due_at ?? null;
  }

  dueRows(now: number, limit = TIMER_BATCH, exceptKind = ''): TimerRow[] {
    return this.live().exec<TimerRow>(`SELECT due_at, kind, ref, claim FROM timers WHERE due_at <= ? AND kind <> ?
      ORDER BY due_at, kind, ref LIMIT ?`, now, exceptKind, limit).toArray();
  }
}
