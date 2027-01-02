import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixedNonce, type Fetcher } from '../../packages/link-storage/src/index.ts';
import { ALL_OPS, fakeS3, READ_OPS, type FakeS3Options, type S3Op } from '../../packages/link-storage/test/fake-s3.ts';
import { deployCheck } from './check.ts';

const READ = { accessKeyId: 'FAKEREADKEY0001', secretAccessKey: 'fake-read-secret-value-0001' };
const WRITE = { accessKeyId: 'FAKEWRITEKEY002', secretAccessKey: 'fake-write-secret-value-0002' };
const host = 's3.kofra-fixture.test';
const location = { endpoint: `https://${host}`, region: 'auto', bucket: 'links', prefix: 'links/', pathStyle: true };
const env = {
  LINK_LOCATIONS: JSON.stringify({ current: 'main', locations: { main: location } }),
  LINK_READ_CREDENTIALS: JSON.stringify({ main: READ }), LINK_WRITE_CREDENTIALS: JSON.stringify({ main: WRITE }),
};

type S3 = ReturnType<typeof fakeS3>;
const keysWith = (...extra: S3Op[]) => ({
  [READ.accessKeyId]: { secret: READ.secretAccessKey, ops: new Set<S3Op>([...READ_OPS, ...extra]) },
  [WRITE.accessKeyId]: { secret: WRITE.secretAccessKey, ops: new Set<S3Op>(ALL_OPS) },
});
const provider = (options: Partial<FakeS3Options> = {}) => fakeS3({ host, bucket: 'links', keys: keysWith(), ...options });
const providers: Record<string, Partial<FakeS3Options>> = {
  unversioned: {}, versioned: { versioning: true },
  'R2-like': { versionIdsOnly: true, listUploadAliases: true, anonymousRefusal: 400 },
  'read key can write': { versioning: true, keys: keysWith('PutObject') },
  'read key can delete': { versioning: true, keys: keysWith('DeleteObject') },
};
const contents = ({ objects, uploads, versions, markers }: S3) =>
  ({ objects: [...objects.keys()], uploads: [...uploads.keys()], versions: [...versions], markers: [...markers] });
const empty = contents(provider());
const isDirty = (s3: S3) => Object.values(contents(s3)).some(list => list.length > 0);

const callsOf = async (options: Partial<FakeS3Options>) => {
  const s3 = provider(options);
  await deployCheck(env, s3.fetch);
  return s3.calls;
};
const whereIs = (calls: S3['calls'], op: S3Op) => calls.findIndex(call => call.op === op) + 1;

/** Runs the check and kills it at request `at`: no reply arrives, nothing is sent afterwards and no `finally` runs. */
async function killedAt(at: number, applied: boolean, s3: { fetch: Fetcher }): Promise<boolean> {
  let sent = 0;
  let kill!: () => void;
  const killed = new Promise<true>(resolve => { kill = () => resolve(true); });
  return Promise.race([killed, deployCheck(env, async request => {
    if (++sent < at) return s3.fetch(request);
    if (sent === at && applied) await s3.fetch(request);
    kill();
    return new Promise<Response>(() => {});
  }).then(() => false)]);
}

for (const [name, options] of Object.entries(providers)) {
  test(`the run after a killed one removes what it left, whichever request it died at: ${name}`, async () => {
    const verdict = await deployCheck(env, provider(options).fetch);
    let dirty = 0;
    const stranded: string[] = [];
    for (const applied of [false, true]) {
      for (let at = 1; ; at++) {
        const s3 = provider(options);
        if (!await killedAt(at, applied, s3)) break;
        if (isDirty(s3)) dirty++;
        assert.deepEqual(await deployCheck(env, s3.fetch), verdict, `request ${at}, applied ${applied}`);
        if (isDirty(s3)) stranded.push(`request ${at}${applied ? ', applied' : ''}`);
      }
    }
    assert.ok(dirty > 3, 'some kills must leave a probe, or this test proves nothing');
    assert.deepEqual(stranded, [], `${stranded.length} of ${dirty} kills left a probe`);
  });
}

test('a cleanup that is itself killed at any request is finished by the next run', async () => {
  for (const options of [{}, { versioning: true }, providers['R2-like']]) {
    const calls = await callsOf(options);
    // One kill with an unfinished upload and one with a completed object: together they leave every kind of leftover.
    for (const op of ['UploadPart', 'CompleteMultipart'] as const) {
      const first = whereIs(calls, op);
      for (let second = 1; ; second++) {
        const s3 = provider(options);
        assert.ok(await killedAt(first, true, s3));
        assert.ok(isDirty(s3));
        assert.ok(await killedAt(second, true, s3));
        // Once the second run writes its own probe, its cleanup is over and the test above covers the rest.
        if (s3.calls.filter(call => call.op === 'PutObject' && call.signedBy === WRITE.accessKeyId).length > 1) {
          assert.ok(second > 4);
          break;
        }
        assert.deepEqual(await deployCheck(env, s3.fetch), { ok: true, lines: [{ location: 'main', result: 'ok' }] });
        assert.deepEqual(contents(s3), empty, `${op}, then request ${second}`);
      }
    }
  }
});

test('an abort at any request stops the check, removes the probe and starts no other location', async () => {
  const two = { ...env,
    LINK_LOCATIONS: JSON.stringify({ current: 'main', locations: { main: location, second: { ...location, prefix: 'second/' } } }),
    LINK_READ_CREDENTIALS: JSON.stringify({ main: READ, second: READ }), LINK_WRITE_CREDENTIALS: JSON.stringify({ main: WRITE, second: WRITE }) };
  for (const options of Object.values(providers).slice(0, 3)) {
    const calls = await callsOf(options);
    for (let at = 1; at < calls.length; at++) {
      const s3 = provider(options);
      const stop = new AbortController();
      let sent = 0;
      const result = await deployCheck(two, async request => {
        if (++sent === at) stop.abort();
        return s3.fetch(request);
      }, undefined, stop.signal);
      assert.deepEqual(result, { ok: false, lines: [{ location: 'main', result: 'interrupted' }] }, `request ${at}`);
      assert.deepEqual(contents(s3), empty, `request ${at}`);
      assert.ok(!s3.calls.some(call => call.key.startsWith('second/')));
    }
  }
});

test('an overlapping run cannot hide a public bucket by removing the probe', async () => {
  const s3 = provider({ anonymous: ['GetObject'] });
  let overlapped = false;
  const result = await deployCheck(env, async request => {
    if (!overlapped && !request.headers.has('authorization')) {
      overlapped = true;
      // The other run removes this probe and is killed at its own PUT, so the anonymous GET finds nothing.
      await new Promise<void>(resolve => {
        void deployCheck(env, other => {
          if (other.method !== 'PUT') return s3.fetch(other);
          resolve();
          return new Promise<Response>(() => {});
        });
      });
      assert.equal(s3.objects.size, 0);
    }
    return s3.fetch(request);
  });
  assert.ok(overlapped);
  assert.deepEqual(result, { ok: false, lines: [{ location: 'main', result: 'bucket' }] });
});

test('an overlapping run that puts its own probe back cannot hide a public bucket either', async () => {
  const s3 = provider({ anonymous: ['GetObject'] });
  let anonymous = 0;
  let otherPut!: Request;
  const result = await deployCheck(env, async request => {
    if (!request.headers.has('authorization') && ++anonymous === 1) {
      // The other run has removed this probe, so the anonymous GET finds nothing.
      otherPut = await new Promise<Request>(resolve => {
        void deployCheck(env, other => {
          if (other.method !== 'PUT') return s3.fetch(other);
          resolve(other);
          return new Promise<Response>(() => {});
        });
      });
      assert.equal(s3.objects.size, 0);
    } else if (anonymous === 2 && otherPut && !otherPut.bodyUsed) {
      // Its own probe lands under the same key before this run looks again. Only the content tells them apart.
      assert.equal((await s3.fetch(otherPut)).status, 200);
      assert.equal(s3.objects.size, 1);
    }
    return s3.fetch(request);
  });
  assert.ok(otherPut.bodyUsed);
  assert.deepEqual(result, { ok: false, lines: [{ location: 'main', result: 'bucket' }] });
});

test('a signal during the cleanup does not hide what the check had found', async () => {
  for (const [reason, options, found] of [
    ['public_bucket', { anonymous: ['GetObject'] }, (call: S3['calls'][number]) => call.signedBy === null],
    ['read_key_writable', { keys: keysWith('PutObject') }, (call: S3['calls'][number]) => call.op === 'PutObject' && call.signedBy === READ.accessKeyId],
  ] as const) {
    const calls = await callsOf(options as Partial<FakeS3Options>);
    const finding = calls.findIndex(found) + 1;
    assert.ok(finding > 0 && finding < calls.length, 'a cleanup must follow');
    for (let at = 1; at <= calls.length; at++) {
      const s3 = provider(options as Partial<FakeS3Options>);
      const stop = new AbortController();
      let sent = 0;
      const result = await deployCheck(env, request => {
        if (++sent === at) stop.abort();
        return s3.fetch(request);
      }, undefined, stop.signal);
      assert.deepEqual(result, { ok: false, lines: [{ location: 'main', result: at < finding ? 'interrupted' : reason }] }, `${reason}, request ${at}`);
      assert.deepEqual(contents(s3), empty);
    }
  }
});

test('the check does not pass while an earlier probe cannot be removed, and touches no other key', async () => {
  const s3 = provider();
  const others = ['links/customer-file', `links/link-probe-${'0'.repeat(24)}`];
  // Nothing but the removal looks at this object, so the rest of the check passes.
  const left = `links/link-probe-${await fixedNonce(location)}-r`;
  for (const key of [...others, left]) s3.objects.set(key, Uint8Array.of(1));
  const refuse: Fetcher = async request => request.method === 'DELETE' && request.url.endsWith('-r')
    && request.headers.get('authorization')?.includes(WRITE.accessKeyId) ? new Response(null, { status: 503 }) : s3.fetch(request);
  assert.deepEqual(await deployCheck(env, refuse), { ok: false, lines: [{ location: 'main', result: 'bucket' }] });
  assert.deepEqual([...s3.objects.keys()], [...others, left]);
  assert.deepEqual(await deployCheck(env, s3.fetch), { ok: true, lines: [{ location: 'main', result: 'ok' }] });
  assert.deepEqual([...s3.objects.keys()], others);
});

test('a Complete that was applied but answered 404 leaves nothing, also when a signal arrives during it', async () => {
  for (const options of Object.values(providers).slice(0, 3)) {
    for (const aborted of [false, true]) {
      const s3 = provider(options);
      const stop = new AbortController();
      s3.loseNextComplete(404);
      const result = await deployCheck(env, request => {
        if (aborted && request.method === 'POST' && new URL(request.url).searchParams.has('uploadId')) stop.abort();
        return s3.fetch(request);
      }, undefined, stop.signal);
      assert.deepEqual(result, { ok: false, lines: [{ location: 'main', result: 'multipart' }] });
      assert.ok(s3.calls.some(call => call.op === 'CompleteMultipart' && call.status === 404));
      assert.deepEqual(contents(s3), empty);
    }
  }
});

test('the check fails when its bucket is gone, whichever request finds out', async () => {
  for (const options of Object.values(providers).slice(0, 3)) {
    const calls = await callsOf(options);
    // The last request only confirms the probe's removal. On R2 it is a HEAD, whose 404 cannot name the bucket.
    for (let at = 1; at < calls.length; at++) {
      const s3 = provider(options);
      let sent = 0;
      const result = await deployCheck(env, request => {
        if (++sent === at) s3.deleteBucket();
        return s3.fetch(request);
      });
      assert.equal(result.ok, false, `deleted before request ${at}`);
    }
  }
});

test('a wrong NoSuchBucket to the first removal does not let the check pass over an earlier probe', async () => {
  const left = `links/link-probe-${await fixedNonce(location)}-r`;
  const missing = () => new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 });
  for (const always of [false, true]) {
    const s3 = provider();
    s3.objects.set(left, Uint8Array.of(1));
    let removals = 0;
    // Only a removal lists uploads while none is open; the check itself lists its own.
    const result = await deployCheck(env, async request => {
      const removal = request.method === 'GET' && new URL(request.url).searchParams.has('uploads') && s3.uploads.size === 0;
      return removal && (++removals === 1 || always) ? missing() : s3.fetch(request);
    });
    assert.equal(removals, always ? 3 : 2);
    assert.equal(result.ok, !always);
    assert.deepEqual(contents(s3), empty, 'the keys are tried even so');
  }
});

/** The fetch of the CLI process: hands each request to `bridge`, so the real CLI meets the fake provider. */
const preload = (bridge: string) => `data:text/javascript,${encodeURIComponent(`
  const send = globalThis.fetch;
  globalThis.fetch = async request => {
    const reply = await send(${JSON.stringify(bridge)}, { method: 'POST', body: await request.arrayBuffer(),
      headers: { 'x-request': JSON.stringify([request.url, request.method, [...request.headers]]) } });
    const [status, headers] = JSON.parse(reply.headers.get('x-response'));
    const body = await reply.arrayBuffer();
    return new Response(body.byteLength ? body : null, { status, headers });
  };`)}`;

/** Runs the real CLI. At provider call `op`, sends it `signal`; the provider applies that call either way. */
async function runCli(s3: S3, stop?: { op: S3Op; signal: NodeJS.Signals }) {
  let pending = stop;
  const server = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const [url, method, headers] = JSON.parse(incoming.headers['x-request'] as string) as [string, string, [string, string][]];
    const body = Buffer.concat(chunks);
    const response = await s3.fetch(new Request(url, { method, headers, body: body.length ? body : undefined }));
    if (pending && s3.calls.at(-1)?.op === pending.op) {
      child.kill(pending.signal);
      if (pending.signal === 'SIGKILL') return;
      pending = undefined;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    outgoing.setHeader('x-response', JSON.stringify([response.status, [...response.headers]]));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  })(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bridge = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const child = spawn(process.execPath, ['--import', preload(bridge), fileURLToPath(new URL('./cli.ts', import.meta.url))], {
    env: { PATH: process.env.PATH, ...env, LINK_BACKEND_CONFIG: fileURLToPath(new URL('./tsconfig.json', import.meta.url)) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  try {
    const [code, signal] = await once(child, 'close') as [number | null, NodeJS.Signals | null];
    return { code, signal, stdout };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('the real CLI removes its probe before it exits on SIGINT, SIGTERM or SIGHUP', { concurrency: 4 }, async t => {
  const runs: Promise<void>[] = [];
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    for (const op of ['PutObject', 'UploadPart', 'CompleteMultipart'] as const) {
      runs.push(t.test(`${signal} during ${op}`, async () => {
        const s3 = provider({ versioning: true });
        const run = await runCli(s3, { op, signal });
        assert.deepEqual(contents(s3), empty);
        assert.deepEqual(run, { code, signal: null, stdout: '{"location":"main","result":"interrupted"}\n' });
      }));
    }
  }
  await Promise.all(runs);
});

test('the real CLI removes what a SIGKILLed run left', async () => {
  for (const options of [{}, { versioning: true }]) {
    const s3 = provider(options);
    assert.equal((await runCli(s3, { op: 'UploadPart', signal: 'SIGKILL' })).signal, 'SIGKILL');
    assert.deepEqual([s3.objects.size, s3.uploads.size], [1, 1]);
    assert.deepEqual(await runCli(s3), { code: 0, signal: null, stdout: '{"location":"main","result":"ok"}\n' });
    assert.deepEqual(contents(s3), empty);
  }
});
