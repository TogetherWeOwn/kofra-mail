import { fail, invalid, requireId } from './mailbox-api-input.ts';
import type { JournalEvent } from './mail-journal.ts';
import type { MailboxIndex } from './mailbox-index.ts';
import type { TimerKind, TimerTable } from './mailbox-timers.ts';

export const CASE_EXPIRY = 'case_expiry';
const PURGE_LIMIT = 32;
type CaseEvent = Extract<JournalEvent, { type: 'case_state' }>;

// Preserve the UTC time of day. A leap-day closure expires on February 28
// in the third year, which has no February 29.
export function caseDeadline(closedAt: number): number {
  const date = new Date(closedAt);
  const month = date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear() + 3);
  if (date.getUTCMonth() !== month) date.setUTCDate(0);
  const deadline = date.getTime();
  if (!Number.isSafeInteger(closedAt) || closedAt < 0 || !Number.isSafeInteger(deadline)) throw new Error('Invalid case closure time');
  return deadline;
}

export function caseClosure(sql: SqlStorage, threadId: string) {
  return sql.exec<{ closed_at: number; delete_at: number }>(
    'SELECT closed_at, delete_at FROM mailbox_closed_cases WHERE thread_id = ?', threadId).toArray()[0];
}

export function changeCase(sql: SqlStorage, ids: unknown, close: unknown, now: number): CaseEvent[] {
  if (typeof close !== 'boolean') return invalid('/set/caseClosed');
  if (!Array.isArray(ids) || ids.length !== 1) return invalid('/ids');
  const threadId = requireId(ids[0], '/ids/0');
  const existing = caseClosure(sql, threadId);
  if (existing && existing.delete_at <= now) return fail('not_found');
  if (!sql.exec('SELECT 1 FROM threads WHERE id = ? AND count > 0', threadId).toArray().length) return fail('not_found');
  return close === !!existing ? [] : [{ type: 'case_state', threadId, closedAt: close ? now : null }];
}

export function scheduleCase(timers: TimerTable, event: CaseEvent): void {
  if (event.closedAt === null) timers.delete(CASE_EXPIRY, event.threadId);
  else timers.set(CASE_EXPIRY, event.threadId, caseDeadline(event.closedAt));
}

export function caseExpiry(sql: SqlStorage, ready: () => { index: MailboxIndex } | undefined,
  journalDue: (timers: TimerTable) => void): TimerKind {
  return {
    run: timer => timer.local(timers => {
      const life = ready();
      if (!life) return;
      const closure = caseClosure(sql, timer.ref);
      if (!closure) { timers.delete(CASE_EXPIRY, timer.ref); return; }
      if (closure.delete_at > timer.now) { timers.set(CASE_EXPIRY, timer.ref, closure.delete_at); return; }
      const rows = sql.exec<{ id: string }>('SELECT id FROM messages WHERE thread_id = ? ORDER BY id LIMIT ?', timer.ref, PURGE_LIMIT).toArray();
      life.index.commitEvents(rows.map(({ id }) => ({ type: 'purge', id, caseRetention: true })));
      if (rows.length === PURGE_LIMIT && caseClosure(sql, timer.ref)) timers.set(CASE_EXPIRY, timer.ref, timer.now);
      else timers.delete(CASE_EXPIRY, timer.ref);
      journalDue(timers);
    }),
    rebuild(timers) {
      for (const row of sql.exec<{ thread_id: string; delete_at: number }>('SELECT thread_id, delete_at FROM mailbox_closed_cases')) {
        timers.set(CASE_EXPIRY, row.thread_id, row.delete_at);
      }
      return undefined;
    },
  };
}
