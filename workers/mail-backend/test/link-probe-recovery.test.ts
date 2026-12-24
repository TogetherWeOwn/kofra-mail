import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { AwsClient } from 'aws4fetch';
import { Miniflare } from 'miniflare';
import { runLinkStorage, type LinkStorageEnvironment } from '../../../apps/web/src/lib/server/link-storage.ts';
import { ALL_OPS, fakeS3, READ_OPS, type FakeS3Options, type S3Op } from '../../../packages/link-storage/test/fake-s3.ts';
import { handleScheduled, type Env } from '../src/worker.ts';
import { migrateDirectory } from './fixtures/directory-db.ts';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const WS = 'workspace-a';
const host = 's3.storage-fixture.test';
const READ = { accessKeyId: 'FAKEREADKEY0001', secretAccessKey: 'fake-read-secret-value-0001' };
const WRITE = { accessKeyId: 'FAKEWRITEKEY002', secretAccessKey: 'fake-write-secret-value-0002' };
const READ2 = { accessKeyId: 'FAKEREADKEY0003', secretAccessKey: 'fake-read-secret-value-0003' };
const WRITE2 = { accessKeyId: 'FAKEWRITEKEY004', secretAccessKey: 'fake-write-secret-value-0004' };
const location = { endpoint: `https://${host}`, region: 'auto', prefix: 'riaklo/', pathStyle: true };
const keyBytes = (seed: number) => Buffer.alloc(32, seed).toString('base64');
const kekJson = (current: number, ...versions: number[]) =>
  JSON.stringify({ current: String(current), keys: Object.fromEntries(versions.map(v => [String(v), keyBytes(v)])) });
const webEnv: LinkStorageEnvironment = { LINK_CRED_KEK: kekJson(1, 1), LINK_REFUSED_ZONES: '["mail.example"]' };

type S3 = ReturnType<typeof fakeS3>;
type Op = 'createLinkLocation' | 'rotateLinkLocationCredentials';
const OPS: readonly Op[] = ['createLinkLocation', 'rotateLinkLocationCredentials'];

const provider = (options: Partial<FakeS3Options> & { bucket: string }) => fakeS3({ host, ...options, keys: Object.fromEntries(
  [[READ, READ_OPS], [WRITE, ALL_OPS], [READ2, READ_OPS], [WRITE2, ALL_OPS]].map(([key, ops]) =>
    [(key as typeof READ).accessKeyId, { secret: (key as typeof READ).secretAccessKey, ops: new Set(ops as S3Op[]) }])) });
const r2 = { versionIdsOnly: true, listUploadAliases: true, anonymousRefusal: 400 };
const contents = ({ objects, uploads, versions, markers }: S3) =>
  ({ objects: [...objects.keys()].sort(), uploads: [...uploads.keys()].sort(), versions: [...versions], markers: [...markers] });

const LANES = 4;
let mf: Miniflare;
let lanes: D1Database[];
before(async () => {
  mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: Array.from({ length: LANES }, (_, i) => `D${i}`) });
  lanes = await Promise.all(Array.from({ length: LANES }, (_, i) => mf.getD1Database(`D${i}`) as unknown as Promise<D1Database>));
  await Promise.all(lanes.map(migrateDirectory));
});
after(() => mf.dispose());

const realFetch = globalThis.fetch;
const providers = new Map<string, (request: Request) => Promise<Response>>();
before(() => {
  // Both Workers use the global fetch. Each lane has its own bucket, so lanes never share a provider.
  globalThis.fetch = (async (input: Request) => {
    const handler = providers.get(new URL(input.url).pathname.split('/')[1]);
    if (!handler) throw new TypeError('no such fake bucket');
    return handler(input);
  }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

/** Counts every provider request and D1 call. At step `at` the process dies: the step may still be applied, but nothing after it happens. */
function killSwitch(at = Infinity, applied = false) {
  let steps = 0;
  let kill!: () => void;
  const killed = new Promise<'killed'>(resolve => { kill = () => resolve('killed'); });
  const step = async <T>(work: () => Promise<T>): Promise<T> => {
    if (++steps < at) return work();
    if (steps === at && applied) await work();
    kill();
    return new Promise<T>(() => {});
  };
  return { killed, step };
}
type Step = ReturnType<typeof killSwitch>['step'];

function stepped(db: D1Database, step: Step): D1Database {
  const inner = new WeakMap<object, D1PreparedStatement>();
  const statement = (s: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = { bind: (...values: unknown[]) => statement(s.bind(...values)), first: (name?: string) => step(() => name ? s.first(name) : s.first()),
      all: () => step(() => s.all()), run: () => step(() => s.run()) } as unknown as D1PreparedStatement;
    inner.set(wrapped, s);
    return wrapped;
  };
  const over = (target: Pick<D1Database, 'prepare' | 'batch'>) => ({ prepare: (sql: string) => statement(target.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => step(() => target.batch(statements.map(s => inner.get(s)!))) });
  return { ...over(db), withSession: (constraint: string) => over(db.withSession(constraint)) } as unknown as D1Database;
}

/** One isolated deployment: a D1 database and a provider. */
class Lab {
  readonly db: D1Database;
  readonly s3: S3;
  locationId = '';
  constructor(db: D1Database, s3: S3) { this.db = db; this.s3 = s3; }

  static async open(lane: number, options: Partial<FakeS3Options>, op: Op): Promise<Lab> {
    const db = lanes[lane];
    const { results } = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'link_%' OR name IN ('directory_api_keys', 'mail_alerts'))`).all<{ name: string }>();
    await db.batch(results.map(({ name }) => db.prepare(`DELETE FROM ${name}`)));
    const lab = new Lab(db, provider({ ...options, bucket: `links-${lane}` }));
    lab.route();
    if (op === 'rotateLinkLocationCredentials') {
      const { body } = await lab.web('createLinkLocation') as { body: { id: string } };
      lab.locationId = body.id;
    }
    return lab;
  }
  get bucket() { return `links-${lanes.indexOf(this.db)}`; }

  route(step: Step = work => work(), fetch = this.s3.fetch) { providers.set(this.bucket, request => step(() => fetch(request))); }

  /** The web Worker's real operation. */
  web(op: Op, db = this.db, env = webEnv) {
    return runLinkStorage(op, { db: db as never, workspaceId: WS, principal: { role: 'admin', authTime: Date.now() }, env,
      params: { locationId: this.locationId }, idempotencyKey: 'create-1',
      input: op === 'createLinkLocation' ? { ...location, bucket: this.bucket, read: READ, write: WRITE } : { read: READ2, write: WRITE2 } });
  }
  /** Runs `op` and kills the process at step `at`. False if it finished first. */
  async killed(at: number, applied: boolean, work: (db: D1Database) => Promise<unknown>): Promise<boolean> {
    const { killed, step } = killSwitch(at, applied);
    this.route(step);
    const outcome = await Promise.race([killed, work(stepped(this.db, step)).then(() => 'finished')]);
    // Requests of the dead process never reach the provider again; the next caller gets a fresh route.
    this.route();
    return outcome === 'killed';
  }
  /** The backend's real cron entry. Uploads and the ordinary link sweep are off unless `env` turns them on. */
  scheduled(now: number, env: Partial<Env> = {}, db = this.db) {
    return handleScheduled({} as ScheduledController, { DIRECTORY: db, DELIVERY_QUEUE_NAME: 'inbound', DEAD_LETTER_QUEUE_NAME: 'dlq',
      MAIL_BACKEND_ENABLED: 'on', LINK_CRED_KEK: webEnv.LINK_CRED_KEK, ...env } as unknown as Env, () => now);
  }
}

/** Another caller's object and unfinished upload in the same prefix. */
async function addUnrelated(lab: Lab, key: string) {
  const client = new AwsClient({ ...WRITE, service: 's3', region: 'auto', retries: 0 });
  for (const [method, query] of [['PUT', ''], ['POST', '?uploads=']]) {
    const url = `https://${host}/${lab.bucket}/riaklo/${key}${query}`;
    assert.equal((await lab.s3.fetch(await client.sign(url, { method, aws: { allHeaders: true } }))).status, 200);
  }
}

/** Runs `cell` for 1, 2, 3 … on every lane until it reports that the operation finished before the stop. */
async function everyStop(cell: (lane: number, at: number) => Promise<boolean>): Promise<number> {
  let next = 1, stops = 0, done = false;
  // Every lane ends before a failure is thrown, so none still runs during the next test.
  const ended = await Promise.allSettled(lanes.map(async (_, lane) => {
    while (!done) if (await cell(lane, next++)) stops++; else done = true;
  }));
  for (const lane of ended) if (lane.status === 'rejected') throw lane.reason;
  return stops;
}

for (const op of OPS) {
  for (const [name, options] of Object.entries({ versioned: { versioning: true }, 'R2-like': r2 })) {
    test(`${op} killed at any request or database call leaves nothing after the cron: ${name}`, async () => {
      for (const applied of [false, true]) {
        const stops = await everyStop(async (lane, at) => {
          const lab = await Lab.open(lane, options, op);
          await addUnrelated(lab, 'customer-file');
          const unrelated = contents(lab.s3);
          if (!await lab.killed(at, applied, db => lab.web(op, db))) return false;
          await lab.scheduled(Date.now() + HOUR);
          assert.deepEqual(contents(lab.s3), unrelated, `step ${at}, ${applied ? 'applied' : 'not applied'}`);
          return true;
        });
        assert.ok(stops > 25, `only ${stops} stops`);
      }
    });
  }
}
