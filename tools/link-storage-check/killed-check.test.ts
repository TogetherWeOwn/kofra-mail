import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Fetcher } from '../../packages/link-storage/src/index.ts';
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

/** Runs the check and kills it at request `at`: no reply arrives, nothing is sent afterwards and no `finally` runs. */
async function killedAt(at: number, applied: boolean, s3: S3): Promise<boolean> {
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
  const server = createServer(async (incoming, outgoing) => {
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
  });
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

test('the real CLI removes its probe before it exits on SIGINT, SIGTERM or SIGHUP', async t => {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    for (const op of ['PutObject', 'UploadPart', 'CompleteMultipart'] as const) {
      await t.test(`${signal} during ${op}`, async () => {
        const s3 = provider({ versioning: true });
        const run = await runCli(s3, { op, signal });
        assert.deepEqual(contents(s3), empty);
        assert.deepEqual(run, { code, signal: null, stdout: '{"location":"main","result":"interrupted"}\n' });
      });
    }
  }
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
