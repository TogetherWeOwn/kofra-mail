import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import test, { after, before } from 'node:test';
import { AwsClient } from 'aws4fetch';
import { Miniflare } from 'miniflare';
import { runLinkStorage, type LinkStorageEnvironment } from '../../../apps/web/src/lib/server/link-storage.ts';
import { ALL_OPS, fakeS3, READ_OPS, type FakeS3Options, type S3Op } from '../../../packages/link-storage/test/fake-s3.ts';
import type { LinkProbeRow } from '../../../packages/link-storage/src/probe-store.ts';
import { LINK_PROBE_PAGE } from '../src/link-probe-sweep.ts';
import { linkCredentialKeyVersions, rewrapLinkCredentials } from '../src/link-credentials.ts';
import { MailAlerts } from '../src/mail-alerts.ts';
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

// Cases run at once, each lane with its own database and bucket.
const LANES = 12;
// getD1Database blocks the thread for each call, one at a time. This Worker runs the same statements on the same D1 without that.
const D1_WORKER = `export default { async fetch(request, env) {
  const { name, batch, statements } = await request.json();
  const prepared = statements.map(({ sql, values }) => env[name].prepare(sql).bind(...values));
  try { return Response.json(batch ? await env[name].batch(prepared) : [await prepared[0].all()]); }
  catch (error) { return new Response(String(error), { status: 500 }); }
} };`;
let mf: Miniflare;
let lanes: D1Database[];
function localD1(name: string): D1Database {
  type Bound = { sql: string; values: unknown[] };
  const send = async (statements: Bound[], batch = false) => {
    const response = await mf.dispatchFetch('http://d1/', { method: 'POST', body: JSON.stringify({ name, batch, statements }) });
    if (!response.ok) throw new Error(await response.text());
    return await response.json() as D1Result[];
  };
  const statement = (sql: string, values: unknown[] = []) => {
    const all = async () => (await send([{ sql, values }]))[0];
    return { sql, values, bind: (...next: unknown[]) => statement(sql, next), all, run: all, first: async () => (await all()).results[0] ?? null };
  };
  const session = { prepare: (sql: string) => statement(sql),
    batch: (statements: Bound[]) => send(statements.map(({ sql, values }) => ({ sql, values })), true) };
  return { ...session, withSession: () => session } as unknown as D1Database;
}
before(async () => {
  const names = Array.from({ length: LANES }, (_, i) => `D${i}`);
  mf = new Miniflare({ modules: true, script: D1_WORKER, d1Databases: names });
  lanes = names.map(localD1);
  await Promise.all(lanes.map(migrateDirectory));
});
after(() => mf.dispose());

const realFetch = globalThis.fetch;
const providers = new Map<string, (request: Request) => Promise<Response>>();
/** The `step` of the killable process that is running, if any. It follows that process's async work, so a dead process stays cut off. */
const processStep = new AsyncLocalStorage<Step>();
before(() => {
  // Both Workers use the global fetch. Each lane has its own bucket, so lanes never share a provider.
  globalThis.fetch = (async (input: Request) => {
    const handler = providers.get(new URL(input.url).pathname.split('/')[1]);
    if (!handler) throw new TypeError('no such fake bucket');
    const step = processStep.getStore();
    return step ? step(() => handler(input), input.method) : handler(input);
  }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

type Step = <T>(work: () => Promise<T>, call: string) => Promise<T>;

/**
 * Counts every provider request and D1 call. The process dies at step `at`, or at the first call whose text contains `at`:
 * that call may still be applied, but no later one is. `killed` resolves once every call issued before the death has
 * settled, so nothing of the dead process can land afterwards. Calls made after the death never settle and are not awaited.
 */
function killSwitch(at: number | string, applied: boolean) {
  let steps = 0, dead = false;
  let die!: () => void;
  const issued: Promise<unknown>[] = [];
  const death = new Promise<void>(resolve => { die = resolve; });
  const killed = death.then(() => Promise.allSettled(issued)).then(() => 'killed' as const);
  const step: Step = async <T>(work: () => Promise<T>, call: string): Promise<T> => {
    steps++;
    const last = !dead && (typeof at === 'number' ? steps === at : call.includes(at));
    if (!dead && (!last || applied)) issued.push(work());
    if (last) { dead = true; die(); }
    return dead ? new Promise<T>(() => {}) : issued.at(-1) as Promise<T>;
  };
  return { killed, step };
}

/** `db` with every call sent through `step`. */
function stepped(db: D1Database, step: Step): D1Database {
  const inner = new WeakMap<object, D1PreparedStatement>();
  const statement = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const wrapped = { bind: (...values: unknown[]) => statement(s.bind(...values), sql), first: (name?: string) => step(() => name ? s.first(name) : s.first(), sql),
      all: () => step(() => s.all(), sql), run: () => step(() => s.run(), sql) } as unknown as D1PreparedStatement;
    inner.set(wrapped, s);
    return wrapped;
  };
  const over = (target: Pick<D1Database, 'prepare' | 'batch'>) => ({ prepare: (sql: string) => statement(target.prepare(sql), sql),
    batch: (statements: D1PreparedStatement[]) => step(() => target.batch(statements.map(s => inner.get(s)!)), 'batch') });
  return { ...over(db), withSession: (constraint: string) => over(db.withSession(constraint)) } as unknown as D1Database;
}

const DUE = 'FROM link_probes WHERE next_attempt_at <= ?';
const CLAIM = 'attempts = attempts + 1';

/** `db` with the claim of a probe held on its way to D1. `arrived` resolves when it is held; `land` lets it apply. */
function heldClaim(db: D1Database) {
  const [arrived, released, applied] = Array.from({ length: 3 }, () => {
    let resolve!: () => void;
    return { promise: new Promise<void>(done => { resolve = done; }), resolve };
  });
  return {
    arrived: arrived.promise,
    land: () => { released.resolve(); return applied.promise; },
    db: stepped(db, async (work, sql) => {
      if (!sql.includes(CLAIM)) return work();
      arrived.resolve();
      await released.promise;
      try { return await work(); } finally { applied.resolve(); }
    }),
  };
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

  route(fetch = this.s3.fetch) { providers.set(this.bucket, fetch); }

  /** The web Worker's real operation. */
  web(op: Op, db = this.db, env = webEnv) {
    return runLinkStorage(op, { db: db as never, workspaceId: WS, principal: { role: 'admin', authTime: Date.now() }, env,
      params: { locationId: this.locationId }, idempotencyKey: 'create-1',
      input: op === 'createLinkLocation' ? { ...location, bucket: this.bucket, read: READ, write: WRITE } : { read: READ2, write: WRITE2 } });
  }
  /** Runs `work` as a process and kills it at `at`. Returns once no call of it is in flight; false if it finished first. */
  async killed(at: number | string, applied: boolean, work: (db: D1Database) => Promise<unknown>, db = this.db): Promise<boolean> {
    const { killed, step } = killSwitch(at, applied);
    const finished = processStep.run(step, () => work(stepped(db, step))).then(() => 'finished');
    return await Promise.race([killed, finished]) === 'killed';
  }
  async probes() { return (await this.db.prepare('SELECT * FROM link_probes ORDER BY nonce').all<LinkProbeRow>()).results; }
  /** Kills `op` right after the provider applied its CompleteMultipartUpload: an object, a multipart object and a row stay. */
  async stranded(op: Op, env = webEnv) {
    const before = this.s3.calls.length;
    const { killed, step } = killSwitch(1, true);
    this.route(async request => {
      const completes = request.method === 'POST' && new URL(request.url).searchParams.has('uploadId');
      return completes ? step(() => this.s3.fetch(request), 'Complete') : this.s3.fetch(request);
    });
    assert.equal(await Promise.race([killed, this.web(op, this.db, env)]), 'killed');
    this.route();
    assert.ok(this.s3.calls.length > before);
    const [row] = await this.probes();
    assert.ok(row);
    return row;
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
          const step = `step ${at}, ${applied ? 'applied' : 'not applied'}`;
          const stopped = contents(lab.s3);
          const [row] = await lab.probes();
          if (row) {
            assert.equal(await lab.scheduled(row.recover_after - 1), 'ok', step);
            assert.deepEqual(contents(lab.s3), stopped, `${step}: the cron waits while the check may still write`);
            assert.equal((await lab.probes()).length, 1, step);
          } else assert.deepEqual(stopped, unrelated, `${step}: nothing is written without a row`);
          assert.equal(await lab.scheduled(Date.now() + HOUR), 'ok', step);
          assert.deepEqual(contents(lab.s3), unrelated, step);
          assert.deepEqual(await lab.probes(), [], step);
          return true;
        });
        assert.ok(stops > 20, `only ${stops} stops`);
      }
    });
  }
}

test('recovery does not depend on the upload or link sweep flags', async () => {
  const flags = [[undefined, undefined], ['off', 'off'], ['off', 'on'], ['on', 'off'], ['on', 'on']];
  await Promise.all(OPS.flatMap(op => flags.map(([uploads, sweep]) => ({ op, uploads, sweep }))).map(async ({ op, uploads, sweep }, lane) => {
    const lab = await Lab.open(lane, { versioning: true }, op);
    const clean = contents(lab.s3);
    await lab.stranded(op);
    assert.notDeepEqual(contents(lab.s3), clean);
    assert.equal(await lab.scheduled(Date.now() + HOUR, { MAIL_FILE_LINKS_ENABLED: uploads, MAIL_FILE_LINK_SWEEP_ENABLED: sweep }), 'ok');
    assert.deepEqual([contents(lab.s3), await lab.probes()], [clean, []], `${op} uploads=${uploads} sweep=${sweep}`);
  }));
});

test('a cron killed at any request or database call is finished by a later one', async () => {
  for (const options of [{ versioning: true }, r2]) {
    for (const applied of [false, true]) {
      const stops = await everyStop(async (lane, at) => {
        const lab = await Lab.open(lane, options, 'createLinkLocation');
        const clean = contents(lab.s3);
        await lab.stranded('createLinkLocation');
        const now = Date.now() + HOUR;
        if (!await lab.killed(at, applied, db => lab.scheduled(now, {}, db))) return false;
        await lab.scheduled(now + 5 * MINUTE);
        assert.deepEqual([contents(lab.s3), await lab.probes()], [clean, []], `step ${at}, applied ${applied}`);
        return true;
      });
      assert.ok(stops > 8, `only ${stops} stops`);
    }
  }
});

// The first death is at the claim itself, the second at a later call while the claim, issued before it, is still in flight.
for (const [name, at, applied] of [['at its claim', CLAIM, true], ['just after its claim', 'SELECT 1', false]] as const) {
  test(`a cron killed ${name} hands over only after the claim has landed`, async () => {
    const lab = await Lab.open(0, { versioning: true }, 'createLinkLocation');
    const clean = contents(lab.s3);
    await lab.stranded('createLinkLocation');
    let provider = 0;
    lab.route(request => { provider++; return lab.s3.fetch(request); });
    const now = Date.now() + HOUR;
    const claim = heldClaim(lab.db);
    let handedOver!: () => void, early = false;
    const over = new Promise<void>(resolve => { handedOver = resolve; });
    const killed = lab.killed(at, applied, db => Promise.all([
      lab.scheduled(now, {}, db),
      claim.arrived.then(() => db.prepare('SELECT 1').all()),
      // The dead process still tries to reach its provider after the handover.
      over.then(() => fetch(new Request(`https://${host}/${lab.bucket}/riaklo/after-death`, { method: 'PUT' }))),
    ]), claim.db).finally(() => { early = true; handedOver(); });
    await claim.arrived;
    // A whole D1 round trip: a helper that does not wait for the claim has handed over by now.
    await lab.probes();
    const tooSoon = early;
    if (!tooSoon) await claim.land();
    assert.equal(await killed, true);
    await lab.probes();
    assert.equal(provider, 0, 'the dead cron never reaches the provider');
    // If the claim is still in flight, it lands here, between the next cron's read and its claim.
    await lab.scheduled(now + 5 * MINUTE, {}, stepped(lab.db, async (work, sql) => {
      const result = await work();
      if (sql.includes(DUE)) await claim.land();
      return result;
    }));
    assert.deepEqual([contents(lab.s3), await lab.probes()], [clean, []], 'the first eligible cron removes the probe');
    assert.equal(tooSoon, false);
  });
}

test('a claim of a dead cron that lands between the next cron\'s read and claim delays recovery by one tick', async () => {
  const lab = await Lab.open(0, { versioning: true }, 'createLinkLocation');
  const clean = contents(lab.s3);
  const row = await lab.stranded('createLinkLocation');
  const left = contents(lab.s3), before = lab.s3.calls.length;
  const now = Date.now() + HOUR;
  const claim = heldClaim(lab.db);
  const killed = lab.killed(CLAIM, true, db => lab.scheduled(now, {}, db), claim.db);
  await claim.arrived;

  const next = now + 5 * MINUTE;
  let read = 0;
  assert.equal(await lab.scheduled(next, {}, stepped(lab.db, async (work, sql) => {
    const result = await work();
    if (sql.includes(DUE)) {
      read = (result as D1Result).results.length;
      await claim.land();
    }
    return result;
  })), 'ok');
  assert.equal(read, 1, 'the next cron saw the row as due');
  assert.equal(await killed, true);
  // The late claim won: the next cron leaves the row and the bucket alone, and the row is due at the end of the dead cron's lease.
  assert.deepEqual(await lab.probes(), [{ ...row, attempts: 1, next_attempt_at: now + 5 * MINUTE }]);
  assert.deepEqual([contents(lab.s3), lab.s3.calls.length], [left, before]);

  assert.equal(await lab.scheduled(next + MINUTE), 'ok');
  assert.deepEqual([contents(lab.s3), await lab.probes()], [clean, []]);
});

test('two crons at once recover a probe once, and one cannot disturb the other', async () => {
  const lab = await Lab.open(0, { versioning: true }, 'rotateLinkLocationCredentials');
  await addUnrelated(lab, 'customer-file');
  const clean = contents(lab.s3);
  await lab.stranded('rotateLinkLocationCredentials');
  const before = lab.s3.calls.length;
  const now = Date.now() + HOUR;
  assert.deepEqual(await Promise.all([lab.scheduled(now), lab.scheduled(now)]), ['ok', 'ok']);
  assert.deepEqual([contents(lab.s3), await lab.probes()], [clean, []]);
  const lists = lab.s3.calls.slice(before).filter(({ op }) => op === 'ListMultipartUploads');
  assert.equal(lists.length, 1, 'only the run that claimed the row called the provider');
});

test('a provider that keeps failing is retried later and later, then alerted, and does not hold up other probes', async () => {
  const lab = await Lab.open(0, {}, 'createLinkLocation');
  const row = await lab.stranded('createLinkLocation');
  // More failing rows than one run takes, all due before the good one.
  const columns = Object.keys(row) as (keyof LinkProbeRow)[];
  const copy = (i: number) => lab.db.prepare(`INSERT INTO link_probes (${columns.join()}) VALUES (${columns.map(() => '?').join()})`)
    .bind(...columns.map(name => name === 'nonce' ? i.toString(16).padStart(24, '0') : name === 'next_attempt_at' ? 1 : row[name]));
  await lab.db.batch(Array.from({ length: LINK_PROBE_PAGE }, (_, i) => copy(i)));
  let now = Date.now() + HOUR;
  await lab.scheduled(now);
  assert.equal(lab.s3.objects.size, 2, 'the first run is full of rows that cannot be opened: each is sealed for another nonce');
  assert.ok((await lab.probes()).every(({ attempts }, i) => attempts === (i < LINK_PROBE_PAGE ? 1 : 0)));
  lab.s3.fail('DeleteObject', 1000);
  now += MINUTE;
  await lab.scheduled(now);
  const stuck = async () => (await lab.probes()).find(({ nonce }) => nonce === row.nonce)!;
  const waits: number[] = [];
  for (let i = 0; i < 11; i++) {
    const { next_attempt_at } = await stuck();
    waits.push((next_attempt_at - now) / MINUTE);
    const before = lab.s3.calls.length;
    await lab.scheduled(next_attempt_at - 1);
    assert.equal(lab.s3.calls.length, before, 'no request before the next try is due');
    now = next_attempt_at;
    await lab.scheduled(now);
  }
  assert.deepEqual(waits, [5, 10, 20, 40, 80, 160, 320, 360, 360, 360, 360]);
  await lab.db.prepare('DELETE FROM mail_alerts WHERE key <> ?').bind(`delete_failed:${row.nonce}`).run();
  assert.deepEqual(await new MailAlerts(lab.db).pending(now + 1),
    [{ key: `delete_failed:${row.nonce}`, event: { code: 'delete_failed', key: row.nonce } }]);
  lab.s3.fail('DeleteObject', 0);
  now = (await stuck()).next_attempt_at;
  // The other rows are due first and fill one run.
  await lab.scheduled(now);
  await lab.scheduled(now + MINUTE);
  assert.deepEqual([contents(lab.s3).objects, await stuck()], [[], undefined]);
});

test('a probe survives a KEK rotation, and its version stays listed until it is resealed', async () => {
  const lab = await Lab.open(0, { versioning: true }, 'rotateLinkLocationCredentials');
  await lab.db.prepare('DELETE FROM link_fingerprint_versions').run();
  const clean = contents(lab.s3);
  const row = await lab.stranded('rotateLinkLocationCredentials');
  const admin = (kek: string) => ({ DIRECTORY: lab.db, LINK_CRED_KEK: kek });
  const both = kekJson(2, 1, 2), only = kekJson(2, 2);
  assert.equal((await rewrapLinkCredentials(admin(both), 100)).next, null);
  assert.deepEqual(await linkCredentialKeyVersions(admin(both)), [1, 2]);

  let now = Date.now() + HOUR;
  await lab.scheduled(now, { LINK_CRED_KEK: only });
  await lab.scheduled(now += HOUR, { LINK_CRED_KEK: undefined });
  assert.equal((await lab.probes())[0].write_sealed, row.write_sealed, 'a row that cannot be opened is kept as it is');

  lab.s3.fail('DeleteObjectVersion', 1000);
  await lab.scheduled(now += HOUR, { LINK_CRED_KEK: both });
  assert.equal((await lab.probes())[0].key_version, 2, 'resealed although the provider failed');
  assert.deepEqual(await linkCredentialKeyVersions(admin(both)), [2]);
  lab.s3.fail('DeleteObjectVersion', 0);
  await lab.scheduled(now += HOUR, { LINK_CRED_KEK: only });
  assert.deepEqual([contents(lab.s3), await lab.probes()], [clean, []]);
});

test('no request can change the bucket when the row is not saved', async () => {
  for (const op of OPS) {
    for (const committed of [false, true]) {
      const lab = await Lab.open(0, {}, op);
      const clean = contents(lab.s3), before = lab.s3.calls.length;
      const locations = () => lab.db.prepare('SELECT * FROM link_storage_locations').all().then(({ results }) => results);
      const stored = await locations();
      const failing = (target: Pick<D1Database, 'prepare' | 'batch'>) => ({ batch: target.batch.bind(target), prepare: (sql: string) => {
        const statement = target.prepare(sql);
        return !sql.includes('INSERT INTO link_probes') ? statement : { bind: (...values: unknown[]) => ({ run: async () => {
          if (committed) await statement.bind(...values).run();
          throw new Error(`D1 failed ${WRITE.secretAccessKey}`);
        } }) };
      } });
      const db = { ...failing(lab.db), withSession: (c: string) => failing(lab.db.withSession(c)) } as unknown as D1Database;
      await assert.rejects(lab.web(op, db), (error: Error & { problem?: { code: string } }) =>
        error.problem?.code === 'unavailable' && !JSON.stringify([error, error.message]).includes(WRITE.secretAccessKey));
      assert.deepEqual(lab.s3.calls.slice(before).map(({ op }) => op), ['HeadBucket'], `${op} committed=${committed}`);
      assert.deepEqual(await locations(), stored);
      await lab.scheduled(Date.now() + HOUR);
      assert.deepEqual([contents(lab.s3), await lab.probes()], [clean, []]);
      assert.ok((await lab.web(op)).body, 'the same request works once D1 does');
    }
  }
});

test('a lost reply keeps the row, so a write that lands later is still removed', async () => {
  await Promise.all(OPS.flatMap(op => [1, 2, 3, 4, 5, 6].map(target => ({ op, target }))).map(async ({ op, target }, lane) => {
    const lab = await Lab.open(lane, { versioning: true }, op);
    const clean = contents(lab.s3);
    let writes = 0;
    let late: Request | undefined;
    lab.route(async request => {
      if ((request.method === 'PUT' || request.method === 'POST') && ++writes === target) { late = request; throw new TypeError('connection reset'); }
      return lab.s3.fetch(request);
    });
    await assert.rejects(lab.web(op), (error: { problem?: { code: string } }) => error.problem?.code === 'storage_check_failed');
    lab.route();
    assert.equal((await lab.probes()).length, 1, `${op} write ${target}`);
    await lab.s3.fetch(late!);
    await lab.scheduled(Date.now() + HOUR);
    assert.deepEqual([contents(lab.s3), await lab.probes()], [clean, []], `${op} write ${target}`);
  }));
});

test('a Complete that was applied but answered 404 keeps the row until the cron has looked', async () => {
  for (const op of OPS) {
    const lab = await Lab.open(0, { versioning: true }, op);
    const clean = contents(lab.s3);
    lab.s3.loseNextComplete(404);
    await assert.rejects(lab.web(op), (error: { problem?: { code: string } }) => error.problem?.code === 'storage_check_failed');
    assert.deepEqual([contents(lab.s3), (await lab.probes()).length], [clean, 1], op);
    await lab.scheduled(Date.now() + HOUR);
    assert.deepEqual([contents(lab.s3), await lab.probes()], [clean, []], op);
  }
});

test('a deleted bucket ends recovery without an alert, even a day later', async () => {
  for (const op of OPS) {
    for (const wait of [48 * HOUR, HOUR]) {
      const lab = await Lab.open(0, { versioning: true }, op);
      await lab.stranded(op);
      lab.s3.deleteBucket();
      const now = Date.now() + wait;
      assert.equal(await lab.scheduled(now), 'ok');
      const { results: alerts } = await lab.db.prepare('SELECT key FROM mail_alerts').all();
      assert.deepEqual([await lab.probes(), alerts], [[], []], `${op}, ${wait / HOUR} h`);
    }
  }
});

test('a finished check leaves no row, and a stopped one stores its credential only sealed', async () => {
  for (const op of OPS) {
    const lab = await Lab.open(0, {}, op);
    await lab.web(op);
    assert.deepEqual(await lab.probes(), []);
  }
  for (const [op, key] of [['createLinkLocation', WRITE], ['rotateLinkLocationCredentials', WRITE2]] as const) {
    const lab = await Lab.open(0, {}, op);
    const row = await lab.stranded(op);
    assert.equal(row.workspace_id, WS);
    for (const text of [key.secretAccessKey, key.accessKeyId, READ.accessKeyId, READ2.accessKeyId]) assert.ok(!JSON.stringify(row).includes(text));
  }
});
