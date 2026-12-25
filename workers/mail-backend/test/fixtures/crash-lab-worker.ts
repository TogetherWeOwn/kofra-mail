import { DurableObject } from 'cloudflare:workers';
import { handleMailApi, type LocalPrincipal, type MailApiEnvironment } from '../../../../apps/web/src/lib/server/mail-api.ts';
import { MailAdmin, revokeFileLink } from '../../src/admin.ts';
import { ContentLookup } from '../../src/content-lookup.ts';
import { Mailbox } from '../../src/mailbox-do.ts';
import { MailboxIndex, storedLifecycle } from '../../src/mailbox-index.ts';
import { JOURNAL_FLUSH, JOURNAL_FLUSH_REF, TimerTable } from '../../src/mailbox-timers.ts';
import { type Lifecycle, SETTINGS_FLUSH_MS } from '../../src/mailbox-recovery.ts';
import { mailboxName } from '../../src/mailbox-name.ts';
import { mailObjects } from '../../src/mail-objects.ts';
import { parseObjectKey } from '../../src/object-key.ts';
import { Outbox } from '../../src/outbox.ts';
import { SendQuota } from '../../src/send-quota.ts';
import { Sweeper } from '../../src/sweeper-do.ts';
import { SweepLedger } from '../../src/sweep-ledger.ts';
import { handleEmail, handleQueue, handleScheduled, type Env as BaseEnv, type SendDispatch } from '../../src/worker.ts';
import { consumeBatch, type Env as SendWorkerEnv } from '../../../mail-send/src/entry.ts';
import { sweepLinkObjects } from '../../src/link-sweep.ts';
import { sweepDriveSaves } from '../../src/drive-save-sweep.ts';
import { reconcileSendResults } from '../../src/reconcile-send-results.ts';
import { reconcileHandoffs } from '../../src/internal-handoff.ts';
import { LinkStorageStore } from '../../../../packages/link-storage/src/store.ts';
import { checkLinkLocation } from '../../../../packages/link-storage/src/check.ts';
import { S3Credentials } from '../../../../packages/link-storage/src/credentials.ts';
import { linkKek } from '../../../../packages/link-storage/src/kek.ts';
import type { LinkLocationFields } from '../../../../packages/link-storage/src/location.ts';
import type { ResultNotice } from '../../src/send-consumer.ts';
import type { AlertBinding } from '../../src/alerts.ts';
import { kofra } from '../../src/kofra.ts';

export { MailAdmin, ContentLookup };

const CRASH_PREFIX = 'CRASH_LAB_STOP:';
const MUTATING_SQL = /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i;
const DDL_OR_UPGRADE = /^(?:CREATE|ALTER|DROP)\b/i;

function isMutatingSql(sql: string): boolean {
  const stripped = sql.replace(/--[^\n]*/g, ' ').trim();
  if (/^(SELECT|EXPLAIN|PRAGMA)\b/i.test(stripped)) return false;
  if (DDL_OR_UPGRADE.test(stripped)) return false;
  if (stripped.includes('mailbox_filename_reindex') && stripped.includes('checked_through')) return false;
  return MUTATING_SQL.test(stripped);
}

export class CrashStopError extends Error {
  readonly writeIndex: number;
  constructor(writeIndex: number, detail: string) {
    super(`${CRASH_PREFIX}${writeIndex}:${detail}`);
    this.name = 'CrashStopError';
    this.writeIndex = writeIndex;
  }
}

export function isCrashStop(error: unknown): boolean {
  return error instanceof CrashStopError || (error instanceof Error && error.message.includes(CRASH_PREFIX));
}

type GateReply = {
  mode: 'off' | 'trace' | 'stop';
  epoch: number;
  count: number;
  stopAfter: number | null;
  stopped: boolean;
  crash: boolean;
  now: number;
};

type CrashEnv = Omit<BaseEnv, 'MAILBOX' | 'SWEEPER' | 'SEND_QUOTA'> & {
  CRASH_GATE: Fetcher;
  EMAIL_SINK: Fetcher;
  CSRF_KEY: string;
  SEND_QUOTA: DurableObjectNamespace<CrashSendQuota>;
  MAILBOX: DurableObjectNamespace<CrashMailbox>;
  SWEEPER: DurableObjectNamespace<CrashSweeper>;
  MAIL_CONTENT?: MailApiEnvironment['MAIL_CONTENT'];
  MAIL_DRAFT_UPLOADS_ENABLED?: string;
  MAIL_FILE_LINKS_ENABLED?: string;
  MAIL_FILE_LINK_SWEEP_ENABLED?: string;
  LINK_HOST?: string;
  LINK_LOCATIONS?: string;
  LINK_CRED_KEK?: string;
  LINK_READ_CREDENTIALS?: string;
  LINK_WRITE_CREDENTIALS?: string;
  LINK_REFUSED_ZONES?: string;
};

// Controllable simulated clock, mode flag, and active DO crash states shared within the isolate.
const realDateNow = Date.now;
const realFetch = globalThis.fetch.bind(globalThis);
let simNow: number | null = null;
let workerMode: 'off' | 'trace' | 'stop' = 'off';
let s3StopTriggered = false;
let activeGate: Fetcher | null = null;
const activeDoStates = new Set<DoCrashState>();
Date.now = () => simNow ?? realDateNow();

const CRASH_S3_HOSTS = new Set(['kofra.crash.test', 'links.crash.test', 'ws-links.crash.test']);

// Per-context FIFO write mutex used when mode !== 'off' so concurrent Promise.all / Promise.allSettled
// writes (e.g. handleScheduled) execute deterministically and cannot slip past a crash stop.
// Stored per-DoCrashState (so a DO ctx.abort() never blocks other DOs) and per-Worker (which never calls ctx.abort()).
let workerWriteGateTail: Promise<void> = Promise.resolve();
async function withWriteGate<T>(doState: DoCrashState | undefined, fn: () => Promise<T>): Promise<T> {
  const active = doState ? doState.mode !== 'off' : workerMode !== 'off';
  if (!active) return fn();
  const prev = doState ? doState.writeGateTail : workerWriteGateTail;
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  if (doState) doState.writeGateTail = next;
  else workerWriteGateTail = next;
  await prev;
  try {
    return await fn();
  } finally {
    // Yield a short microtask chain (pure V8 microtasks, no workerd timers) so the current caller's
    // post-I/O async wrappers (e.g. kofra -> SweepLedger transactionSync) finish before the next
    // concurrent Promise.all write enters, keeping trace and stop write orders identical.
    void Promise.resolve()
      .then(() => undefined)
      .then(() => undefined)
      .then(() => undefined)
      .then(() => undefined)
      .then(() => undefined)
      .then(() => undefined)
      .then(release);
  }
}

async function flushActiveDoStatesBeforeOutbound(): Promise<void> {
  if (!activeGate || workerMode === 'off') return;
  for (const state of activeDoStates) {
    if (state.mode === 'off') continue;
    if (state.stopped) throw new CrashStopError(0, 'already-stopped');
    const reply = await syncDoGate(activeGate, state);
    if (reply.stopped || state.stopped) {
      state.stopped = true;
      throw new CrashStopError(reply.count, 'already-stopped');
    }
  }
}

async function syncActiveDoStatesAfterOutbound(): Promise<void> {
  if (!activeGate || workerMode === 'off') return;
  for (const state of activeDoStates) {
    if (state.mode === 'off') continue;
    await syncDoGate(activeGate, state);
  }
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  let host = '';
  try { host = new URL(reqUrl).hostname; } catch { host = ''; }
  const isCrashS3Write = CRASH_S3_HOSTS.has(host) && (method === 'PUT' || method === 'POST' || method === 'DELETE');
  if (!isCrashS3Write || workerMode === 'off') {
    return realFetch(input, init);
  }
  const activeDo = activeDoStates.size === 1 ? [...activeDoStates][0] : undefined;
  let abortedText: string | null = null;
  const res = await withWriteGate(activeDo, async () => {
    await flushActiveDoStatesBeforeOutbound();
    const response = await realFetch(input, init);
    if (response.status === 599) {
      s3StopTriggered = true;
      abortedText = await response.text().catch(() => 'CRASH_LAB_STOP:s3');
      for (const state of activeDoStates) {
        if (state.mode !== 'off') state.stopped = true;
      }
      return response;
    }
    await syncActiveDoStatesAfterOutbound();
    return response;
  });
  if (abortedText !== null) {
    throw new CrashStopError(0, abortedText);
  }
  return res;
}) as typeof globalThis.fetch;

async function reportStartupWrite(
  gate: Fetcher,
  store: string,
  op: string,
  detail: string,
): Promise<void> {
  // Observe constructor-time writes (e.g. Mailbox.adoptArmedAlarm setAlarm on DO restart) without
  // blocking or altering production startup behavior, so CrashLab can distinguish startup writes
  // before gate reset from monitored post-stop writes.
  await gate.fetch('https://crash-gate.test/startup-write', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ store, op, detail }),
  }).catch(() => undefined);
}

async function gateCall(
  gate: Fetcher,
  path: string,
  payload?: Record<string, unknown>,
): Promise<GateReply> {
  activeGate = gate;
  const response = await gate.fetch(`https://crash-gate.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  const reply = (await response.json()) as GateReply;
  if (reply.now > 0) simNow = reply.now;
  workerMode = reply.mode;
  return reply;
}

type DoCrashState = {
  mode: 'off' | 'trace' | 'stop';
  epoch: number;
  remaining: number | null;
  stopped: boolean;
  pendingSync: Array<{ store: string; op: string; detail: string }>;
  txDepth: number;
  inConstructor: boolean;
  writeGateTail: Promise<void>;
  origSync: () => Promise<void>;
  origAbort: (reason?: string) => void;
};

function applyGateReplyToDo(state: DoCrashState, reply: GateReply): void {
  state.mode = reply.mode;
  if (state.epoch !== reply.epoch) {
    state.epoch = reply.epoch;
    state.stopped = reply.stopped;
    state.pendingSync.length = 0;
  } else {
    state.stopped = reply.mode === 'stop' ? (state.stopped || reply.stopped) : reply.stopped;
  }
  state.remaining = reply.mode === 'stop' && reply.stopAfter !== null ? Math.max(0, reply.stopAfter - reply.count) : null;
}

async function syncDoGate(gate: Fetcher, state: DoCrashState, setNow?: number): Promise<GateReply> {
  const pending = state.pendingSync.splice(0, state.pendingSync.length);
  const reply = await gateCall(gate, '/sync', setNow !== undefined ? { pending, setNow } : { pending });
  applyGateReplyToDo(state, reply);
  return reply;
}

async function reportAsyncWrite(
  gate: Fetcher,
  store: string,
  op: string,
  detail: string,
  doState?: DoCrashState,
): Promise<void> {
  if (doState ? doState.mode === 'off' : workerMode === 'off') return;
  const pending = doState ? doState.pendingSync.splice(0, doState.pendingSync.length) : [];
  const reply = await gateCall(gate, '/after', { store, op, detail, pending });
  if (doState) applyGateReplyToDo(doState, reply);
  if (reply.crash) {
    if (doState) doState.stopped = true;
    throw new CrashStopError(reply.count, `${store}:${op}:${detail}`);
  }
}

async function guardBeforeAsyncWrite(gate: Fetcher, doState?: DoCrashState): Promise<void> {
  if (doState ? doState.mode === 'off' : workerMode === 'off') return;
  if (doState?.stopped) throw new CrashStopError(0, 'already-stopped');
  const pending = doState ? doState.pendingSync.splice(0, doState.pendingSync.length) : [];
  const reply = await gateCall(gate, '/check', pending.length ? { pending } : undefined);
  if (doState) applyGateReplyToDo(doState, reply);
  if (reply.stopped || reply.crash || doState?.stopped) {
    if (doState) doState.stopped = true;
    throw new CrashStopError(reply.count, 'already-stopped');
  }
}

function wrapD1(db: D1Database, gate: Fetcher, doState?: DoCrashState): D1Database {
  const wrapStmt = (stmt: D1PreparedStatement, query: string): D1PreparedStatement => {
    const mutating = isMutatingSql(query);
    const label = query.replace(/\s+/g, ' ').trim().slice(0, 64);
    const runChecked = async <T>(op: string, fn: () => Promise<T>): Promise<T> => {
      if (!mutating) return fn();
      return withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        const res = await fn();
        // Skip 0-change no-op D1 writes (e.g., pruning empty tables) so every crash point is a real mutation.
        const changes = (res as { meta?: { changes?: number } } | null)?.meta?.changes;
        if (op === 'run' && changes === 0) return res;
        await reportAsyncWrite(gate, 'd1', op, label, doState);
        return res;
      });
    };
    const proxy: D1PreparedStatement = {
      bind: (...values: unknown[]) => wrapStmt(stmt.bind(...values), query),
      first: (<T = unknown>(colName?: string) =>
        runChecked('first', () => (colName === undefined ? stmt.first<T>() : stmt.first<T>(colName)))) as D1PreparedStatement['first'],
      run: <T = Record<string, unknown>>() => runChecked('run', () => stmt.run<T>()),
      all: <T = Record<string, unknown>>() => runChecked('all', () => stmt.all<T>()),
      raw: (<T = unknown[]>(options?: { columnNames: true }) =>
        runChecked<unknown>('raw', () => (options ? stmt.raw<T>(options) : stmt.raw<T>()))) as D1PreparedStatement['raw'],
    };
    (proxy as unknown as { __rawStmt: D1PreparedStatement }).__rawStmt = stmt;
    return proxy;
  };
  const unwrap = (stmt: D1PreparedStatement): D1PreparedStatement =>
    (stmt as unknown as { __rawStmt?: D1PreparedStatement }).__rawStmt ?? stmt;

  const wrapSession = (session: D1DatabaseSession): D1DatabaseSession => ({
    prepare: (query: string) => wrapStmt(session.prepare(query), query),
    batch: async <T = unknown>(stmts: D1PreparedStatement[]) =>
      withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        const res = await session.batch<T>(stmts.map(unwrap));
        await reportAsyncWrite(gate, 'd1', 'batch', `batch(${stmts.length})`, doState);
        return res;
      }),
    getBookmark: () => session.getBookmark(),
  });

  return {
    prepare: (query: string) => wrapStmt(db.prepare(query), query),
    batch: async <T = unknown>(stmts: D1PreparedStatement[]) =>
      withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        const res = await db.batch<T>(stmts.map(unwrap));
        await reportAsyncWrite(gate, 'd1', 'batch', `batch(${stmts.length})`, doState);
        return res;
      }),
    exec: async (query: string) =>
      withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        const res = await db.exec(query);
        await reportAsyncWrite(gate, 'd1', 'exec', query.slice(0, 48), doState);
        return res;
      }),
    withSession: (constraintOrBookmark?: string) => wrapSession(db.withSession(constraintOrBookmark)),
    dump: () => db.dump(),
  };
}

function wrapR2(bucket: R2Bucket, gate: Fetcher, doState?: DoCrashState): R2Bucket {
  return {
    head: (key) => bucket.head(key),
    get: ((key: string, options?: R2GetOptions) => bucket.get(key, options)) as R2Bucket['get'],
    list: (options) => bucket.list(options),
    put: (async (key: string, value: Parameters<R2Bucket['put']>[1], options?: R2PutOptions) =>
      withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        const res = await bucket.put(key, value, options);
        await reportAsyncWrite(gate, 'r2', 'put', key, doState);
        return res;
      })) as R2Bucket['put'],
    delete: async (keys: string | string[]) =>
      withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        await bucket.delete(keys);
        const label = Array.isArray(keys) ? `${keys[0] ?? ''}(+${keys.length})` : keys;
        await reportAsyncWrite(gate, 'r2', 'delete', label, doState);
      }),
    createMultipartUpload: async (key, options) =>
      withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        const res = await bucket.createMultipartUpload(key, options);
        await reportAsyncWrite(gate, 'r2', 'createMultipartUpload', key, doState);
        return res;
      }),
    resumeMultipartUpload: (key, uploadId) => bucket.resumeMultipartUpload(key, uploadId),
  };
}

function wrapAlertBinding(orig: AlertBinding | undefined, gate: Fetcher, doState?: DoCrashState): AlertBinding | undefined {
  if (!orig) return undefined;
  return {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
      withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        const res = await orig.fetch(input, init);
        await reportAsyncWrite(gate, 'alerts', 'post', typeof input === 'string' ? input : 'alert', doState);
        return res;
      })) as AlertBinding['fetch'],
  };
}

// Wrap DO ctx.storage so every SQLite transactionSync, standalone mutating sql.exec, KV put/delete, and alarm write is traced & stoppable.
function instrumentDoStorage(
  ctx: DurableObjectState,
  gate: Fetcher,
  ownerLabel: string,
): { wrappedCtx: DurableObjectState; state: DoCrashState; rawSql: SqlStorage; rawStorage: DurableObjectStorage } {
  const rawStorage = ctx.storage;
  const rawSql = rawStorage.sql;
  const origTx = rawStorage.transactionSync.bind(rawStorage);
  const origExec = rawSql.exec.bind(rawSql);
  const origPut = rawStorage.put.bind(rawStorage);
  const origDelete = rawStorage.delete.bind(rawStorage);
  const origDeleteAll = rawStorage.deleteAll.bind(rawStorage);
  const origSetAlarm = rawStorage.setAlarm.bind(rawStorage);
  const origDeleteAlarm = rawStorage.deleteAlarm.bind(rawStorage);
  const origSync = rawStorage.sync.bind(rawStorage);
  const origAbort = ctx.abort.bind(ctx);

  const state: DoCrashState = {
    mode: 'off',
    epoch: -1,
    remaining: null,
    stopped: false,
    pendingSync: [],
    txDepth: 0,
    inConstructor: true,
    writeGateTail: Promise.resolve(),
    origSync,
    origAbort,
  };

  let txSawMutation = false;
  let txFirstSql = '';

  const onSyncWriteCommitted = (op: string, detail: string) => {
    if (state.inConstructor || state.mode === 'off') return;
    if (state.mode === 'trace') {
      state.pendingSync.push({ store: 'do_sql', op, detail });
      return;
    }
    if (state.mode === 'stop') {
      if (state.stopped) throw new CrashStopError(0, `already-stopped:${detail}`);
      state.pendingSync.push({ store: 'do_sql', op, detail });
      if (state.remaining !== null) {
        state.remaining--;
        if (state.remaining === 0) {
          state.stopped = true;
          throw new CrashStopError(0, `do_sql:${op}:${detail}`);
        }
      }
    }
  };

  const wrappedSql = new Proxy(rawSql, {
    get(target, prop) {
      if (prop === 'exec') {
        return <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) => {
          const mutating = isMutatingSql(query);
          if (mutating && !state.inConstructor && state.stopped) {
            throw new CrashStopError(0, `already-stopped:${ownerLabel}`);
          }
          const cursor = origExec<T>(query, ...bindings);
          if (mutating) {
            const hasReturning = /\bRETURNING\b/i.test(query);
            const label = `${ownerLabel}:${query.replace(/\s+/g, ' ').trim().slice(0, 48)}`;
            if (hasReturning && state.txDepth === 0) {
              // SQLite RETURNING statements execute lazily when the cursor is consumed; defer commit
              // accounting until .toArray() / .one() / iteration finishes so the cursor is never left open on abort.
              let reported = false;
              const finishReturning = () => {
                if (reported) return;
                reported = true;
                if (cursor.rowsWritten > 0) onSyncWriteCommitted('sql_exec', label);
              };
              return new Proxy(cursor, {
                get(cTarget, cProp) {
                  if (cProp === 'toArray') {
                    return () => {
                      const rows = cTarget.toArray();
                      finishReturning();
                      return rows;
                    };
                  }
                  if (cProp === 'one') {
                    return () => {
                      const row = cTarget.one();
                      finishReturning();
                      return row;
                    };
                  }
                  if (cProp === 'next') {
                    return () => {
                      const step = cTarget.next();
                      if (step.done) finishReturning();
                      return step;
                    };
                  }
                  const val = Reflect.get(cTarget, cProp);
                  return typeof val === 'function' ? val.bind(cTarget) : val;
                },
              });
            }
            if (!hasReturning && cursor.rowsWritten === 0) return cursor;
            if (state.txDepth > 0) {
              txSawMutation = true;
              if (!txFirstSql) txFirstSql = label;
            } else {
              onSyncWriteCommitted('sql_exec', label);
            }
          }
          return cursor;
        };
      }
      const val = Reflect.get(target, prop);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const wrappedStorage = new Proxy(rawStorage, {
    get(target, prop) {
      if (prop === 'sql') return wrappedSql;
      if (prop === 'transactionSync') {
        return <T>(closure: () => T): T => {
          if (!state.inConstructor && state.stopped) throw new CrashStopError(0, `already-stopped:${ownerLabel}`);
          const outer = state.txDepth === 0;
          if (outer) {
            txSawMutation = false;
            txFirstSql = '';
          }
          state.txDepth++;
          let result: T;
          try {
            result = origTx(closure);
          } finally {
            state.txDepth--;
          }
          if (outer && txSawMutation) {
            onSyncWriteCommitted('tx', txFirstSql);
          }
          return result;
        };
      }
      if (prop === 'put') {
        return async (...args: unknown[]) => {
          if (state.inConstructor) {
            await (origPut as (...a: unknown[]) => Promise<void>)(...args);
            await reportStartupWrite(gate, 'do_kv', 'put', `${ownerLabel}:constructor:${String(args[0])}`);
            return;
          }
          return withWriteGate(state, async () => {
            await guardBeforeAsyncWrite(gate, state);
            await (origPut as (...a: unknown[]) => Promise<void>)(...args);
            await reportAsyncWrite(gate, 'do_kv', 'put', `${ownerLabel}:${String(args[0])}`, state);
          });
        };
      }
      if (prop === 'delete') {
        return async (...args: unknown[]) => {
          if (state.inConstructor) {
            const res = await (origDelete as (...a: unknown[]) => Promise<unknown>)(...args);
            await reportStartupWrite(gate, 'do_kv', 'delete', `${ownerLabel}:constructor:${String(args[0])}`);
            return res;
          }
          return withWriteGate(state, async () => {
            await guardBeforeAsyncWrite(gate, state);
            const res = await (origDelete as (...a: unknown[]) => Promise<unknown>)(...args);
            await reportAsyncWrite(gate, 'do_kv', 'delete', `${ownerLabel}:${String(args[0])}`, state);
            return res;
          });
        };
      }
      if (prop === 'deleteAll') {
        return async (...args: unknown[]) => {
          if (state.inConstructor) {
            await (origDeleteAll as (...a: unknown[]) => Promise<void>)(...args);
            await reportStartupWrite(gate, 'do_kv', 'deleteAll', `${ownerLabel}:constructor`);
            return;
          }
          return withWriteGate(state, async () => {
            await guardBeforeAsyncWrite(gate, state);
            await (origDeleteAll as (...a: unknown[]) => Promise<void>)(...args);
            await reportAsyncWrite(gate, 'do_kv', 'deleteAll', ownerLabel, state);
          });
        };
      }
      if (prop === 'setAlarm') {
        return async (scheduledTime: number | Date, options?: DurableObjectSetAlarmOptions) => {
          if (state.inConstructor) {
            await origSetAlarm(scheduledTime, options);
            await reportStartupWrite(gate, 'do_alarm', 'setAlarm', `${ownerLabel}:constructor`);
            return;
          }
          return withWriteGate(state, async () => {
            await guardBeforeAsyncWrite(gate, state);
            await origSetAlarm(scheduledTime, options);
            await reportAsyncWrite(gate, 'do_alarm', 'setAlarm', ownerLabel, state);
          });
        };
      }
      if (prop === 'deleteAlarm') {
        return async (options?: DurableObjectSetAlarmOptions) => {
          if (state.inConstructor) {
            await origDeleteAlarm(options);
            await reportStartupWrite(gate, 'do_alarm', 'deleteAlarm', `${ownerLabel}:constructor`);
            return;
          }
          return withWriteGate(state, async () => {
            await guardBeforeAsyncWrite(gate, state);
            await origDeleteAlarm(options);
            await reportAsyncWrite(gate, 'do_alarm', 'deleteAlarm', ownerLabel, state);
          });
        };
      }
      const val = Reflect.get(target, prop);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  try {
    Object.defineProperty(ctx, 'storage', { value: wrappedStorage, configurable: true, writable: true });
  } catch {
    // Fallback: patch methods directly on rawStorage & rawSql if ctx.storage is non-configurable.
    const s = rawStorage as unknown as Record<string, unknown>;
    s.transactionSync = wrappedStorage.transactionSync;
    s.put = wrappedStorage.put;
    s.delete = wrappedStorage.delete;
    s.deleteAll = wrappedStorage.deleteAll;
    s.setAlarm = wrappedStorage.setAlarm;
    s.deleteAlarm = wrappedStorage.deleteAlarm;
    (rawSql as unknown as Record<string, unknown>).exec = wrappedSql.exec;
  }

  return { wrappedCtx: ctx, state, rawSql, rawStorage };
}

async function runDoOp<T>(gate: Fetcher, state: DoCrashState, fn: () => Promise<T>, setNow?: number): Promise<T> {
  state.inConstructor = false;
  activeDoStates.add(state);
  const reply = await syncDoGate(gate, state, setNow);
  if (reply.stopped) {
    state.stopped = true;
    activeDoStates.delete(state);
    throw new CrashStopError(reply.count, 'already-stopped');
  }
  try {
    const res = await fn();
    if (state.stopped) {
      const pending = state.pendingSync.splice(0, state.pendingSync.length);
      activeDoStates.delete(state);
      await state.origSync();
      await gateCall(gate, '/sync-crash', { pending, reason: 'stopped-during-op' });
      state.origAbort('CrashLabStop');
      throw new CrashStopError(0, 'stopped-during-op');
    }
    if (reply.mode !== 'off' || state.pendingSync.length > 0) await syncDoGate(gate, state);
    return res;
  } catch (error) {
    if (isCrashStop(error) || state.stopped || (s3StopTriggered && state.mode === 'stop')) {
      state.stopped = true;
      const pending = state.pendingSync.splice(0, state.pendingSync.length);
      activeDoStates.delete(state);
      await state.origSync();
      await gateCall(gate, '/sync-crash', { pending, reason: error instanceof Error ? error.message : String(error) });
      state.origAbort('CrashLabStop');
      throw new CrashStopError(0, error instanceof Error ? error.message : String(error));
    } else if (reply.mode !== 'off' || state.pendingSync.length > 0) {
      await syncDoGate(gate, state);
    }
    throw error;
  } finally {
    activeDoStates.delete(state);
  }
}

// Per-isolate queue capture queues (pushed to CRASH_GATE via /enqueue so Node host sees all enqueued items across DO restarts!)
function makeGateQueue<T>(name: string, gate: Fetcher, doState?: DoCrashState): Queue<T> {
  return {
    send: async (body: T) =>
      withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        await gateCall(gate, '/enqueue', { queue: name, items: [body] });
        await reportAsyncWrite(gate, 'queue', `${name}.send`, JSON.stringify(body).slice(0, 200), doState);
        return { messageId: `msg-${crypto.randomUUID()}`, metadata: {} } as unknown as QueueSendResponse;
      }),
    sendBatch: async (messages: Iterable<MessageSendRequest<T>>) =>
      withWriteGate(doState, async () => {
        await guardBeforeAsyncWrite(gate, doState);
        const list = [...messages].map((m) => m.body);
        await gateCall(gate, '/enqueue', { queue: name, items: list });
        await reportAsyncWrite(gate, 'queue', `${name}.sendBatch`, `batch(${list.length})`, doState);
        return { messageIds: list.map(() => `msg-${crypto.randomUUID()}`), metadata: {} } as unknown as QueueSendBatchResponse;
      }),
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0, oldestMessageTimestamp: null }) as unknown as QueueMetrics,
  };
}

// Cloudflare applies jurisdiction placement in the hosted runtime. Workerd
// exposes the method but throws when creating a jurisdiction-restricted namespace.
function withEuJurisdiction<T extends object>(ns: T): T {
  return new Proxy(ns, {
    get(target, prop, receiver) {
      if (prop === 'jurisdiction') {
        return (region: string) => {
          if (region !== 'eu') throw new Error(`Unexpected jurisdiction: ${region}`);
          return receiver;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function wrapCrossDoNamespace<T extends object>(ns: T, gate: Fetcher, doState: DoCrashState): T {
  const wrapStub = <S extends object>(stub: S): S =>
    new Proxy(stub, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        if (prop === 'id' || prop === 'name') return Reflect.get(target, prop, target);
        const fn = (target as Record<string, unknown>)[prop];
        if (typeof fn !== 'function') return fn;
        return async (...args: unknown[]) =>
          withWriteGate(doState, async () => {
            if (doState.mode !== 'off') {
              if (doState.stopped) throw new CrashStopError(0, 'already-stopped');
              const before = await syncDoGate(gate, doState);
              if (before.stopped || doState.stopped) {
                doState.stopped = true;
                throw new CrashStopError(before.count, 'already-stopped');
              }
            }
            try {
              // Invoke directly on workerd's RPC stub property (Function.prototype.apply invokes an RPC method named "apply").
              const res = await (target as Record<string, (...a: unknown[]) => Promise<unknown>>)[prop](...args);
              if (doState.mode !== 'off') {
                const after = await syncDoGate(gate, doState);
                if (after.stopped || doState.stopped) {
                  doState.stopped = true;
                  throw new CrashStopError(after.count, 'cross-do-stopped');
                }
              }
              return res;
            } catch (error) {
              if (doState.mode !== 'off') {
                const after = await syncDoGate(gate, doState);
                if (after.stopped || doState.stopped) {
                  doState.stopped = true;
                  throw new CrashStopError(after.count, error instanceof Error ? error.message : 'cross-do-stopped');
                }
              }
              throw error;
            }
          });
      },
    });

  return new Proxy(ns, {
    get(target, prop, receiver) {
      if (prop === 'jurisdiction') {
        return (region: string) => {
          if (region !== 'eu') throw new Error(`Unexpected jurisdiction: ${region}`);
          return receiver;
        };
      }
      if (prop === 'get' || prop === 'getByName') {
        return (...args: unknown[]) =>
          wrapStub((target as Record<string, (...a: unknown[]) => object>)[prop](...args));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function wrapDoEnv(env: CrashEnv, doState: DoCrashState): CrashEnv {
  return {
    ...env,
    MAILBOX: wrapCrossDoNamespace(env.MAILBOX, env.CRASH_GATE, doState),
    SWEEPER: wrapCrossDoNamespace(env.SWEEPER, env.CRASH_GATE, doState),
    SEND_QUOTA: wrapCrossDoNamespace(env.SEND_QUOTA, env.CRASH_GATE, doState),
    DIRECTORY: wrapD1(env.DIRECTORY, env.CRASH_GATE, doState),
    MAIL_STATE: wrapR2(env.MAIL_STATE, env.CRASH_GATE, doState),
    DELIVER: makeGateQueue<string>('deliver', env.CRASH_GATE, doState),
    SEND: makeGateQueue<SendDispatch | ResultNotice>('send', env.CRASH_GATE, doState),
    ALERTS: wrapAlertBinding(env.ALERTS, env.CRASH_GATE, doState),
  };
}

export class CrashSweeper extends Sweeper {
  private readonly crashState: DoCrashState;
  private readonly rawSql: SqlStorage;
  private readonly rawStorage: DurableObjectStorage;
  private readonly gate: Fetcher;
  private readonly rawEnv: CrashEnv;

  constructor(ctx: DurableObjectState, env: CrashEnv) {
    const { wrappedCtx, state, rawSql, rawStorage } = instrumentDoStorage(ctx, env.CRASH_GATE, 'sweeper');
    super(wrappedCtx, wrapDoEnv(env, state));
    this.crashState = state;
    this.rawSql = rawSql;
    this.rawStorage = rawStorage;
    this.gate = env.CRASH_GATE;
    this.rawEnv = env;
    state.inConstructor = false;
  }

  override async register(kind: Parameters<Sweeper['register']>[0], digest: string, holder: string) {
    return runDoOp(this.gate, this.crashState, () => super.register(kind, digest, holder));
  }
  override async hold(key: string, holder: string) {
    return runDoOp(this.gate, this.crashState, () => super.hold(key, holder));
  }
  override async holdProvisional(target: Parameters<Sweeper['holdProvisional']>[0], holder: string) {
    return runDoOp(this.gate, this.crashState, () => super.holdProvisional(target, holder));
  }
  override async confirm(entries: Parameters<Sweeper['confirm']>[0]) {
    return runDoOp(this.gate, this.crashState, () => super.confirm(entries));
  }
  override async release(key: string, holder: string, caseRetention?: boolean) {
    return runDoOp(this.gate, this.crashState, () => super.release(key, holder, caseRetention));
  }
  override async releaseTombstoned(key: string, holder: string) {
    return runDoOp(this.gate, this.crashState, () => super.releaseTombstoned(key, holder));
  }
  override async registerSend(mailbox: string, sendId: string, digest: string, holders: Parameters<Sweeper['registerSend']>[3]) {
    return runDoOp(this.gate, this.crashState, () => super.registerSend(mailbox, sendId, digest, holders));
  }
  override async releaseSend(mailbox: string, sendId: string, mode: Parameters<Sweeper['releaseSend']>[2]) {
    return runDoOp(this.gate, this.crashState, () => super.releaseSend(mailbox, sendId, mode));
  }
  override async rearm() {
    return runDoOp(this.gate, this.crashState, () => super.rearm());
  }
  // Manual alarms only so wall-clock timers never race simulated-clock steps.
  override async alarm() { return; }
  async runSweeperAlarm(nowOverride?: number) {
    return runDoOp(this.gate, this.crashState, () => super.alarm(), nowOverride);
  }
  async hasPendingSweepWork() {
    new SweepLedger(this.rawStorage);
    const hasZero = this.rawSql.exec('SELECT 1 FROM generations WHERE holder_count = 0 LIMIT 1').toArray().length > 0;
    const hasReviewCol = this.rawSql.exec("SELECT 1 FROM pragma_table_info('generation_holders') WHERE name = 'review_at'").toArray().length > 0;
    const hasReview = hasReviewCol
      ? this.rawSql.exec('SELECT 1 FROM generation_holders WHERE review_at IS NOT NULL LIMIT 1').toArray().length > 0
      : false;
    const hasProv = this.rawSql.exec("SELECT 1 FROM generation_holders WHERE state = 'provisional' LIMIT 1").toArray().length > 0;
    return hasZero || hasReview || hasProv;
  }
  async runFullSweepLoop(startNow: number) {
    let now = startNow;
    const day = 24 * 60 * 60 * 1_000;
    if (!(await this.hasPendingSweepWork())) return { now };
    now += 8 * day;
    await runDoOp(this.gate, this.crashState, () => super.alarm(), now);
    if (!(await this.hasPendingSweepWork())) return { now };
    now += 36 * day;
    await runDoOp(this.gate, this.crashState, () => super.alarm(), now);
    if (!(await this.hasPendingSweepWork())) return { now };
    for (let i = 0; i < 6; i++) {
      now += 2 * day;
      await runDoOp(this.gate, this.crashState, () => super.alarm(), now);
      if (!(await this.hasPendingSweepWork())) return { now };
    }
    return { now };
  }
  async hardRestart() {
    await this.rawStorage.sync();
    this.ctx.abort('fixture-restart');
  }
  async inspectState() {
    new SweepLedger(this.rawStorage);
    const generations = this.rawSql.exec<{
      key: string; prefix: string | null; holder_count: number; last_ref_at: number; retry_at: number | null; deleted_at: number | null;
    }>('SELECT key, prefix, holder_count, last_ref_at, retry_at, deleted_at FROM generations ORDER BY key').toArray();
    const hasReviewCol = this.rawSql.exec("SELECT 1 FROM pragma_table_info('generation_holders') WHERE name = 'review_at'").toArray().length > 0;
    const holders = hasReviewCol
      ? this.rawSql.exec<{
          key: string; holder: string; state: string; expires_at: number | null; review_at: number | null;
        }>('SELECT key, holder, state, expires_at, review_at FROM generation_holders ORDER BY key, holder').toArray()
      : this.rawSql.exec<{
          key: string; holder: string; state: string; expires_at: number | null;
        }>('SELECT key, holder, state, expires_at FROM generation_holders ORDER BY key, holder').toArray()
          .map((r) => ({ ...r, review_at: null }));
    const sendRegs = this.rawSql.exec<{
      mailbox: string; send_id: string; key: string | null; released: string | null;
    }>('SELECT mailbox, send_id, key, released FROM send_registrations ORDER BY mailbox, send_id').toArray();
    const alarm = await this.rawStorage.getAlarm();
    return JSON.stringify({ generations, holders, sendRegs, alarm });
  }
  async wipeAll() {
    await this.rawStorage.deleteAlarm();
    await this.rawStorage.deleteAll();
  }
  async forceReviewsDue() {
    new SweepLedger(this.rawStorage);
    const hasReviewCol = this.rawSql.exec("SELECT 1 FROM pragma_table_info('generation_holders') WHERE name = 'review_at'").toArray().length > 0;
    if (hasReviewCol) {
      this.rawSql.exec('UPDATE generation_holders SET review_at = 0 WHERE review_at IS NOT NULL');
    }
  }
  async runSweepLedgerAt(ws: string, now: number) {
    return runDoOp(this.gate, this.crashState, async () => {
      const ledger = new SweepLedger(this.ctx.storage);
      await ledger.sweep(now, mailObjects(this.rawEnv, ws).deleteGeneration, () => now);
    });
  }
}

export class CrashSendQuota extends SendQuota {
  private readonly crashState: DoCrashState;
  private readonly rawSql: SqlStorage;
  private readonly rawStorage: DurableObjectStorage;
  private readonly gate: Fetcher;

  constructor(ctx: DurableObjectState, env: CrashEnv) {
    const { wrappedCtx, state, rawSql, rawStorage } = instrumentDoStorage(ctx, env.CRASH_GATE, 'quota');
    super(wrappedCtx, { ...env, ALERTS: wrapAlertBinding(env.ALERTS, env.CRASH_GATE, state) });
    this.crashState = state;
    this.rawSql = rawSql;
    this.rawStorage = rawStorage;
    this.gate = env.CRASH_GATE;
    state.inConstructor = false;
  }

  protected override now() { return simNow ?? realDateNow(); }
  override async alarm() { return; }
  async runQuotaAlarm() {
    return runDoOp(this.gate, this.crashState, () => super.alarm());
  }
  override async reserve(...args: Parameters<SendQuota['reserve']>) {
    return runDoOp(this.gate, this.crashState, () => super.reserve(...args));
  }
  override async confirm(...args: Parameters<SendQuota['confirm']>) {
    return runDoOp(this.gate, this.crashState, () => super.confirm(...args));
  }
  override async release(...args: Parameters<SendQuota['release']>) {
    return runDoOp(this.gate, this.crashState, () => super.release(...args));
  }
  async resetWorkspace(ws: string) {
    this.rawSql.exec('DELETE FROM quota_charges WHERE ws = ?', ws);
    this.rawSql.exec('DELETE FROM quota_newest WHERE ws = ?', ws);
    this.rawSql.exec('DELETE FROM quota_released WHERE ws = ?', ws);
    this.rawSql.exec('DELETE FROM quota_gate_alerts');
    await this.rawStorage.deleteAlarm();
  }
  async inspectWorkspace(ws: string) {
    const charges = this.rawSql.exec<{
      mb: string; send_id: string; epoch: number; attempt: number; recipient: number; expires_at: number | null;
    }>('SELECT mb, send_id, epoch, attempt, recipient, expires_at FROM quota_charges WHERE ws = ? ORDER BY mb, send_id, epoch, attempt, recipient', ws).toArray();
    const released = this.rawSql.exec<{
      mb: string; send_id: string; epoch: number; attempt: number;
    }>('SELECT mb, send_id, epoch, attempt FROM quota_released WHERE ws = ? ORDER BY mb, send_id, epoch, attempt', ws).toArray();
    return JSON.stringify({ charges, released });
  }
}

export class CrashMailbox extends Mailbox {
  private readonly crashState: DoCrashState;
  private readonly rawSql: SqlStorage;
  private readonly rawStorage: DurableObjectStorage;
  private readonly gate: Fetcher;
  private readonly rawEnv: CrashEnv;
  protected override restoreSliceMs = 0;

  constructor(ctx: DurableObjectState, env: CrashEnv) {
    const { wrappedCtx, state, rawSql, rawStorage } = instrumentDoStorage(ctx, env.CRASH_GATE, 'mailbox');
    super(wrappedCtx, wrapDoEnv(env, state));
    this.crashState = state;
    this.rawSql = rawSql;
    this.rawStorage = rawStorage;
    this.gate = env.CRASH_GATE;
    this.rawEnv = env;
    void ctx.blockConcurrencyWhile(async () => {
      state.inConstructor = false;
    });
  }

  protected override mailApiNow() { return simNow ?? realDateNow(); }

  override async alarm() { return; }
  async runMailboxAlarm(nowOverride?: number) {
    return runDoOp(this.gate, this.crashState, () => super.alarm(), nowOverride);
  }
  override async deliver(id: string) {
    return runDoOp(this.gate, this.crashState, () => super.deliver(id));
  }
  override async restoreFromBackup(workspaceId: string, mailboxId: string, bootstrap = false) {
    return runDoOp(this.gate, this.crashState, () => super.restoreFromBackup(workspaceId, mailboxId, bootstrap));
  }
  override async mailApi(...args: Parameters<Mailbox['mailApi']>) {
    return runDoOp(this.gate, this.crashState, () => super.mailApi(...args));
  }
  override async claimSend(...args: Parameters<Mailbox['claimSend']>) {
    return runDoOp(this.gate, this.crashState, () => super.claimSend(...args));
  }
  override async markSend(...args: Parameters<Mailbox['markSend']>) {
    return runDoOp(this.gate, this.crashState, () => super.markSend(...args));
  }
  override async authorizeDispatch(...args: Parameters<Mailbox['authorizeDispatch']>) {
    return runDoOp(this.gate, this.crashState, () => super.authorizeDispatch(...args));
  }
  override async recordResult(...args: Parameters<Mailbox['recordResult']>) {
    return runDoOp(this.gate, this.crashState, () => super.recordResult(...args));
  }
  override async delaySend(...args: Parameters<Mailbox['delaySend']>) {
    return runDoOp(this.gate, this.crashState, () => super.delaySend(...args));
  }
  override async abandonClaim(...args: Parameters<Mailbox['abandonClaim']>) {
    return runDoOp(this.gate, this.crashState, () => super.abandonClaim(...args));
  }
  override async recordStoredResults(...args: Parameters<Mailbox['recordStoredResults']>) {
    return runDoOp(this.gate, this.crashState, () => super.recordStoredResults(...args));
  }
  override async recordSendEvent(...args: Parameters<Mailbox['recordSendEvent']>) {
    return runDoOp(this.gate, this.crashState, () => super.recordSendEvent(...args));
  }
  override async operatorRevokeLink(...args: Parameters<Mailbox['operatorRevokeLink']>) {
    return runDoOp(this.gate, this.crashState, () => super.operatorRevokeLink(...args));
  }
  override async linkObjectDisposition(...args: Parameters<Mailbox['linkObjectDisposition']>) {
    return runDoOp(this.gate, this.crashState, () => super.linkObjectDisposition(...args));
  }
  override async chargeFileLink(...args: Parameters<Mailbox['chargeFileLink']>) {
    return runDoOp(this.gate, this.crashState, () => super.chargeFileLink(...args));
  }

  async emptyTrashOp(ws: string, mb: string) {
    return runDoOp(this.gate, this.crashState, () =>
      this.mutate(ws, mb, SETTINGS_FLUSH_MS, async (index) => index.emptyTrash()));
  }

  // Deletes at once. emptyTrash waits until a restored message is indexed.
  async purgeTrashOp(ws: string, mb: string) {
    return runDoOp(this.gate, this.crashState, () =>
      this.mutate(ws, mb, SETTINGS_FLUSH_MS, async (index) => index.changeMany(
        this.rawSql.exec<{ id: string }>("SELECT message_id AS id FROM message_labels WHERE label_id = 'trash'").toArray()
          .map(({ id }) => ({ type: 'purge', id })))));
  }

  async setTrashLabel(ws: string, mb: string, msgId: string) {
    return runDoOp(this.gate, this.crashState, async () => {
      await super.setLabel(ws, mb, 'trash', 'Trash');
      await super.setFlags(ws, mb, msgId, 0, ['trash']);
    });
  }

  async listMessageIds() {
    return this.rawSql.exec<{ id: string; subject: string }>('SELECT id, subject FROM messages ORDER BY id').toArray();
  }

  async forgetAllBackgrounds() {
    this.rawSql.exec(
      "UPDATE mailbox_api_display SET data = json_set(json_remove(data, '$.backgroundsRead'), '$.remoteImages', json('false'))",
    );
  }

  async inspectDisplayBackgrounds() {
    return this.rawSql.exec<{ snippet: string; remoteImages: number | null; backgroundsRead: number | null }>(
      `SELECT m.snippet,
        json_extract(d.data, '$.remoteImages') AS remoteImages,
        json_extract(d.data, '$.backgroundsRead') AS backgroundsRead
      FROM messages m JOIN mailbox_api_display d ON d.id = m.id ORDER BY m.internal_date ASC, m.id ASC`,
    ).toArray();
  }

  // Older releases keyed a message without a body by all of its bytes.
  async keyByAllBytes() {
    for (const { id, key, rawKey } of this.rawSql.exec<{ id: string; key: string; rawKey: string }>(
      'SELECT id, dedupe_key AS key, raw_key AS rawKey FROM messages').toArray()) {
      const older = `raw/${parseObjectKey(rawKey)!.digest}`;
      this.rawSql.exec('UPDATE fingerprints SET key = ? WHERE key = ?', older, key);
      this.rawSql.exec('UPDATE messages SET dedupe_key = ? WHERE id = ?', older, id);
    }
  }

  async forceSnapshotDue() {
    this.rawSql.exec("UPDATE lifecycle SET value = json_set(value, '$.nextSnapshotAt', 0) WHERE id = 1");
    new TimerTable(this.rawSql).lower(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, simNow ?? realDateNow());
  }

  async wipeForRestore() {
    await this.rawStorage.deleteAlarm();
    await this.rawStorage.deleteAll();
  }

  async isSettled() {
    const life = storedLifecycle<Lifecycle>(this.rawStorage);
    const ready = life === null || life.state === 'ready';
    const hasTable = (name: string) =>
      this.rawSql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;
    let flushed = true;
    if (hasTable('state')) {
      const row = this.rawSql.exec<{ modseq: number; flushed: number }>('SELECT modseq, flushed FROM state WHERE id = 1').toArray()[0];
      flushed = !row || row.modseq === row.flushed;
    }
    const count = (table: string, where = '') =>
      hasTable(table) ? (this.rawSql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}${where}`).toArray()[0]?.n ?? 0) : 0;
    const pendingReleases = count('mailbox_pending_releases');
    const pendingConfirmations = count('mailbox_pending_confirmations');
    const unindexed = count('messages', ' WHERE indexed = 0');
    const activeSends = count('mailbox_sends', " WHERE state NOT IN ('sent', 'partial', 'failed', 'cancelled') OR finish_pending = 1");
    const hasCleanup = (await this.rawStorage.get('backupCleanup')) !== undefined;
    const hasUpload = life !== null && life.state === 'ready' && life.upload !== null && life.upload !== undefined;
    return {
      lifecycleState: life?.state ?? null,
      ready,
      flushed,
      pendingReleases,
      pendingConfirmations,
      unindexed,
      activeSends,
      hasCleanup,
      hasUpload,
    };
  }

  async flushLoop(startNow: number, maxRuns = 25) {
    let now = startNow;
    for (let i = 0; i < maxRuns; i++) {
      await runDoOp(this.gate, this.crashState, () => super.alarm(), now);
      const s = await this.isSettled();
      if (s.ready && s.flushed && s.pendingReleases === 0 && s.pendingConfirmations === 0 && s.unindexed === 0 && !s.hasCleanup && !s.hasUpload) {
        return { settled: true, now };
      }
      now += 60_000;
    }
    return { settled: false, now };
  }

  async hardRestart() {
    await this.rawStorage.sync();
    this.ctx.abort('fixture-restart');
  }

  async inspectState(ws: string) {
    const life = storedLifecycle<Lifecycle>(this.rawStorage);
    const q = <T extends Record<string, SqlStorageValue>>(stmt: string) => this.rawSql.exec<T>(stmt).toArray();
    const messages = q<{
      id: string; raw_key: string; flags: number; subject: string; auth: string; indexed: number; att_keys: string; labels: string;
    }>(`SELECT id, raw_key, flags, subject, auth, indexed, att_keys,
      (SELECT json_group_array(label_id) FROM (SELECT label_id FROM message_labels WHERE message_id = m.id ORDER BY label_id)) AS labels
      FROM messages m ORDER BY subject, id`);
    // Verify every message's raw bytes and attachment objects are genuinely readable!
    const objects = mailObjects(this.rawEnv, ws);
    const readable: Array<{ id: string; rawReadable: boolean; rawBytes: number; attReadable: boolean[] }> = [];
    for (const m of messages) {
      let rawReadable = false;
      let rawBytes = 0;
      try {
        const bytes = await objects.get(m.raw_key);
        rawReadable = bytes.byteLength > 0;
        rawBytes = bytes.byteLength;
      } catch { rawReadable = false; }
      const attKeys = JSON.parse(m.att_keys) as string[];
      const attReadable: boolean[] = [];
      for (const ak of attKeys) {
        try {
          const bytes = await objects.get(ak);
          attReadable.push(bytes.byteLength > 0);
        } catch { attReadable.push(false); }
      }
      readable.push({ id: m.id, rawReadable, rawBytes, attReadable });
    }
    const labels = q<{ id: string; name: string }>('SELECT id, name FROM labels ORDER BY id');
    const drafts = q<{ id: string; raw_key: string; holder: string }>('SELECT id, raw_key, holder FROM drafts ORDER BY id');
    const uploads = q<{ id: string; object_key: string; name: string; size: number }>('SELECT id, object_key, name, size FROM mailbox_api_uploads ORDER BY id');
    const sends = q<{ id: string; state: string; reason: string | null; finish_pending: number; message_id: string | null }>(
      'SELECT id, state, reason, finish_pending, message_id FROM mailbox_sends ORDER BY id');
    const sendRecipients = q<{ send_id: string; idx: number; kind: string; state: string; reason: string | null }>(
      'SELECT send_id, idx, kind, state, reason FROM mailbox_send_recipients ORDER BY send_id, idx');
    const links = q<{ link_id: string; send_id: string; revoked_at: number | null; deleted_at: number | null; expired_at: number | null }>(
      'SELECT link_id, send_id, revoked_at, deleted_at, expired_at FROM mailbox_send_links ORDER BY link_id');
    const hasTable = (name: string) =>
      this.rawSql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;
    const pendingReleases = hasTable('mailbox_pending_releases')
      ? q<{ seq: number; object_key: string; holder: string }>(
          'SELECT seq, object_key, holder FROM mailbox_pending_releases ORDER BY seq, object_key, holder')
      : [];
    const pendingConfirmations = hasTable('mailbox_pending_confirmations')
      ? q<{ seq: number; object_key: string; holder: string; lost_at: number | null }>(
          'SELECT seq, object_key, holder, lost_at FROM mailbox_pending_confirmations ORDER BY seq, object_key, holder')
      : [];
    const unusable = hasTable('mailbox_unusable_sources')
      ? q<{ kind: string; id: string }>('SELECT kind, id FROM mailbox_unusable_sources ORDER BY kind, id')
      : [];
    const stateRow = q<{ modseq: number; flushed: number }>('SELECT modseq, flushed FROM state WHERE id = 1')[0] ?? { modseq: 0, flushed: 0 };
    const timers = q<{ kind: string; ref: string; due_at: number }>('SELECT kind, ref, due_at FROM timers ORDER BY kind, ref');
    const linkRoutes = hasTable('mailbox_link_routes')
      ? q<{ send_id: string }>('SELECT send_id FROM mailbox_link_routes ORDER BY send_id')
      : [];
    const backupCleanup = await this.rawStorage.get('backupCleanup') ?? null;
    const alarm = await this.rawStorage.getAlarm();
    return JSON.stringify({
      doId: this.ctx.id.toString(),
      lifecycle: life,
      messages,
      readable,
      labels,
      drafts,
      uploads,
      sends,
      sendRecipients,
      links,
      pendingReleases,
      pendingConfirmations,
      unusable,
      stateRow,
      timers,
      linkRoutes,
      backupCleanup,
      alarm,
    });
  }

  async seedUnindexedMessage(ws: string, id: string, rawKey: string, subject: string) {
    const objs = {
      ...kofra(this.rawEnv, ws),
      register: (kind: 'raw' | 'att', digest: string, holder: string) => this.rawEnv.SWEEPER.getByName(ws).register(kind, digest, holder),
      holdProvisional: (...args: Parameters<Sweeper['holdProvisional']>) => this.rawEnv.SWEEPER.getByName(ws).holdProvisional(...args),
      hold: (key: string, holder: string) => this.rawEnv.SWEEPER.getByName(ws).hold(key, holder),
      release: (key: string, holder: string) => this.rawEnv.SWEEPER.getByName(ws).release(key, holder),
    };
    const index = new MailboxIndex(this.rawStorage, objs, this.ctx.id.toString(), true);
    index.setLifecycle(storedLifecycle<Lifecycle>(this.rawStorage)!);
    await index.ingest(id, rawKey, simNow ?? realDateNow(), null);
  }
}

function makeWorkerEnv(env: CrashEnv): CrashEnv {
  return {
    ...env,
    MAILBOX: withEuJurisdiction(env.MAILBOX),
    SWEEPER: withEuJurisdiction(env.SWEEPER),
    DIRECTORY: wrapD1(env.DIRECTORY, env.CRASH_GATE),
    MAIL_STATE: wrapR2(env.MAIL_STATE, env.CRASH_GATE),
    DELIVER: makeGateQueue<string>('deliver', env.CRASH_GATE),
    SEND: makeGateQueue<SendDispatch | ResultNotice>('send', env.CRASH_GATE),
    ALERTS: wrapAlertBinding(env.ALERTS, env.CRASH_GATE),
  };
}

export default {
  async fetch(request: Request, env: CrashEnv): Promise<Response> {
    const url = new URL(request.url);
    s3StopTriggered = false;
    const gateReply = await gateCall(env.CRASH_GATE, '/check');
    if (gateReply.now > 0) simNow = gateReply.now;

    const wEnv = makeWorkerEnv(env);
    try {
      switch (url.pathname) {
        case '/clock': {
          simNow = Number(url.searchParams.get('now'));
          return new Response(null, { status: 204 });
        }
        case '/email': {
          let rejected = false;
          await handleEmail(
            {
              from: request.headers.get('x-from') ?? 'sender@example.net',
              to: request.headers.get('x-to')!,
              raw: request.body!,
              rawSize: Number(request.headers.get('content-length')),
              setReject() { rejected = true; },
            },
            wEnv,
          );
          return Response.json({ rejected }, { status: rejected ? 422 : 202 });
        }
        case '/deliver': {
          const id = url.searchParams.get('id')!;
          const owner = url.searchParams.get('owner') ?? `q-${crypto.randomUUID()}`;
          let disposition: 'ack' | 'retry' | null = null;
          await handleQueue(
            {
              queue: wEnv.DELIVERY_QUEUE_NAME,
              messages: [{ id: owner, body: id, ack() { disposition = 'ack'; }, retry() { disposition = 'retry'; } }],
            } as unknown as MessageBatch<unknown>,
            wEnv,
          );
          return Response.json({ disposition });
        }
        case '/dlq': {
          const id = url.searchParams.get('id')!;
          let disposition: 'ack' | 'retry' | null = null;
          await handleQueue(
            {
              queue: wEnv.DEAD_LETTER_QUEUE_NAME,
              messages: [{ id: `dlq-${crypto.randomUUID()}`, body: id, ack() { disposition = 'ack'; }, retry() { disposition = 'retry'; } }],
            } as unknown as MessageBatch<unknown>,
            wEnv,
          );
          return Response.json({ disposition });
        }
        case '/scheduled': {
          await handleScheduled({} as ScheduledController, wEnv);
          return new Response(null, { status: 204 });
        }
        case '/reconcile-send-results': {
          const sendQueue = makeGateQueue<ResultNotice>('send', env.CRASH_GATE);
          await reconcileSendResults(wEnv.DIRECTORY, sendQueue, simNow ?? realDateNow());
          return new Response(null, { status: 204 });
        }
        case '/reconcile-handoffs': {
          const out = await reconcileHandoffs(
            {
              db: wEnv.DIRECTORY,
              sweeper: (ws) => wEnv.SWEEPER.getByName(ws),
              put: (ws, key, bytes) => mailObjects(wEnv, ws).put(key, bytes),
              enqueue: async (deliveryId) => { await wEnv.DELIVER.send(deliveryId); },
            },
            simNow ?? realDateNow(),
          );
          return Response.json(out);
        }
        case '/sweep-links': {
          await sweepLinkObjects(wEnv.DIRECTORY, wEnv, simNow ?? realDateNow(), (ws, mb, id) =>
            wEnv.MAILBOX.getByName(mailboxName(ws, mb)).linkObjectDisposition(ws, mb, id));
          return new Response(null, { status: 204 });
        }
        case '/sweep-drive-saves': {
          await sweepDriveSaves(wEnv.DIRECTORY, simNow ?? realDateNow());
          return new Response(null, { status: 204 });
        }
        case '/send-consume': {
          const body = (await request.json()) as { messages: Array<{ id: string; body: unknown }> };
          const dispositions: Record<string, 'ack' | 'retry'> = {};
          const sendQueue = makeGateQueue<ResultNotice>('send', env.CRASH_GATE);
          const sendEnv: SendWorkerEnv = {
            MAIL_SEND_ENABLED: wEnv.MAIL_SEND_ENABLED,
            MAIL_ENVIRONMENT: 'test',
            SEND_QUEUE_NAME: 'crash-send',
            SEND_DLQ_NAME: 'crash-send-dlq',
            SEND: sendQueue,
            DIRECTORY: wEnv.DIRECTORY,
            MAILBOX: wEnv.MAILBOX as unknown as SendWorkerEnv['MAILBOX'],
            ALERTS: wEnv.ALERTS!,
            SEND_QUOTA: wEnv.SEND_QUOTA as unknown as SendWorkerEnv['SEND_QUOTA'],
            EMAIL: {
              send: async (msg: unknown) =>
                withWriteGate(undefined, async () => {
                  await guardBeforeAsyncWrite(env.CRASH_GATE);
                  const reply = await env.EMAIL_SINK.fetch('https://email-sink.test/send', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(msg),
                  });
                  const json = (await reply.json()) as { ok: boolean; messageId?: string; error?: string; code?: string };
                  if (!json.ok) {
                    const err = Object.assign(new Error(json.error ?? 'provider error'), { code: json.code });
                    await reportAsyncWrite(env.CRASH_GATE, 'email', 'send-err', json.code ?? 'error');
                    throw err;
                  }
                  await reportAsyncWrite(env.CRASH_GATE, 'email', 'send', json.messageId ?? 'ok');
                  return { messageId: json.messageId ?? 'provider-msg' };
                }),
            },
          };
          const outcome = await consumeBatch(
            {
              queue: 'crash-send',
              messages: body.messages.map((m) => ({
                id: m.id,
                body: m.body,
                timestamp: new Date(simNow ?? realDateNow()),
                attempts: 1,
                ack() { dispositions[m.id] = 'ack'; },
                retry() { dispositions[m.id] = 'retry'; },
              })),
            } as unknown as MessageBatch<unknown>,
            sendEnv,
            () => simNow ?? realDateNow(),
          );
          return Response.json({ outcome, dispositions });
        }
        case '/link-store': {
          const body = (await request.json()) as {
            op: 'create' | 'rotate' | 'delete' | 'rewrap' | 'check';
            ws: string;
            locationId?: string;
            fields?: LinkLocationFields;
            read?: { accessKeyId: string; secretAccessKey: string };
            write?: { accessKeyId: string; secretAccessKey: string };
            inUse?: boolean;
            kekJson?: string;
            fixedProbe?: boolean;
          };
          const store = new LinkStorageStore(wEnv.DIRECTORY);
          const kek = (await linkKek(body.kekJson ?? wEnv.LINK_CRED_KEK))!;
          const now = simNow ?? realDateNow();
          if (body.op === 'create') {
            const creds = { read: S3Credentials.from(body.read!)!, write: S3Credentials.from(body.write!)! };
            const stmts = await store.createStatements(kek, body.ws, body.locationId!, body.fields!, creds, now);
            await wEnv.DIRECTORY.batch(stmts as unknown as D1PreparedStatement[]);
            return Response.json({ ok: true });
          }
          if (body.op === 'rotate') {
            const creds = { read: S3Credentials.from(body.read!)!, write: S3Credentials.from(body.write!)! };
            const out = await store.rotate(kek, body.ws, body.locationId!, creds, now);
            return Response.json({ out });
          }
          if (body.op === 'delete') {
            const out = await store.delete(body.ws, body.locationId!, { inUse: async () => !!body.inUse }, now);
            return Response.json({ out });
          }
          if (body.op === 'rewrap') {
            const out = await store.rewrapStale(kek, 100);
            return Response.json({ out });
          }
          if (body.op === 'check') {
            const creds = { read: S3Credentials.from(body.read!)!, write: S3Credentials.from(body.write!)! };
            const out = await checkLinkLocation(body.fields!, creds, ['refused.example.test'], { fixedProbe: body.fixedProbe });
            return Response.json({ out });
          }
          return new Response(null, { status: 400 });
        }
        case '/admin/revoke-link': {
          const body = (await request.json()) as { linkId: string } | { tokenHash: string };
          const out = await revokeFileLink(wEnv, body);
          return Response.json({ out });
        }
        case '/__control/sql': {
          const body = (await request.json()) as { query: string; binds?: unknown[]; op?: 'run' | 'all' | 'first' };
          const stmt = env.DIRECTORY.prepare(body.query).bind(...(body.binds ?? []));
          if (body.op === 'all') return Response.json(await stmt.all());
          if (body.op === 'first') return Response.json({ row: await stmt.first() });
          return Response.json(await stmt.run());
        }
        case '/__control/box': {
          const body = (await request.json()) as { ws: string; mb: string; method: string; args?: unknown[] };
          const ns = env.MAILBOX;
          const stub = ns.getByName(mailboxName(body.ws, body.mb)) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
          if (body.method === 'doId') {
            return Response.json({ value: ns.idFromName(mailboxName(body.ws, body.mb)).toString() });
          }
          const value = await stub[body.method](...(body.args ?? []));
          return Response.json({ value: value ?? null });
        }
        case '/__control/sweeper': {
          const body = (await request.json()) as { ws: string; method: string; args?: unknown[] };
          const ns = env.SWEEPER;
          const stub = ns.getByName(body.ws) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
          const value = await stub[body.method](...(body.args ?? []));
          return Response.json({ value: value ?? null });
        }
        case '/__control/quota': {
          const body = (await request.json()) as { method: string; args?: unknown[] };
          const stub = env.SEND_QUOTA.getByName('account') as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
          const value = await stub[body.method](...(body.args ?? []));
          return Response.json({ value: value ?? null });
        }
        case '/__control/r2': {
          const body = (await request.json()) as {
            op: 'list' | 'getJson' | 'deletePrefix' | 'putMany';
            prefix?: string;
            key?: string;
            entries?: Array<{ key: string; value: string }>;
          };
          const listAllKeys = async (prefix?: string) => {
            const keys: string[] = [];
            let cursor: string | undefined;
            for (;;) {
              const page = await env.MAIL_STATE.list({ prefix, cursor });
              for (const obj of page.objects) keys.push(obj.key);
              if (!page.truncated || !page.cursor) break;
              cursor = page.cursor;
            }
            return keys.sort();
          };
          if (body.op === 'list') {
            return Response.json({ keys: await listAllKeys(body.prefix) });
          }
          if (body.op === 'putMany') {
            for (const entry of body.entries ?? []) {
              await env.MAIL_STATE.put(entry.key, entry.value);
            }
            return Response.json({ written: (body.entries ?? []).length });
          }
          if (body.op === 'deletePrefix') {
            const keys = await listAllKeys(body.prefix);
            for (let i = 0; i < keys.length; i += 100) {
              await env.MAIL_STATE.delete(keys.slice(i, i + 100));
            }
            return Response.json({ deleted: keys.length });
          }
          const obj = await env.MAIL_STATE.get(body.key!);
          return Response.json({ value: obj ? await obj.json() : null });
        }
        default: {
          if (url.pathname.startsWith('/api/v1/')) {
            const rawPrincipal = request.headers.get('x-fixture-principal');
            const principal = rawPrincipal ? (JSON.parse(rawPrincipal) as LocalPrincipal) : null;
            const allowRate = { limit: async () => ({ success: true }) };
            const apiEnv: MailApiEnvironment = {
              DIRECTORY: wEnv.DIRECTORY,
              MAILBOX: wEnv.MAILBOX as unknown as MailApiEnvironment['MAILBOX'],
              MAIL_LOCAL_API: 'on',
              MAIL_DEV_SESSION: {
                resolve: async () => principal,
              },
              MAIL_STAFF_WORKSPACE_ID: wEnv.MAIL_STAFF_WORKSPACE_ID,
              MAIL_STAFF_INBOX_ENABLED: wEnv.MAIL_STAFF_INBOX_ENABLED,
              MAIL_STAFF_MAILBOX_ID: wEnv.MAIL_STAFF_MAILBOX_ID,
              MAIL_DRAFT_UPLOADS_ENABLED: wEnv.MAIL_DRAFT_UPLOADS_ENABLED,
              MAIL_SEND_ENABLED: wEnv.MAIL_SEND_ENABLED,
              MAIL_FILE_LINKS_ENABLED: wEnv.MAIL_FILE_LINKS_ENABLED,
              MAIL_FILE_LINK_SWEEP_ENABLED: wEnv.MAIL_FILE_LINK_SWEEP_ENABLED,
              LINK_HOST: wEnv.LINK_HOST,
              LINK_LOCATIONS: wEnv.LINK_LOCATIONS,
              LINK_CRED_KEK: wEnv.LINK_CRED_KEK,
              LINK_WRITE_CREDENTIALS: wEnv.LINK_WRITE_CREDENTIALS,
              LINK_REFUSED_ZONES: wEnv.LINK_REFUSED_ZONES,
              MAIL_RATE_READS: allowRate,
              MAIL_RATE_WRITES: allowRate,
              MAIL_RATE_UPLOADS: allowRate,
              MAIL_RATE_SENDS: allowRate,
              MAIL_RATE_UNDO: allowRate,
              MAIL_RATE_UNDO_FLOOD: allowRate,
              MAIL_RATE_ADMIN_WRITES: allowRate,
              MAIL_RATE_LINK_PARTS: allowRate,
            };
            return await handleMailApi(request, apiEnv);
          }
          return new Response(null, { status: 404 });
        }
      }
    } catch (error) {
      if (isCrashStop(error) || s3StopTriggered) {
        return Response.json({ crashed: true, message: error instanceof Error ? error.message : String(error) }, { status: 599 });
      }
      throw error;
    }
  },
};
