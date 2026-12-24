import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response as MfResponse, type Request as MfRequest } from 'miniflare';
import { fakeS3 } from '../../../../packages/link-storage/test/fake-s3.ts';
import type { LinkLocationFields } from '../../../../packages/link-storage/src/location.ts';
import { directoryMigrationBatches } from './directory-db.ts';
import type { CrashMailbox, CrashSendQuota, CrashSweeper } from './crash-lab-worker.ts';

export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const LINK_READ = { accessKeyId: 'crash-link-read-01', secretAccessKey: 'crash-link-read-secret-01' };
export const LINK_WRITE = { accessKeyId: 'crash-link-write-01', secretAccessKey: 'crash-link-write-secret-01' };
export const LINK_READ_2 = { accessKeyId: 'crash-link-read-02', secretAccessKey: 'crash-link-read-secret-02' };
export const LINK_WRITE_2 = { accessKeyId: 'crash-link-write-02', secretAccessKey: 'crash-link-write-secret-02' };
export const LINK_KEK_V1 = JSON.stringify({ current: '1', keys: { 1: Buffer.alloc(32, 7).toString('base64') } });
export const LINK_KEK_V2 = JSON.stringify({
  current: '2',
  keys: { 1: Buffer.alloc(32, 7).toString('base64'), 2: Buffer.alloc(32, 9).toString('base64') },
});
export const DEPLOYMENT_LINK_LOC: LinkLocationFields = {
  endpoint: 'https://links.crash.test',
  region: 'auto',
  bucket: 'crash-links',
  prefix: 'files/',
  pathStyle: true,
};
export const WORKSPACE_LINK_LOC: LinkLocationFields = {
  endpoint: 'https://ws-links.crash.test',
  region: 'auto',
  bucket: 'ws-crash-links',
  prefix: 'ws/',
  pathStyle: true,
};

export type WriteRecord = {
  n: number;
  store: string;
  op: string;
  detail: string;
};

export type CrashCounterexampleKind =
  | 'state_diff'
  | 'missed_stop'
  | 'write_after_stop'
  | 'stop_mismatch'
  | 'unexpected_exception';

export type CrashCounterexample = {
  point: string;
  kind: CrashCounterexampleKind;
  write: WriteRecord | null;
  detail: string;
  expectedState?: NormalizedState | Record<string, unknown>;
  actualState?: NormalizedState | Record<string, unknown>;
};

export type CrashSweepReport = {
  operation: string;
  baselineWrites: WriteRecord[];
  baselineState: NormalizedState | Record<string, unknown>;
  singleCrashAttempted: number;
  singleCrashStopped: number;
  singleCrashPassed: number;
  doubleCrashAttempted: number;
  doubleCrashStopped: number;
  doubleCrashPassed: number;
  probeAttempted: number;
  probeStopped: number;
  missedStops: number;
  /** Monitored durable writes observed after a stop fired (excludes DO constructor startup writes). */
  writesAfterStop: number;
  /** Unmonitored DO constructor startup writes (e.g. Mailbox.adoptArmedAlarm setAlarm) observed after stop before gate reset. */
  startupWritesAfterStop: number;
  startupWritesAfterStopPoints: Array<{ point: string; write: WriteRecord }>;
  stopMismatches: number;
  unexpectedExceptions: number;
  counterexamples: CrashCounterexample[];
};

const DEFAULT_START_CLOCK = Date.parse('2028-01-01T12:00:00Z');

function isExpectedCrashStopError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes('CRASH_LAB_STOP:') ||
    msg.includes('CrashLabStop') ||
    msg.includes("Durable Object's code has been updated") ||
    msg.includes('Durable Object reset because its code was updated') ||
    msg.includes('Network connection lost') ||
    msg.includes('broken')
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeWriteDetail(detail: string, trialId: string): string {
  let out = detail;
  if (trialId) {
    out = out.replace(new RegExp(escapeRegExp(trialId), 'g'), '<TRIAL>');
    const stripped = trialId.replace(/[^a-z0-9]/gi, '').slice(0, 23).padEnd(23, 'a');
    if (stripped.length === 23) {
      out = out.replace(new RegExp(escapeRegExp(stripped), 'g'), '<LOC>');
    }
  }
  out = out
    .replace(/\b[0-9a-f]{64}\b/gi, '<HEX64>')
    .replace(/\b[0-9a-f]{32}\b/gi, '<HEX32>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, '<ULID>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<HEX>')
    .replace(/\b(ws|mb|mb-a|mb-b|u|ua|ub|d|s|send|draft|up|lu|loc|prov|provider|msg)-[a-z0-9_-]+\b/gi, '$1-<ID>')
    .replace(/\b\d{10,}\b/g, '<NUM>')
    .replace(/uploadId=[^&\s]+/g, 'uploadId=<UP>')
    .replace(/partNumber=\d+/g, 'partNumber=<N>')
    .replace(/versionId=[^&\s]+/g, 'versionId=<VER>');
  return out;
}

function writesMatch(expected: WriteRecord, expectedId: string, actual: WriteRecord, actualId: string): boolean {
  if (expected.store !== actual.store || expected.op !== actual.op) return false;
  return normalizeWriteDetail(expected.detail, expectedId) === normalizeWriteDetail(actual.detail, actualId);
}

function formatWrite(w: WriteRecord | null): string {
  return w ? `#${w.n} ${w.store}:${w.op}(${w.detail})` : 'none';
}

export type NormalizedState = {
  mailbox: {
    lifecycleState: string | null;
    messages: Array<{
      subject: string;
      flags: number;
      auth: string;
      indexed: number;
      labels: string[];
      rawReadable: boolean;
      attReadable: boolean[];
    }>;
    labels: string[];
    draftCount: number;
    uploadCount: number;
    sends: Array<{ state: string; reason: string | null; finishPending: number; hasMessage: boolean }>;
    sendRecipients: Array<{ kind: string; state: string; reason: string | null }>;
    links: Array<{ revoked: boolean; deleted: boolean; expired: boolean }>;
    pendingReleases: number;
    pendingConfirmations: number;
    unusableCount: number;
    flushed: boolean;
    linkRoutesCount: number;
  };
  sweeper: {
    liveHolders: Array<{ holderKind: string; state: string }>;
    uncollectedGenerations: number;
  };
  storage: {
    kofraObjectCount: number;
    r2OrphanBackupCount: number;
    r2ManifestPresent: boolean;
    linkS3ObjectCount: number;
    linkS3OpenUploads: number;
  };
  d1: {
    pendingDeliveries: number;
    failedDeliveries: number;
    sendResultsCount: number;
    openHandoffs: number;
    pendingHandoffReleases: number;
    linkLocations: Array<{ locationId: string; state: string; current: number }>;
    linkObjects: Array<{ name: string; state: string; abandoned: number }>;
    linkLiveBytes: number;
    fileLinksCount: number;
  };
  quota: {
    activeCharges: number;
  };
  email: {
    sentCount: number;
    recipients: string[][];
  };
};

const sha256Hex = (bytes: Uint8Array | ArrayBuffer) =>
  createHash('sha256').update(new Uint8Array(bytes)).digest('hex');

const entryPath = fileURLToPath(new NodeURL('./crash-lab-worker.ts', import.meta.url));
let cachedBundle: string | null = null;

async function compileWorker(): Promise<string> {
  if (cachedBundle) return cachedBundle;
  const res = await build({
    entryPoints: [entryPath],
    bundle: true,
    loader: { '.wasm': 'empty' },
    external: ['cloudflare:workers'],
    format: 'esm',
    platform: 'browser',
    write: false,
  });
  cachedBundle = res.outputFiles[0].text;
  return cachedBundle;
}

export class CrashLab {
  private readonly extraBindings: Record<string, string>;
  private mf!: Miniflare;
  constructor(extraBindings: Record<string, string> = {}) {
    this.extraBindings = extraBindings;
  }
  db!: {
    prepare(query: string): {
      bind(...values: unknown[]): {
        run(): Promise<unknown>;
        all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
        first<T = Record<string, unknown>>(): Promise<T | null>;
      };
      run(): Promise<unknown>;
      all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
      first<T = Record<string, unknown>>(): Promise<T | null>;
    };
  };

  now = DEFAULT_START_CLOCK;
  mode: 'off' | 'trace' | 'stop' = 'off';
  stopAfter: number | null = null;
  gateEpoch = 0;
  writeCount = 0;
  stopped = false;
  writesAfterStop = 0;
  startupWritesAfterStop = 0;
  writes: WriteRecord[] = [];
  postStopWrites: WriteRecord[] = [];
  startupPostStopWrites: WriteRecord[] = [];

  kofraObjects = new Map<string, Uint8Array>();
  deployLinkS3 = fakeS3({
    host: 'links.crash.test',
    bucket: DEPLOYMENT_LINK_LOC.bucket,
    keys: {
      [LINK_READ.accessKeyId]: { secret: LINK_READ.secretAccessKey, ops: new Set(['GetObject']) },
      [LINK_WRITE.accessKeyId]: {
        secret: LINK_WRITE.secretAccessKey,
        ops: new Set([
          'HeadBucket',
          'GetObject',
          'PutObject',
          'CreateMultipart',
          'UploadPart',
          'ListParts',
          'CompleteMultipart',
          'AbortMultipart',
          'ListMultipartUploads',
          'DeleteObject',
          'DeleteObjectVersion',
        ]),
      },
    },
  });
  workspaceLinkS3 = fakeS3({
    host: 'ws-links.crash.test',
    bucket: WORKSPACE_LINK_LOC.bucket,
    keys: {
      [LINK_READ.accessKeyId]: { secret: LINK_READ.secretAccessKey, ops: new Set(['GetObject']) },
      [LINK_WRITE.accessKeyId]: {
        secret: LINK_WRITE.secretAccessKey,
        ops: new Set([
          'HeadBucket',
          'GetObject',
          'PutObject',
          'CreateMultipart',
          'UploadPart',
          'ListParts',
          'CompleteMultipart',
          'AbortMultipart',
          'ListMultipartUploads',
          'DeleteObject',
          'DeleteObjectVersion',
        ]),
      },
      [LINK_READ_2.accessKeyId]: { secret: LINK_READ_2.secretAccessKey, ops: new Set(['GetObject']) },
      [LINK_WRITE_2.accessKeyId]: {
        secret: LINK_WRITE_2.secretAccessKey,
        ops: new Set([
          'HeadBucket',
          'GetObject',
          'PutObject',
          'CreateMultipart',
          'UploadPart',
          'ListParts',
          'CompleteMultipart',
          'AbortMultipart',
          'ListMultipartUploads',
          'DeleteObject',
          'DeleteObjectVersion',
        ]),
      },
    },
  });

  deliverQueue: string[] = [];
  sendQueue: unknown[] = [];
  alerts: Array<Record<string, unknown>> = [];
  emailCalls: Array<{ to: string[]; subject: string; messageId: string }> = [];
  emailScript: Array<{ ok: boolean; messageId?: string; error?: string; code?: string }> = [];

  private recordWrite(store: string, op: string, detail: string): boolean {
    if (this.mode === 'off') return false;
    if (this.stopped) {
      this.writesAfterStop++;
      this.postStopWrites.push({ n: this.writeCount + this.writesAfterStop, store, op, detail });
      return true;
    }
    this.writeCount++;
    const rec: WriteRecord = { n: this.writeCount, store, op, detail };
    this.writes.push(rec);
    if (this.mode === 'stop' && this.stopAfter !== null && this.writeCount >= this.stopAfter) {
      this.stopped = true;
      return true;
    }
    return false;
  }

  private gateReply(crash: boolean) {
    return {
      mode: this.mode,
      epoch: this.gateEpoch,
      count: this.writeCount,
      stopAfter: this.stopAfter,
      stopped: this.stopped,
      crash,
      now: this.now,
    };
  }

  async open(): Promise<void> {
    const contents = await compileWorker();
    this.mf = new Miniflare({
      name: 'crash-lab',
      compatibilityDate: '2025-06-01',
      modules: [{ type: 'ESModule', path: 'crash-lab.mjs', contents }],
      bindings: {
        MAIL_BACKEND_ENABLED: 'on',
        MAIL_LOCAL_API: 'on',
        MAIL_RECOVERY_ENABLED: 'on',
        MAIL_SWEEP_ENABLED: 'on',
        MAIL_DRAFT_UPLOADS_ENABLED: 'on',
        MAIL_SEND_ENABLED: 'on',
        MAIL_FILE_LINKS_ENABLED: 'on',
        MAIL_FILE_LINK_SWEEP_ENABLED: 'on',
        MAIL_STAFF_WORKSPACE_ID: 'staff-ws',
        MAIL_ENVIRONMENT: 'test',
        MAIL_SEND_DAILY_QUOTA: '500',
        MAIL_SEND_MONTHLY_CEILING: '5000',
        MAIL_SEND_DAILY_RESET_UTC: '00:00',
        DELIVERY_QUEUE_NAME: 'crash-delivery',
        DEAD_LETTER_QUEUE_NAME: 'crash-dlq',
        KOFRA_S3_ENDPOINT: 'https://kofra.crash.test',
        KOFRA_S3_ACCESS_KEY_ID: 'crash-access',
        KOFRA_S3_SECRET_ACCESS_KEY: 'crash-secret',
        CSRF_KEY: 'crash-csrf-key',
        LINK_HOST: 'files.crash.test',
        LINK_LOCATIONS: JSON.stringify({ current: 'main', locations: { main: DEPLOYMENT_LINK_LOC } }),
        LINK_CRED_KEK: LINK_KEK_V1,
        LINK_READ_CREDENTIALS: JSON.stringify({ main: LINK_READ }),
        LINK_WRITE_CREDENTIALS: JSON.stringify({ main: LINK_WRITE }),
        LINK_REFUSED_ZONES: JSON.stringify(['refused.example.test']),
        ...this.extraBindings,
      },
      d1Databases: ['DIRECTORY'],
      r2Buckets: ['MAIL_STATE'],
      queueProducers: { DELIVER: 'crash-delivery', SEND: 'crash-send' },
      durableObjects: {
        MAILBOX: { className: 'CrashMailbox', useSQLite: true },
        SWEEPER: { className: 'CrashSweeper', useSQLite: true },
        SEND_QUOTA: { className: 'CrashSendQuota', useSQLite: true },
      },
      serviceBindings: {
        CRASH_GATE: async (req: MfRequest) => {
          const path = new URL(req.url).pathname;
          const body = (await req.json()) as {
            store?: string;
            op?: string;
            detail?: string;
            pending?: Array<{ store: string; op: string; detail: string }>;
            queue?: 'deliver' | 'send';
            items?: unknown[];
            setNow?: number;
          };
          if (typeof body.setNow === 'number' && body.setNow > 0) {
            this.now = body.setNow;
          }
          if (path === '/enqueue') {
            if (body.queue === 'deliver' && body.items) {
              for (const item of body.items) this.deliverQueue.push(String(item));
            } else if (body.queue === 'send' && body.items) {
              for (const item of body.items) this.sendQueue.push(item);
            }
            return new MfResponse(JSON.stringify(this.gateReply(false)), { headers: { 'content-type': 'application/json' } });
          }
          if (body.pending?.length) {
            for (const p of body.pending) {
              this.recordWrite(p.store, p.op, p.detail);
            }
          }
          if (path === '/sync-crash') {
            this.stopped = true;
            return new MfResponse(JSON.stringify(this.gateReply(true)), { headers: { 'content-type': 'application/json' } });
          }
          if (path === '/startup-write') {
            if (this.mode === 'stop' && this.stopped) {
              this.startupWritesAfterStop++;
              this.startupPostStopWrites.push({
                n: this.startupWritesAfterStop,
                store: body.store ?? 'unknown',
                op: body.op ?? 'startup',
                detail: body.detail ?? '',
              });
            }
            return new MfResponse(JSON.stringify(this.gateReply(false)), { headers: { 'content-type': 'application/json' } });
          }
          if (path === '/check') {
            return new MfResponse(JSON.stringify(this.gateReply(this.stopped)), { headers: { 'content-type': 'application/json' } });
          }
          if (path === '/after') {
            const crash = this.recordWrite(body.store ?? 'unknown', body.op ?? 'write', body.detail ?? '');
            return new MfResponse(JSON.stringify(this.gateReply(crash)), { headers: { 'content-type': 'application/json' } });
          }
          return new MfResponse(JSON.stringify(this.gateReply(false)), { headers: { 'content-type': 'application/json' } });
        },
        ALERTS: async (req: MfRequest) => {
          const payload = (await req.json()) as Record<string, unknown>;
          this.alerts.push(payload);
          return new MfResponse(null, { status: 204 });
        },
        EMAIL_SINK: async (req: MfRequest) => {
          const msg = (await req.json()) as { to: string | string[]; subject?: string };
          const next = this.emailScript.shift();
          if (next && !next.ok) {
            return new MfResponse(JSON.stringify(next), { headers: { 'content-type': 'application/json' } });
          }
          const messageId = next?.messageId ?? `provider-${this.emailCalls.length + 1}`;
          const toList = Array.isArray(msg.to) ? msg.to : [msg.to];
          this.emailCalls.push({ to: toList, subject: msg.subject ?? '', messageId });
          return new MfResponse(JSON.stringify({ ok: true, messageId }), { headers: { 'content-type': 'application/json' } });
        },
      },
      outboundService: async (req: MfRequest) => {
        const url = new URL(req.url);
        const isWriteMethod = req.method === 'PUT' || req.method === 'POST' || req.method === 'DELETE';
        if (isWriteMethod && this.stopped) {
          return new MfResponse('CRASH_LAB_STOP:s3-blocked', { status: 599 });
        }

        const handleS3WriteAfter = (store: string, op: string, detail: string) => {
          if (!isWriteMethod) return null;
          const crash = this.recordWrite(store, op, detail);
          if (crash) return new MfResponse(`CRASH_LAB_STOP:${this.writeCount}:${store}:${op}`, { status: 599 });
          return null;
        };

        if (url.hostname === 'links.crash.test') {
          const res = await this.deployLinkS3.fetch(req as unknown as Request);
          const blocked = handleS3WriteAfter('s3', `link-deploy:${req.method}`, `${url.pathname}${url.search}`);
          return blocked ?? (res as unknown as MfResponse);
        }
        if (url.hostname === 'ws-links.crash.test') {
          const res = await this.workspaceLinkS3.fetch(req as unknown as Request);
          const blocked = handleS3WriteAfter('s3', `link-ws:${req.method}`, `${url.pathname}${url.search}`);
          return blocked ?? (res as unknown as MfResponse);
        }
        if (url.hostname === 'kofra.crash.test') {
          if (req.method === 'PUT') {
            const bytes = new Uint8Array(await req.arrayBuffer());
            this.kofraObjects.set(url.pathname, bytes);
            const blocked = handleS3WriteAfter('s3', 'kofra.PUT', url.pathname);
            return blocked ?? new MfResponse(null, { status: 200 });
          }
          if (req.method === 'DELETE') {
            this.kofraObjects.delete(url.pathname);
            const blocked = handleS3WriteAfter('s3', 'kofra.DELETE', url.pathname);
            return blocked ?? new MfResponse(null, { status: 204 });
          }
          if (req.method === 'GET' || req.method === 'HEAD') {
            const bytes = this.kofraObjects.get(url.pathname);
            if (!bytes) {
              return new MfResponse('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>', { status: 404 });
            }
            return new MfResponse(req.method === 'HEAD' ? null : bytes, {
              status: 200,
              headers: { 'content-length': String(bytes.byteLength) },
            });
          }
        }
        return new MfResponse(null, { status: 404 });
      },
    });
    this.db = {
      prepare: (query: string) => {
        const make = (binds: unknown[]) => ({
          bind: (...more: unknown[]) => make([...binds, ...more]),
          run: () => this.controlSql(query, binds, 'run'),
          all: <T = Record<string, unknown>>() => this.controlSql(query, binds, 'all') as Promise<{ results: T[] }>,
          first: async <T = Record<string, unknown>>() =>
            ((await this.controlSql(query, binds, 'first')) as { row: T | null }).row,
        });
        return make([]);
      },
    };
    for (const batch of await directoryMigrationBatches()) {
      for (const stmt of batch) {
        await this.db.prepare(stmt).run();
      }
    }
  }

  private async controlSql(query: string, binds: unknown[], op: 'run' | 'all' | 'first'): Promise<unknown> {
    const res = await this.dispatch('/__control/sql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, binds, op }),
    });
    if (!res.ok) throw new Error(`controlSql failed (${res.status}): ${await res.text()}`);
    return res.json();
  }

  private async controlDo(path: string, body: Record<string, unknown>): Promise<unknown> {
    const res = await this.dispatch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 599) throw new Error(`CRASH_LAB_STOP: ${await res.text()}`);
    if (!res.ok) throw new Error(`${path} failed (${res.status}): ${await res.text()}`);
    const json = (await res.json()) as { value: unknown };
    return json.value;
  }

  async close(): Promise<void> {
    await this.mf?.dispose();
  }

  setMode(mode: 'off' | 'trace' | 'stop', stopAfter: number | null = null): void {
    this.gateEpoch++;
    this.mode = mode;
    this.stopAfter = stopAfter;
    this.writeCount = 0;
    this.stopped = false;
    this.writesAfterStop = 0;
    this.startupWritesAfterStop = 0;
    this.writes = [];
    this.postStopWrites = [];
    this.startupPostStopWrites = [];
  }

  async setClock(ts: number): Promise<void> {
    this.now = ts;
  }

  async advanceClock(deltaMs: number): Promise<void> {
    this.now += deltaMs;
  }

  boxName(ws: string, mb: string): string {
    return JSON.stringify([ws, mb]);
  }

  async boxDoId(ws: string, mb: string): Promise<string> {
    return (await this.controlDo('/__control/box', { ws, mb, method: 'doId', args: [] })) as string;
  }

  box(ws: string, mb: string): CrashMailbox {
    return new Proxy({} as CrashMailbox, {
      get: (_target, prop: string) => (...args: unknown[]) =>
        this.controlDo('/__control/box', { ws, mb, method: prop, args }),
    });
  }

  sweeper(ws: string): CrashSweeper {
    return new Proxy({} as CrashSweeper, {
      get: (_target, prop: string) => (...args: unknown[]) =>
        this.controlDo('/__control/sweeper', { ws, method: prop, args }),
    });
  }

  quota(): CrashSendQuota {
    return new Proxy({} as CrashSendQuota, {
      get: (_target, prop: string) => (...args: unknown[]) =>
        this.controlDo('/__control/quota', { method: prop, args }),
    });
  }

  async dispatch(path: string, init?: Parameters<Miniflare['dispatchFetch']>[1]): Promise<MfResponse> {
    return this.mf.dispatchFetch(`http://127.0.0.1${path}`, init);
  }

  async seedWorkspace(
    ws: string,
    domain: string,
    mailboxes: Array<{ id: string; userId: string; local: string; name?: string; role?: 'member' | 'admin' }>,
  ): Promise<void> {
    const domId = `dom-${ws}-${crypto.randomUUID().slice(0, 8)}`;
    await this.db.prepare(`INSERT OR IGNORE INTO domains (id, workspace_id, name, kind, alias_of, routing_state, sending_state)
      VALUES (?, ?, ?, 'primary', NULL, 'ready', 'ready')`)
      .bind(domId, ws, domain).run();
    for (const m of mailboxes) {
      const addr = `${m.local}@${domain}`;
      await this.db.prepare('INSERT OR IGNORE INTO mailboxes (id, workspace_id, user_id, primary_address) VALUES (?, ?, ?, ?)')
        .bind(m.id, ws, m.userId, addr).run();
      await this.db.prepare('INSERT OR IGNORE INTO mailbox_profiles (workspace_id, mailbox_id, display_name) VALUES (?, ?, ?)')
        .bind(ws, m.id, m.name ?? m.local).run();
      await this.db.prepare(`INSERT OR IGNORE INTO addresses (address_norm, workspace_id, target_kind, target_id, kind, send_as_policy)
        VALUES (?, ?, 'mailbox', ?, 'primary', 'active')`)
        .bind(addr, ws, m.id).run();
    }
  }

  principalFor(ws: string, userId: string, role: 'member' | 'admin' = 'member') {
    return {
      userId,
      name: userId,
      workspaceId: ws,
      role,
      authTime: this.now,
      credentialEpoch: 1,
      csrfToken: 'crash-csrf',
    };
  }

  async mailApi(
    ws: string,
    userId: string,
    method: string,
    path: string,
    options: {
      body?: unknown;
      rawBody?: Uint8Array | string;
      contentType?: string;
      idempotencyKey?: string;
      ifMatch?: string;
      role?: 'member' | 'admin';
    } = {},
  ): Promise<{ status: number; body: unknown; crashed: boolean }> {
    const headers: Record<string, string> = {
      origin: 'http://127.0.0.1',
      'x-csrf-token': 'crash-csrf',
      'x-fixture-principal': JSON.stringify(this.principalFor(ws, userId, options.role ?? 'member')),
    };
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    if (options.ifMatch) headers['if-match'] = options.ifMatch;
    let body: string | Uint8Array | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody;
      headers['content-type'] = options.contentType ?? 'application/octet-stream';
      const len = typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength;
      headers['content-length'] = String(len);
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers['content-type'] = 'application/json';
    }
    const res = await this.dispatch(`/api/v1${path}`, { method, headers, body });
    const text = await res.text();
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed, crashed: res.status === 599 };
  }

  async ingestEmail(to: string, raw: string, from = 'sender@example.net'): Promise<{ status: number; crashed: boolean }> {
    const res = await this.dispatch('/email', {
      method: 'POST',
      headers: {
        'x-to': to,
        'x-from': from,
        'content-length': String(Buffer.byteLength(raw)),
      },
      body: raw,
    });
    return { status: res.status, crashed: res.status === 599 };
  }

  async consumeDelivery(id: string, owner = `q-${crypto.randomUUID()}`): Promise<{ status: number; disposition: string | null; crashed: boolean }> {
    const res = await this.dispatch(`/deliver?id=${encodeURIComponent(id)}&owner=${encodeURIComponent(owner)}`);
    const json = (await res.json()) as { disposition?: string; crashed?: boolean };
    return { status: res.status, disposition: json.disposition ?? null, crashed: res.status === 599 || !!json.crashed };
  }

  async consumeSendQueueBatch(messages: Array<{ id: string; body: unknown }>): Promise<{ status: number; crashed: boolean; dispositions?: Record<string, string> }> {
    const res = await this.dispatch('/send-consume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages }),
    });
    const json = (await res.json()) as { crashed?: boolean; dispositions?: Record<string, string> };
    return { status: res.status, crashed: res.status === 599 || !!json.crashed, dispositions: json.dispositions };
  }

  async flushMailbox(ws: string, mb: string, maxRuns = 25): Promise<void> {
    if (this.stopped) return;
    if (this.mode === 'off') {
      const res = (await this.controlDo('/__control/box', { ws, mb, method: 'flushLoop', args: [this.now, maxRuns] })) as { settled: boolean; now: number };
      this.now = res.now;
      return;
    }
    for (let i = 0; i < maxRuns; i++) {
      if (this.stopped) return;
      await this.box(ws, mb).runMailboxAlarm(this.now);
      if (this.stopped) return;
      const s = (await this.controlDo('/__control/box', { ws, mb, method: 'isSettled', args: [] })) as {
        ready: boolean; flushed: boolean; pendingReleases: number; pendingConfirmations: number; unindexed: number; hasCleanup: boolean; hasUpload: boolean;
      };
      if (s.ready && s.flushed && s.pendingReleases === 0 && s.pendingConfirmations === 0 && s.unindexed === 0 && !s.hasCleanup && !s.hasUpload) return;
      this.now += MINUTE;
    }
  }

  async settleDeliveries(ws: string, maxRounds = 20): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      if (this.stopped) return;
      while (this.deliverQueue.length) {
        if (this.stopped) return;
        const id = this.deliverQueue.shift()!;
        const r = await this.consumeDelivery(id);
        if (r.crashed || this.stopped) return;
      }
      const { results } = await this.db.prepare("SELECT id FROM deliveries WHERE workspace_id = ? AND state = 'pending'").bind(ws).all<{ id: string }>();
      if (!results.length) break;
      await this.db.prepare("UPDATE deliveries SET next_attempt_at = 0 WHERE workspace_id = ? AND state = 'pending'").bind(ws).run();
      const s = await this.dispatch('/scheduled');
      if (s.status === 599 || this.stopped) return;
    }
  }

  async settleSends(ws: string, mb: string, maxRounds = 30): Promise<void> {
    const b = () => this.box(ws, mb);
    for (let i = 0; i < maxRounds; i++) {
      if (this.stopped) return;
      await b().runMailboxAlarm(this.now);
      if (this.stopped) return;
      while (this.sendQueue.length) {
        if (this.stopped) return;
        const batch = this.sendQueue.splice(0, this.sendQueue.length);
        const r = await this.consumeSendQueueBatch(batch.map((body, idx) => ({ id: `s-${i}-${idx}-${crypto.randomUUID()}`, body })));
        if (r.crashed || this.stopped) return;
      }
      if ((await this.dispatch('/reconcile-send-results')).status === 599 || this.stopped) return;
      if ((await this.dispatch('/reconcile-handoffs')).status === 599 || this.stopped) return;
      await this.settleDeliveries(ws, 5);
      if (this.stopped) return;
      await b().runMailboxAlarm(this.now);
      if (this.stopped) return;
      const s = (await this.controlDo('/__control/box', { ws, mb, method: 'isSettled', args: [] })) as {
        activeSends: number; pendingReleases: number; flushed: boolean;
      };
      const resultsLeft = await this.db.prepare('SELECT count(*) AS n FROM send_results WHERE workspace_id = ?').bind(ws).first<{ n: number }>();
      const handoffsLeft = await this.db.prepare("SELECT count(*) AS n FROM internal_handoffs WHERE workspace_id = ? AND (expanded_at IS NULL AND decision = 'accepted' OR holder_release_pending = 1)").bind(ws).first<{ n: number }>();
      if (s.activeSends === 0 && !this.sendQueue.length && (resultsLeft?.n ?? 0) === 0 && (handoffsLeft?.n ?? 0) === 0 && s.pendingReleases === 0 && s.flushed) {
        return;
      }
      this.now += 6 * MINUTE;
    }
  }

  async runFullRetentionSweep(ws: string): Promise<void> {
    if (this.stopped) return;
    if (this.mode === 'off') {
      const res = (await this.controlDo('/__control/sweeper', { ws, method: 'runFullSweepLoop', args: [this.now] })) as { now: number };
      this.now = res.now;
      return;
    }
    if (!await this.sweeper(ws).hasPendingSweepWork()) return;
    this.now += 8 * DAY;
    await this.sweeper(ws).runSweeperAlarm(this.now);
    if (this.stopped || !await this.sweeper(ws).hasPendingSweepWork()) return;
    this.now += 36 * DAY;
    await this.sweeper(ws).runSweeperAlarm(this.now);
    if (this.stopped || !await this.sweeper(ws).hasPendingSweepWork()) return;
    for (let i = 0; i < 6; i++) {
      this.now += 2 * DAY;
      await this.sweeper(ws).runSweeperAlarm(this.now);
      if (this.stopped || !await this.sweeper(ws).hasPendingSweepWork()) return;
    }
  }

  async snapshotState(ws: string, mb: string): Promise<NormalizedState> {
    const prevMode = this.mode;
    this.mode = 'off';
    try {
      const boxRaw = JSON.parse(await this.box(ws, mb).inspectState(ws)) as {
        doId: string;
        lifecycle: { state: string } | null;
        messages: Array<{ id: string; subject: string; flags: number; auth: string; indexed: number; labels: string }>;
        readable: Array<{ id: string; rawReadable: boolean; rawBytes: number; attReadable: boolean[] }>;
        labels: Array<{ id: string; name: string }>;
        drafts: unknown[];
        uploads: unknown[];
        sends: Array<{ id: string; state: string; reason: string | null; finish_pending: number; message_id: string | null }>;
        sendRecipients: Array<{ kind: string; state: string; reason: string | null }>;
        links: Array<{ revoked_at: number | null; deleted_at: number | null; expired_at: number | null }>;
        pendingReleases: unknown[];
        pendingConfirmations: unknown[];
        unusable: unknown[];
        stateRow: { modseq: number; flushed: number };
        linkRoutes: unknown[];
      };
      const readableById = new Map(boxRaw.readable.map((r) => [r.id, r]));
      const labelNameById = new Map(boxRaw.labels.map((l) => [l.id, l.name]));

      const sweeperRaw = JSON.parse(await this.sweeper(ws).inspectState()) as {
        generations: Array<{ key: string; prefix: string | null; holder_count: number; deleted_at: number | null }>;
        holders: Array<{ key: string; holder: string; state: string }>;
      };
      const liveHolders = sweeperRaw.holders
        .filter((h) => h.state === 'held' || h.state === 'provisional')
        .map((h) => ({
          holderKind: h.holder.split(':', 1)[0],
          state: h.state,
        }))
        .sort((a, b) => `${a.holderKind}:${a.state}`.localeCompare(`${b.holderKind}:${b.state}`));
      const uncollectedGenerations = sweeperRaw.generations.filter((g) => g.holder_count === 0).length;

      // R2 backup check via HTTP control route (no Miniflare inspector proxy)
      const prefix = `journal/${boxRaw.doId}/`;
      const r2ListRes = await this.dispatch('/__control/r2', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'list', prefix }),
      });
      const r2Keys = ((await r2ListRes.json()) as { keys: string[] }).keys;
      const manifestKey = `${prefix}manifest.json`;
      const manifestRes = await this.dispatch('/__control/r2', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'getJson', key: manifestKey }),
      });
      const manifest = ((await manifestRes.json()) as { value: { snapshot_key: string | null; delta_keys: string[] } | null }).value;
      let r2OrphanBackups: string[] = [];
      if (manifest) {
        const liveSet = new Set<string>([manifestKey, ...manifest.delta_keys]);
        if (manifest.snapshot_key) {
          liveSet.add(manifest.snapshot_key);
          const snapPrefix = manifest.snapshot_key.slice(0, -'head.json'.length);
          for (const k of r2Keys) if (k.startsWith(snapPrefix)) liveSet.add(k);
        }
        r2OrphanBackups = r2Keys.filter((k) => !liveSet.has(k));
      }

      // Kofra S3 objects for this workspace
      const wsPrefix = `/mail-${ws}/`;
      const kofraObjects = [...this.kofraObjects.entries()]
        .filter(([k]) => k.startsWith(wsPrefix))
        .map(([, v]) => sha256Hex(v))
        .sort();

      // Link S3 objects & open multipart uploads for this workspace
      const linkPrefixDeploy = `${DEPLOYMENT_LINK_LOC.prefix}ws/${ws}/`;
      const linkPrefixWs = `${WORKSPACE_LINK_LOC.prefix}ws/${ws}/`;
      const linkS3Objects = [
        ...[...this.deployLinkS3.objects.entries()].filter(([k]) => k.startsWith(linkPrefixDeploy)).map(([, v]) => sha256Hex(v)),
        ...[...this.workspaceLinkS3.objects.entries()].filter(([k]) => k.startsWith(linkPrefixWs)).map(([, v]) => sha256Hex(v)),
      ].sort();
      const linkS3OpenUploads =
        this.deployLinkS3.uploads.size + this.workspaceLinkS3.uploads.size;

      // D1 checks scoped to ws
      const pendingDeliveries = (await this.db.prepare("SELECT count(*) AS n FROM deliveries WHERE workspace_id = ? AND state = 'pending'").bind(ws).first<{ n: number }>())?.n ?? 0;
      const failedDeliveries = (await this.db.prepare("SELECT count(*) AS n FROM deliveries WHERE workspace_id = ? AND state = 'failed'").bind(ws).first<{ n: number }>())?.n ?? 0;
      const sendResultsCount = (await this.db.prepare('SELECT count(*) AS n FROM send_results WHERE workspace_id = ?').bind(ws).first<{ n: number }>())?.n ?? 0;
      const openHandoffs = (await this.db.prepare("SELECT count(*) AS n FROM internal_handoffs WHERE workspace_id = ? AND decision = 'accepted' AND expanded_at IS NULL").bind(ws).first<{ n: number }>())?.n ?? 0;
      const pendingHandoffReleases = (await this.db.prepare('SELECT count(*) AS n FROM internal_handoffs WHERE workspace_id = ? AND holder_release_pending = 1').bind(ws).first<{ n: number }>())?.n ?? 0;
      const linkLocations = (await this.db.prepare('SELECT location_id AS locationId, state, current FROM link_storage_locations WHERE workspace_id = ? ORDER BY location_id').bind(ws).all<{ locationId: string; state: string; current: number }>()).results;
      const linkObjects = (await this.db.prepare('SELECT name, state, abandoned FROM link_objects WHERE workspace_id = ? ORDER BY name, state').bind(ws).all<{ name: string; state: string; abandoned: number }>()).results;
      const linkLiveBytes = (await this.db.prepare('SELECT size FROM link_live_bytes WHERE workspace_id = ?').bind(ws).first<{ size: number }>())?.size ?? 0;
      const fileLinksCount = (await this.db.prepare('SELECT count(*) AS n FROM file_links WHERE workspace_id = ?').bind(ws).first<{ n: number }>())?.n ?? 0;

      // Quota checks scoped to ws
      const quotaRaw = JSON.parse(await this.quota().inspectWorkspace(ws)) as {
        charges: Array<{ expires_at: number | null }>;
      };
      const activeCharges = quotaRaw.charges.filter((c) => c.expires_at === null || c.expires_at > this.now).length;

      return {
        mailbox: {
          lifecycleState: boxRaw.lifecycle?.state ?? null,
          messages: boxRaw.messages.map((m) => {
            const r = readableById.get(m.id)!;
            const rawLabels = (JSON.parse(m.labels) as string[]).map((id) => labelNameById.get(id) ?? id).sort();
            return {
              subject: m.subject,
              flags: m.flags,
              auth: m.auth,
              indexed: m.indexed,
              labels: rawLabels,
              rawReadable: r.rawReadable,
              attReadable: r.attReadable,
            };
          }),
          labels: boxRaw.labels.map((l) => l.name).sort(),
          draftCount: boxRaw.drafts.length,
          uploadCount: boxRaw.uploads.length,
          sends: boxRaw.sends.map((s) => ({
            state: s.state,
            reason: s.reason,
            finishPending: s.finish_pending,
            hasMessage: s.message_id !== null,
          })),
          sendRecipients: boxRaw.sendRecipients.map((r) => ({ kind: r.kind, state: r.state, reason: r.reason })),
          links: boxRaw.links.map((l) => ({
            revoked: l.revoked_at !== null,
            deleted: l.deleted_at !== null,
            expired: l.expired_at !== null,
          })),
          pendingReleases: boxRaw.pendingReleases.length,
          pendingConfirmations: boxRaw.pendingConfirmations.length,
          unusableCount: boxRaw.unusable.length,
          flushed: boxRaw.stateRow.modseq === boxRaw.stateRow.flushed,
          linkRoutesCount: boxRaw.linkRoutes.length,
        },
        sweeper: { liveHolders, uncollectedGenerations },
        storage: {
          kofraObjectCount: kofraObjects.length,
          r2OrphanBackupCount: r2OrphanBackups.length,
          r2ManifestPresent: manifest !== null,
          linkS3ObjectCount: linkS3Objects.length,
          linkS3OpenUploads,
        },
        d1: {
          pendingDeliveries,
          failedDeliveries,
          sendResultsCount,
          openHandoffs,
          pendingHandoffReleases,
          linkLocations,
          linkObjects,
          linkLiveBytes,
          fileLinksCount,
        },
        quota: { activeCharges },
        email: {
          sentCount: this.emailCalls.length,
          recipients: this.emailCalls.map((c) => [...c.to].sort()),
        },
      };
    } finally {
      this.mode = prevMode;
    }
  }

  resetTransientSinks(): void {
    this.deliverQueue = [];
    this.sendQueue = [];
    this.alerts = [];
    this.emailCalls = [];
    this.emailScript = [];
  }

  async runSweep<Ctx>(spec: {
    name: string;
    setup: (trialId: string) => Promise<Ctx>;
    execute: (ctx: Ctx) => Promise<void>;
    recover: (ctx: Ctx) => Promise<void>;
    snapshot: (ctx: Ctx) => Promise<NormalizedState | Record<string, unknown>>;
    doubleCrashPoints?: number[];
    signal?: AbortSignal;
    allowedDiff?: (base: NormalizedState | Record<string, unknown>, actual: NormalizedState | Record<string, unknown>, k: number) => string | null;
  }): Promise<CrashSweepReport> {
    const checkAborted = () => {
      if (spec.signal?.aborted) throw new Error(`${spec.name}: aborted`);
    };
    const sweepStartNow = this.now;

    // 1. Never-stopped baseline run (with write tracing on)
    checkAborted();
    await this.setClock(sweepStartNow);
    this.resetTransientSinks();
    const baseId = `${spec.name}-base`;
    this.setMode('off');
    const baseCtx = await spec.setup(baseId);
    this.setMode('trace');
    await spec.execute(baseCtx);
    const baselineWrites = [...this.writes];
    this.setMode('off');
    await spec.recover(baseCtx);
    const baselineState = await spec.snapshot(baseCtx);
    assert.ok(baselineWrites.length > 0, `${spec.name}: baseline recorded 0 durable writes`);

    const counterexamples: CrashCounterexample[] = [];
    let singleStopped = 0;
    let singlePassed = 0;
    let probeAttempted = 0;
    let probeStopped = 0;
    let doubleAttempted = 0;
    let doubleStopped = 0;
    let doublePassed = 0;
    let missedStops = 0;
    let writesAfterStop = 0;
    let startupWritesAfterStop = 0;
    const startupWritesAfterStopPoints: Array<{ point: string; write: WriteRecord }> = [];
    let stopMismatches = 0;
    let unexpectedExceptions = 0;

    // Verify stop integrity BEFORE calling setMode(...)!
    const verifyStop = (
      point: string,
      expectedK: number,
      expectedWrite: WriteRecord | null,
      expectedId: string,
      actualId: string,
      caughtError: unknown,
    ): boolean => {
      const didStop = this.stopped;
      const actualCount = this.writeCount;
      const afterStop = this.writesAfterStop;
      const postWrites = [...this.postStopWrites];
      const startupAfter = this.startupWritesAfterStop;
      const startupWrites = [...this.startupPostStopWrites];
      const lastWrite = this.writes[this.writes.length - 1] ?? null;

      if (startupAfter > 0) {
        startupWritesAfterStop += startupAfter;
        for (const w of startupWrites) {
          startupWritesAfterStopPoints.push({ point, write: w });
        }
      }

      let ok = true;
      if (caughtError !== undefined) {
        if (!didStop || !isExpectedCrashStopError(caughtError)) {
          unexpectedExceptions++;
          ok = false;
          const msg = caughtError instanceof Error ? caughtError.message : String(caughtError);
          counterexamples.push({
            point,
            kind: 'unexpected_exception',
            write: lastWrite ?? expectedWrite,
            detail: `UNEXPECTED_EXCEPTION (stopped=${didStop}, count=${actualCount}/${expectedK}): ${msg}`,
          });
        }
      }
      if (!didStop) {
        missedStops++;
        ok = false;
        counterexamples.push({
          point,
          kind: 'missed_stop',
          write: expectedWrite,
          detail: `MISSED_STOP: intended stop at write ${expectedK} (${formatWrite(expectedWrite)}) never fired (observed ${actualCount} write(s), last=${formatWrite(lastWrite)})`,
        });
        return false;
      }
      if (afterStop > 0 || actualCount > expectedK) {
        const extra = Math.max(afterStop, actualCount - expectedK);
        writesAfterStop += extra;
        ok = false;
        counterexamples.push({
          point,
          kind: 'write_after_stop',
          write: postWrites[0] ?? lastWrite ?? expectedWrite,
          detail: `WRITE_AFTER_STOP: expected stop at write ${expectedK}, observed count=${actualCount} writesAfterStop=${afterStop} extra=${JSON.stringify(postWrites)}`,
        });
      }
      if (actualCount !== expectedK) {
        stopMismatches++;
        ok = false;
        counterexamples.push({
          point,
          kind: 'stop_mismatch',
          write: lastWrite,
          detail: `STOP_COUNT_MISMATCH: expected write ${expectedK} (${formatWrite(expectedWrite)}), stopped at write ${actualCount} (${formatWrite(lastWrite)})`,
        });
      } else if (expectedWrite && (!lastWrite || !writesMatch(expectedWrite, expectedId, lastWrite, actualId))) {
        stopMismatches++;
        ok = false;
        counterexamples.push({
          point,
          kind: 'stop_mismatch',
          write: lastWrite,
          detail: `STOP_WRITE_MISMATCH: expected ${formatWrite(expectedWrite)}, stopped at ${formatWrite(lastWrite)}`,
        });
      }
      return ok;
    };

    // 2. Single-crash after EVERY write k = 1..N
    for (let k = 1; k <= baselineWrites.length; k++) {
      checkAborted();
      await this.setClock(sweepStartNow);
      this.resetTransientSinks();
      const trialId = `${spec.name}-k${k}`;
      this.setMode('off');
      const ctx = await spec.setup(trialId);
      this.setMode('stop', k);
      let caught: unknown = undefined;
      try {
        await spec.execute(ctx);
      } catch (err) {
        caught = err;
      }
      const stopOk = verifyStop(`k=${k}`, k, baselineWrites[k - 1] ?? null, baseId, trialId, caught);
      if (stopOk) singleStopped++;
      // Restart: clear stopped gate, retry & settle recovery!
      this.setMode('off');
      await spec.recover(ctx);
      const actualState = await spec.snapshot(ctx);
      const diff = spec.allowedDiff
        ? spec.allowedDiff(baselineState, actualState, k)
        : deepDiff(baselineState, actualState);
      if (diff) {
        counterexamples.push({
          point: `k=${k}`,
          kind: 'state_diff',
          write: baselineWrites[k - 1] ?? null,
          detail: diff,
          expectedState: baselineState,
          actualState,
        });
      } else if (stopOk) {
        singlePassed++;
      }
    }

    // 3. Double-crash: stop at k1, then trace recovery writes 1..M and stop a SECOND time after sampled recovery writes k2!
    const k1List = spec.doubleCrashPoints ?? pickDoubleCrashPoints(baselineWrites.length);
    for (const k1 of k1List) {
      checkAborted();
      if (k1 < 1 || k1 > baselineWrites.length) continue;
      probeAttempted++;
      await this.setClock(sweepStartNow);
      this.resetTransientSinks();
      const probeId = `${spec.name}-dprobe-${k1}`;
      this.setMode('off');
      const probeCtx = await spec.setup(probeId);
      this.setMode('stop', k1);
      let probeCaught: unknown = undefined;
      try {
        await spec.execute(probeCtx);
      } catch (err) {
        probeCaught = err;
      }
      const probeOk = verifyStop(`dprobe-k1=${k1}`, k1, baselineWrites[k1 - 1] ?? null, baseId, probeId, probeCaught);
      if (probeOk) probeStopped++;
      this.setMode('trace');
      await spec.recover(probeCtx);
      const recoveryWrites = [...this.writes];
      this.setMode('off');

      const k2List = selectSpread(recoveryWrites.length, baselineWrites.length >= 40 ? 2 : 3);
      for (const k2 of k2List) {
        checkAborted();
        doubleAttempted++;
        await this.setClock(sweepStartNow);
        this.resetTransientSinks();
        const trialId = `${spec.name}-k${k1}-r${k2}`;
        this.setMode('off');
        const ctx = await spec.setup(trialId);
        // Crash 1
        this.setMode('stop', k1);
        let caught1: unknown = undefined;
        try {
          await spec.execute(ctx);
        } catch (err) {
          caught1 = err;
        }
        const stop1Ok = verifyStop(`k1=${k1},k2=${k2}:stop1`, k1, baselineWrites[k1 - 1] ?? null, baseId, trialId, caught1);
        // Crash 2 during recovery!
        this.setMode('stop', k2);
        let caught2: unknown = undefined;
        try {
          await spec.recover(ctx);
        } catch (err) {
          caught2 = err;
        }
        const stop2Ok = verifyStop(`k1=${k1},k2=${k2}:stop2`, k2, recoveryWrites[k2 - 1] ?? null, probeId, trialId, caught2);
        const bothStopsOk = stop1Ok && stop2Ok;
        if (bothStopsOk) doubleStopped++;
        // Final restart & recovery
        this.setMode('off');
        await spec.recover(ctx);
        const actualState = await spec.snapshot(ctx);
        const diff = spec.allowedDiff
          ? spec.allowedDiff(baselineState, actualState, k1)
          : deepDiff(baselineState, actualState);
        if (diff) {
          counterexamples.push({
            point: `k1=${k1},k2=${k2}`,
            kind: 'state_diff',
            write: recoveryWrites[k2 - 1] ?? null,
            detail: diff,
            expectedState: baselineState,
            actualState,
          });
        } else if (bothStopsOk) {
          doublePassed++;
        }
      }
    }

    return {
      operation: spec.name,
      baselineWrites,
      baselineState,
      singleCrashAttempted: baselineWrites.length,
      singleCrashStopped: singleStopped,
      singleCrashPassed: singlePassed,
      doubleCrashAttempted: doubleAttempted,
      doubleCrashStopped: doubleStopped,
      doubleCrashPassed: doublePassed,
      probeAttempted,
      probeStopped,
      missedStops,
      writesAfterStop,
      startupWritesAfterStop,
      startupWritesAfterStopPoints,
      stopMismatches,
      unexpectedExceptions,
      counterexamples,
    };
  }
}

function pickDoubleCrashPoints(n: number): number[] {
  if (n <= 3) return Array.from({ length: n }, (_, i) => i + 1);
  return [...new Set([1, Math.ceil(n / 2), n])];
}

function selectSpread(n: number, maxPoints: number): number[] {
  if (n <= 0) return [];
  if (n <= maxPoints) return Array.from({ length: n }, (_, i) => i + 1);
  const out = new Set<number>([1, n]);
  for (let i = 1; i < maxPoints - 1; i++) {
    out.add(Math.max(1, Math.min(n, Math.round((i * n) / (maxPoints - 1)))));
  }
  return [...out].sort((a, b) => a - b);
}

export function deepDiff(expected: unknown, actual: unknown): string | null {
  try {
    assert.deepEqual(actual, expected);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
