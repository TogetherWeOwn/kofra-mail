import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  checkLinkLocation, linkKek, openCredential, recoverLinkProbe, refusedZones, S3Credentials, sealCredential,
  type Fetcher, type LinkKek, type LinkLocationFields, type LinkProbe, type LinkProbeJournal,
} from '../src/index.ts';
import { testDatabase, type TestDatabase } from './d1.ts';
import { ALL_OPS, fakeS3, READ_OPS, type FakeS3Options, type S3Op } from './fake-s3.ts';

const READ = { accessKeyId: 'FAKEREADKEY0001', secretAccessKey: 'fake-read-secret-value-0001' };
const WRITE = { accessKeyId: 'FAKEWRITEKEY002', secretAccessKey: 'fake-write-secret-value-0002' };
const host = 's3.storage-fixture.test';
const fields: LinkLocationFields = { endpoint: `https://${host}`, region: 'auto', bucket: 'links', prefix: 'riaklo/', pathStyle: true };
const credentials = { read: S3Credentials.from(READ)!, write: S3Credentials.from(WRITE)! };
const zones = refusedZones([]);
const kek = (await linkKek(JSON.stringify({ current: '1', keys: { 1: Buffer.alloc(32, 7).toString('base64') } })))!;

type S3 = ReturnType<typeof fakeS3>;
const keysWith = (...extra: S3Op[]) => ({
  [READ.accessKeyId]: { secret: READ.secretAccessKey, ops: new Set<S3Op>([...READ_OPS, ...extra]) },
  [WRITE.accessKeyId]: { secret: WRITE.secretAccessKey, ops: new Set<S3Op>(ALL_OPS) },
});
const provider = (options: Partial<FakeS3Options> = {}) => fakeS3({ host, bucket: 'links', keys: keysWith(), ...options });
const r2 = { versionIdsOnly: true, listUploadAliases: true, anonymousRefusal: 400 };
const providers: Record<string, Partial<FakeS3Options>> = {
  unversioned: {}, versioned: { versioning: true }, 'R2-like': r2,
  'read key can write': { versioning: true, keys: keysWith('PutObject') },
  'read key can delete': { versioning: true, keys: keysWith('DeleteObject') },
};

const contents = ({ objects, uploads, versions, markers }: S3) =>
  ({ objects: [...objects.keys()].sort(), uploads: [...uploads.keys()].sort(), versions: [...versions], markers: [...markers] });

/** What a caller must keep: the probe, and the write credential sealed for that probe. */
function journalIn(db: TestDatabase, k: LinkKek) {
  db.raw.exec(`CREATE TABLE IF NOT EXISTS test_link_probes (nonce TEXT PRIMARY KEY, probe TEXT NOT NULL,
    key_version INTEGER NOT NULL, sealed TEXT NOT NULL, recover_after INTEGER NOT NULL)`);
  const journal: LinkProbeJournal = {
    async record(probe) {
      const { version, sealed } = await sealCredential(k, 'ws-a', probe.nonce, 'write', credentials.write);
      await db.prepare('INSERT INTO test_link_probes VALUES (?, ?, ?, ?, ?)')
        .bind(probe.nonce, JSON.stringify(probe), version, sealed, probe.recoverAfter).run();
    },
    async clear(probe) { await db.prepare('DELETE FROM test_link_probes WHERE nonce = ?').bind(probe.nonce).run(); },
  };
  const rows = () => db.dump('test_link_probes') as { nonce: string; probe: string; key_version: number; sealed: string; recover_after: number }[];
  return {
    journal, rows,
    /** A new process: everything comes from the stored rows. */
    async recover(fetch: Fetcher, now?: number) {
      for (const row of rows()) {
        const probe = JSON.parse(row.probe) as LinkProbe;
        const write = await openCredential(k, 'ws-a', row.nonce, 'write', row.key_version, row.sealed);
        if (await recoverLinkProbe(probe, write, { fetch, now: now ?? row.recover_after })) await journal.clear(probe);
      }
    },
  };
}

/**
 * Runs `work` and kills it at request `at`: that request may still reach the provider, but no
 * reply arrives, nothing is sent afterwards and no `finally` runs. False if it ended before that.
 */
async function killedAt(at: number, applied: boolean, s3: S3, work: (fetch: Fetcher) => Promise<unknown>): Promise<boolean> {
  let sent = 0;
  let kill!: () => void;
  const killed = new Promise<true>(resolve => { kill = () => resolve(true); });
  return Promise.race([killed, work(async request => {
    if (++sent < at) return s3.fetch(request);
    if (sent === at && applied) await s3.fetch(request);
    kill();
    return new Promise<Response>(() => {});
  }).then(() => false)]);
}

/** Objects and uploads that are not the probe's, some with keys that start with a probe key. */
async function addUnrelated(s3: S3, nonce: string) {
  const { AwsClient } = await import('aws4fetch');
  const client = new AwsClient({ ...WRITE, service: 's3', region: 'auto', retries: 0 });
  const send = async (method: string, key: string, query = '') =>
    assert.equal((await s3.fetch(await client.sign(`https://${host}/links/riaklo/${key}${query}`, { method, aws: { allHeaders: true } }))).status, 200);
  for (const key of ['customer-file', `link-probe-${'0'.repeat(24)}`, `link-probe-${nonce}-mp-other`, `link-probe-${nonce}0`]) {
    await send('PUT', key);
    await send('POST', key, '?uploads=');
  }
}

for (const [name, options] of Object.entries(providers)) {
  test(`a check stopped at any request is cleaned up from its record: ${name}`, async () => {
    for (const applied of [false, true]) {
      let stops = 0;
      for (let at = 1; ; at++) {
        const cell = `request ${at}, ${applied ? 'applied' : 'not applied'}`;
        const s3 = provider(options);
        const kept = journalIn(testDatabase(), kek);
        if (!await killedAt(at, applied, s3, fetch => checkLinkLocation(fields, credentials, zones, { fetch, journal: kept.journal }))) break;
        stops++;
        const [row] = kept.rows();
        if (!row) {
          assert.deepEqual(contents(s3), contents(provider()), `${cell}: nothing is written without a record`);
          continue;
        }
        assert.ok(!JSON.stringify(row).includes(WRITE.secretAccessKey));
        const left = contents(s3);
        await addUnrelated(s3, row.nonce);
        const all = contents(s3);
        const unrelated = {
          objects: all.objects.filter(key => !left.objects.includes(key)), uploads: all.uploads.filter(id => !left.uploads.includes(id)),
          versions: all.versions.slice(left.versions.length), markers: [],
        };

        await kept.recover(s3.fetch, row.recover_after - 1);
        assert.deepEqual(contents(s3), all, `${cell}: recovery waits while the check may still write`);
        assert.equal(kept.rows().length, 1, cell);

        await kept.recover(s3.fetch);
        assert.deepEqual(contents(s3), unrelated, cell);
        assert.equal(kept.rows().length, 0, cell);
      }
      assert.ok(stops > 5);
    }
  });
}

test('recovery that is itself stopped at any request finishes on the next run', async t => {
  for (const [name, options] of Object.entries(providers)) {
    await t.test(name, async () => {
      const whole = provider(options);
      await checkLinkLocation(fields, credentials, zones, { fetch: whole.fetch });
      // Only a request that changes the bucket leaves a new state to recover; the test above stops at every request.
      const reads: string[] = ['HeadBucket', 'GetObject', 'ListObjects', 'ListParts', 'ListMultipartUploads'];
      const cells = whole.calls.flatMap(({ op, status }, index) => status >= 300 || reads.includes(op) ? []
        : [false, true].map(applied => ({ first: index + 1, applied })));
      assert.ok(cells.length >= 4);
      const stops = await Promise.all(cells.map(async ({ first, applied }) => {
        for (let second = 1; ; second++) {
          const s3 = provider(options);
          const kept = journalIn(testDatabase(), kek);
          assert.ok(await killedAt(first, applied, s3, fetch => checkLinkLocation(fields, credentials, zones, { fetch, journal: kept.journal })));
          if (!await killedAt(second, applied, s3, fetch => kept.recover(fetch))) return second - 1;
          const cell = `check ${first}, recovery ${second}, applied ${applied}`;
          assert.equal(kept.rows().length, 1, cell);
          await kept.recover(s3.fetch);
          assert.deepEqual(contents(s3), contents(provider()), cell);
          assert.equal(kept.rows().length, 0, cell);
        }
      }));
      assert.ok(stops.every(count => count >= 4), 'every recovery was stopped at each of its requests');
    });
  }
});

test('a lost reply is cleaned up at once and keeps its record until a late write can no longer land', async t => {
  const isWrite = (request: Request) => request.method === 'PUT' || request.method === 'POST';
  for (const [name, options] of Object.entries({ unversioned: {}, versioned: { versioning: true }, 'R2-like': r2 })) {
    for (const late of [false, true]) {
      await t.test(`${name}, ${late ? 'applied after the removal' : 'applied before the reply was lost'}`, async () => {
        let lost = 0;
        for (let target = 1; ; target++) {
          const s3 = provider(options);
          const kept = journalIn(testDatabase(), kek);
          let writes = 0;
          let delayed: Request | undefined;
          const result = await checkLinkLocation(fields, credentials, zones, { journal: kept.journal, fetch: async request => {
            if (isWrite(request) && ++writes === target) {
              if (late) delayed = request; else await s3.fetch(request);
              throw new TypeError('connection reset');
            }
            return s3.fetch(request);
          } });
          if (writes < target) {
            assert.deepEqual(result, { ok: true });
            assert.equal(kept.rows().length, 0);
            break;
          }
          lost++;
          assert.deepEqual(result, { ok: false, reason: 'network' });
          assert.deepEqual(contents(s3), contents(provider()), `write ${target}: removed in process`);
          assert.equal(kept.rows().length, 1, `write ${target}: outcome unknown, record kept`);
          if (delayed) await s3.fetch(delayed);
          await kept.recover(s3.fetch);
          assert.deepEqual(contents(s3), contents(provider()), `write ${target}: removed by recovery`);
          assert.equal(kept.rows().length, 0);
        }
        assert.equal(lost, 6);
      });
    }
  }
});

test('an error reply to a write that was applied keeps the record', async () => {
  for (const lose of ['loseNextUploadId', 'loseNextComplete'] as const) {
    const s3 = provider({ versioning: true });
    const kept = journalIn(testDatabase(), kek);
    s3[lose]();
    assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch, journal: kept.journal }), { ok: false, reason: 'multipart' });
    assert.deepEqual(contents(s3), contents(provider()), lose);
    assert.equal(kept.rows().length, 1, lose);
  }
});

test('a Complete that was applied but answered 404 is removed at once and keeps its record', async () => {
  for (const [name, options] of Object.entries({ unversioned: {}, versioned: { versioning: true }, 'R2-like': r2 })) {
    for (const journaled of [true, false]) {
      const s3 = provider(options);
      const kept = journalIn(testDatabase(), kek);
      s3.loseNextComplete(404);
      assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch, ...(journaled && { journal: kept.journal }) }),
        { ok: false, reason: 'multipart' });
      assert.deepEqual(contents(s3), contents(provider()), `${name}, journal ${journaled}: removed in process`);
      assert.equal(kept.rows().length, journaled ? 1 : 0, `${name}: outcome unknown, record kept`);
      await kept.recover(s3.fetch);
      assert.equal(kept.rows().length, 0);
    }
  }
});

/** Replaces AbortSignal.timeout with a clock that moves only while `silent` holds a request, so waits are exact and cost no time. */
function virtualTimeouts(t: TestContext) {
  const clock = { now: 0 };
  let timers: { at: number; controller: AbortController }[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    timers.push({ at: clock.now + ms, controller });
    return controller.signal;
  });
  /** A provider that never answers: the request ends with the first timeout that covers it. */
  const silent: Fetcher = async request => {
    while (!request.signal.aborted) {
      timers.sort((a, b) => a.at - b.at);
      const [next] = timers.splice(0, 1);
      clock.now = Math.max(clock.now, next.at);
      next.controller.abort(new DOMException('No reply', 'TimeoutError'));
    }
    throw request.signal.reason;
  };
  return { clock, silent, reset() { clock.now = 0; timers = []; } };
}

test('a provider that goes silent at any request holds a recorded check for at most 20 seconds, and recovery finishes', async t => {
  const { clock, silent, reset } = virtualTimeouts(t);
  const waits: number[] = [];
  for (const options of [{}, { versioning: true }, r2]) {
    for (let at = 1; ; at++) {
      reset();
      const s3 = provider(options);
      const kept = journalIn(testDatabase(), kek);
      let sent = 0;
      const result = await checkLinkLocation(fields, credentials, zones, { journal: kept.journal, fetch: async request => {
        if (++sent < at) return s3.fetch(request);
        // The provider applies the request that it stops answering at.
        if (sent === at) await s3.fetch(request);
        return silent(request);
      } });
      if (sent < at) { assert.deepEqual(result, { ok: true }); break; }
      waits.push(clock.now);
      if (kept.rows().length === 0) assert.deepEqual(contents(s3), contents(provider()), `request ${at}: nothing is left without a record`);
      await kept.recover(s3.fetch);
      assert.deepEqual(contents(s3), contents(provider()), `request ${at}`);
      assert.equal(kept.rows().length, 0, `request ${at}`);
    }
  }
  t.diagnostic(`waits in seconds: ${[...new Set(waits)].sort((a, b) => a - b).map(ms => ms / 1000).join(', ')}`);
  assert.ok(waits.length > 40);
  assert.equal(Math.max(...waits), 20_000);
});

test('without a journal the whole cleanup still runs after a slow request, because nothing else would do it', async t => {
  const { silent, reset } = virtualTimeouts(t);
  for (const journaled of [false, true]) {
    reset();
    const s3 = provider({ versioning: true });
    const kept = journalIn(testDatabase(), kek);
    let silentFor = 0;
    await checkLinkLocation(fields, credentials, zones, { ...(journaled && { journal: kept.journal }), fetch: async request => {
      const completes = request.method === 'POST' && new URL(request.url).searchParams.has('uploadId');
      if (completes) { await s3.fetch(request); silentFor = 2; }
      return silentFor-- > 0 ? silent(request) : s3.fetch(request);
    } });
    if (journaled) {
      assert.equal(kept.rows().length, 1);
      await kept.recover(s3.fetch);
    }
    assert.deepEqual(contents(s3), contents(provider()), `journal ${journaled}`);
    assert.equal(kept.rows().length, 0);
  }
});

test('a fixed-probe check runs its whole cleanup after a slow request, also once it is aborted', async t => {
  const { clock, silent, reset } = virtualTimeouts(t);
  for (const options of [{}, { versioning: true }, r2]) {
    for (const aborted of [false, true]) {
      reset();
      const s3 = provider(options);
      const stop = new AbortController();
      let silentFor = 0;
      const result = await checkLinkLocation(fields, credentials, zones, { fixedProbe: true, signal: stop.signal, fetch: async request => {
        if (request.method === 'POST' && new URL(request.url).searchParams.has('uploadId')) {
          if (aborted) stop.abort();
          await s3.fetch(request);
          silentFor = 2;
        }
        return silentFor-- > 0 ? silent(request) : s3.fetch(request);
      } });
      assert.deepEqual(result, { ok: false, reason: 'network' });
      assert.ok(clock.now >= 20_000, 'the cleanup had to outlast the limit of a recorded check');
      assert.deepEqual(contents(s3), contents(provider()), `${JSON.stringify(options)}, aborted ${aborted}`);
    }
  }
});

test('recovery is finished when the provider says that the bucket is gone, and only then', async () => {
  const stranded = async (options: Partial<FakeS3Options>, at: number) => {
    const s3 = provider(options);
    const kept = journalIn(testDatabase(), kek);
    const stopped = await killedAt(at, true, s3, fetch => checkLinkLocation(fields, credentials, zones, { fetch, journal: kept.journal }));
    return { s3, kept, stopped };
  };
  for (const [name, options] of Object.entries({ unversioned: {}, versioned: { versioning: true }, 'R2-like': r2 })) {
    for (let at = 2; ; at++) {
      const { s3, kept, stopped } = await stranded(options, at);
      if (!stopped) break;
      assert.equal(kept.rows().length, 1);
      s3.deleteBucket();
      await kept.recover(s3.fetch);
      assert.equal(kept.rows().length, 0, `${name}, stopped at ${at}`);
    }
    // The bucket can also go while the check runs.
    for (let at = 1; ; at++) {
      const s3 = provider(options);
      const kept = journalIn(testDatabase(), kek);
      let sent = 0;
      const result = await checkLinkLocation(fields, credentials, zones, { journal: kept.journal, fetch: async request => {
        if (++sent === at) s3.deleteBucket();
        return s3.fetch(request);
      } });
      if (sent < at) { assert.deepEqual(result, { ok: true }); break; }
      await kept.recover(s3.fetch);
      assert.equal(kept.rows().length, 0, `${name}, deleted at ${at}`);
    }
  }
  const replies: [number, string | null][] = [[404, null], [404, 'NoSuchBucket'], [404, '<html><body>NoSuchBucket</body></html>'],
    [404, '<Error><Code>NoSuchKey</Code><Message>NoSuchBucket</Message></Error>'], [404, '<Error><Code>NoSuchUpload</Code></Error>'],
    [403, '<Error><Code>NoSuchBucket</Code></Error>'], [503, '<Error><Code>NoSuchBucket</Code></Error>']];
  for (const [status, body] of replies) {
    const { s3, kept } = await stranded({}, 2);
    // Every other request answers as if the probe were gone.
    await kept.recover(async request => new URL(request.url).searchParams.has('uploads') ? new Response(body, { status }) : new Response(null, { status: 404 }));
    assert.equal(kept.rows().length, 1, `${status} ${body}`);
    await kept.recover(s3.fetch);
    assert.deepEqual([contents(s3), kept.rows()], [contents(provider()), []]);
  }
});

test('a known outcome clears the record, a failed cleanup keeps it, and recovery retries until the provider confirms', async () => {
  for (const [options, reason] of [[{ anonymous: ['GetObject'] }, 'public_bucket'], [{ keys: keysWith('PutObject') }, 'read_key_writable'],
    [{ completeError: true }, 'multipart']] as const) {
    const s3 = provider(options as Partial<FakeS3Options>);
    const kept = journalIn(testDatabase(), kek);
    assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch, journal: kept.journal }), { ok: false, reason });
    // A 200 with an error document does not say whether the Complete was applied.
    assert.equal(kept.rows().length, reason === 'multipart' ? 1 : 0, reason);
    assert.deepEqual(contents(s3), contents(provider()), reason);
  }
  const s3 = provider({ anonymous: ['GetObject'] });
  const kept = journalIn(testDatabase(), kek);
  s3.fail('DeleteObject', 3);
  await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch, journal: kept.journal });
  assert.equal(s3.objects.size, 1);
  assert.equal(kept.rows().length, 1);
  await kept.recover(s3.fetch);
  assert.equal(kept.rows().length, 1, 'the provider refused the DELETE');
  await kept.recover(s3.fetch);
  assert.equal(s3.objects.size, 0);
  assert.equal(kept.rows().length, 0);
});

test('no probe is written unless its record is stored', async () => {
  const s3 = provider();
  const journal: LinkProbeJournal = { record: async () => { throw new Error('database unavailable'); }, clear: async () => assert.fail('nothing to clear') };
  await assert.rejects(checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch, journal }), /database unavailable/);
  assert.deepEqual(s3.calls.map(({ op }) => op), ['HeadBucket']);
});

test('a check that runs too long stops writing before recovery may start', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const s3 = provider();
  const kept = journalIn(testDatabase(), kek);
  let lastWrite = 0;
  await checkLinkLocation(fields, credentials, zones, { journal: kept.journal, fetch: async request => {
    if (request.method === 'PUT' || request.method === 'POST') lastWrite = Date.now();
    const response = await s3.fetch(request);
    t.mock.timers.setTime(Date.now() + 60_000);
    return response;
  } });
  assert.ok(s3.calls.length < 20 && lastWrite > 0);
  assert.ok(!s3.calls.some(({ op }) => op === 'CompleteMultipart'));
  assert.ok(lastWrite - 1_800_000_000_000 <= 5 * 60_000);
  assert.deepEqual(contents(s3), contents(provider()));
});

test('recovery refuses a damaged record', async () => {
  await assert.rejects(recoverLinkProbe({ fields, nonce: '', recoverAfter: 0 }, credentials.write, { fetch: async () => assert.fail('no request') }), /Invalid link probe/);
});
