import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { checkLinkLocation, linkEndpoint, locationFields, refusedZones, S3Credentials, type LinkLocationFields } from '../src/index.ts';
import { ALL_OPS, fakeS3, MULTIPART_OPS, READ_OPS, type FakeS3Options, type S3Op } from './fake-s3.ts';
import { LinkMultipart, matchesLinkIdentity } from '../src/multipart.ts';
import { objectUrl, s3Request } from '../src/s3.ts';

class NodeDigestStream extends WritableStream<ArrayBufferView> {
  readonly digest: Promise<ArrayBuffer>;
  constructor(algorithm: string) {
    if (algorithm !== 'SHA-256') throw new Error(`Unsupported digest ${algorithm}`);
    const hash = createHash('sha256');
    let done!: (value: ArrayBuffer) => void;
    let fail!: (reason: unknown) => void;
    super({
      write(chunk) { hash.update(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)); },
      close() { done(new Uint8Array(hash.digest()).buffer); },
      abort(reason) { fail(reason); },
    });
    this.digest = new Promise((resolve, reject) => { done = resolve; fail = reject; });
  }
}
if (!('DigestStream' in crypto)) Object.assign(crypto, { DigestStream: NodeDigestStream });
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const READ = { accessKeyId: 'FAKEREADKEY0001', secretAccessKey: 'fake-read-secret-value-0001' };
const WRITE = { accessKeyId: 'FAKEWRITEKEY002', secretAccessKey: 'fake-write-secret-value-0002' };
const host = 's3.storage-fixture.test';
const fields: LinkLocationFields = { endpoint: `https://${host}`, region: 'auto', bucket: 'links', prefix: 'riaklo/', pathStyle: true };
const credentials = { read: S3Credentials.from(READ)!, write: S3Credentials.from(WRITE)! };
const ownZones = ['mail-suite.test', 'content-fixture.test', 'kofra-fixture.test'];
const zones = refusedZones(ownZones);

function provider(overrides: Partial<FakeS3Options> = {}) {
  return fakeS3({
    host, bucket: 'links',
    keys: {
      [READ.accessKeyId]: { secret: READ.secretAccessKey, ops: new Set<S3Op>(READ_OPS) },
      [WRITE.accessKeyId]: { secret: WRITE.secretAccessKey, ops: new Set<S3Op>(ALL_OPS) },
    },
    ...overrides,
  });
}

test('a private bucket with both keys passes, signed, and leaves nothing behind', async () => {
  const s3 = provider();
  const signedContentTypes: string[] = [];
  assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: request => {
    if (new URL(request.url).searchParams.has('partNumber')) assert.equal(request.headers.has('content-type'), false);
    const signed = request.headers.get('authorization')?.match(/SignedHeaders=([^,]+)/)?.[1].split(';');
    if (signed?.includes('content-type')) signedContentTypes.push(request.headers.get('content-type')!);
    return s3.fetch(request);
  } }), { ok: true });
  assert.deepEqual(signedContentTypes, ['application/octet-stream', 'application/octet-stream', 'application/xml']);
  assert.deepEqual(s3.calls.map(({ op, signedBy, status }) => [op, signedBy, status]), [
    ['HeadBucket', WRITE.accessKeyId, 200], ['PutObject', WRITE.accessKeyId, 200], ['GetObject', READ.accessKeyId, 200],
    ['GetObject', WRITE.accessKeyId, 200], ['PutObject', READ.accessKeyId, 403], ['DeleteObject', READ.accessKeyId, 403], ['GetObject', null, 403], ['ListObjects', null, 403],
    ['CreateMultipart', WRITE.accessKeyId, 200], ['UploadPart', WRITE.accessKeyId, 200], ['ListParts', WRITE.accessKeyId, 200],
    ['CompleteMultipart', WRITE.accessKeyId, 200], ['DeleteObject', WRITE.accessKeyId, 204],
    ['CreateMultipart', WRITE.accessKeyId, 200], ['ListMultipartUploads', WRITE.accessKeyId, 200], ['AbortMultipart', WRITE.accessKeyId, 204],
    ['DeleteObject', WRITE.accessKeyId, 204],
  ]);
  assert.ok(s3.calls.every(({ op, key }) => op === 'HeadBucket' || op === 'ListObjects' || op === 'ListMultipartUploads' ? key === '' : key.startsWith('riaklo/link-probe-')));
  assert.equal(s3.objects.size, 0);
  assert.equal(s3.uploads.size, 0);
});

test('R2 version IDs fall back to ordinary cleanup after read-only DELETE is refused', async () => {
  const s3 = provider({ versionIdsOnly: true, anonymousRefusal: 400 });
  assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch }), { ok: true });
  assert.deepEqual(s3.calls.filter(({ op }) => op.startsWith('DeleteObject')).map(({ op, signedBy, status }) => [op, signedBy, status]),
    [['DeleteObject', READ.accessKeyId, 403], ['DeleteObjectVersion', READ.accessKeyId, 501],
      ['DeleteObjectVersion', WRITE.accessKeyId, 501], ['DeleteObject', WRITE.accessKeyId, 204],
      ['DeleteObjectVersion', WRITE.accessKeyId, 501], ['DeleteObject', WRITE.accessKeyId, 204]]);
  assert.equal(s3.objects.size, 0);
  assert.equal(s3.uploads.size, 0);
});

test('R2 probes are cleaned up when the read key can write', async () => {
  const s3 = provider({ versionIdsOnly: true, keys: {
    [READ.accessKeyId]: { secret: READ.secretAccessKey, ops: new Set<S3Op>([...READ_OPS, 'PutObject']) },
    [WRITE.accessKeyId]: { secret: WRITE.secretAccessKey, ops: new Set<S3Op>(ALL_OPS) },
  } });
  assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch }), { ok: false, reason: 'read_key_writable' });
  assert.equal(s3.calls.filter(({ op, status }) => op === 'DeleteObject' && status === 204).length, 2);
  assert.equal(s3.objects.size, 0);
});

test('R2 lists a usable alias for the exact multipart probe key', async () => {
  const s3 = provider({ listUploadAliases: true });
  const aborted: string[] = [];
  assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: async request => {
    const id = new URL(request.url).searchParams.get('uploadId');
    if (request.method === 'DELETE' && id) aborted.push(id);
    return s3.fetch(request);
  } }), { ok: true });
  assert.deepEqual(aborted, ['listed-upload-2']);
  assert.equal(s3.uploads.size, 0);
});

test('a different 501 error does not permit an unversioned delete', async () => {
  const s3 = provider({ versioning: true });
  let replaced = false;
  const result = await checkLinkLocation(fields, credentials, zones, { fetch: async request => {
    if (!replaced && request.method === 'DELETE' && new URL(request.url).searchParams.has('versionId')) {
      replaced = true;
      return new Response('<Error><Code>InternalError</Code></Error>', { status: 501 });
    }
    return s3.fetch(request);
  } });
  assert.deepEqual(result, { ok: false, reason: 'bucket' });
  assert.deepEqual(s3.versions, []);
  assert.equal(s3.calls.filter(({ op, signedBy }) => op === 'DeleteObject' && signedBy === WRITE.accessKeyId).length, 0);
});

test('a location with versions on HEAD never falls back to an ordinary probe DELETE', async () => {
  const s3 = provider({ versioning: true });
  const result = await checkLinkLocation(fields, credentials, zones, { fetch: request => {
    if (request.method === 'DELETE' && new URL(request.url).searchParams.has('versionId') &&
        request.headers.get('authorization')?.includes(`Credential=${WRITE.accessKeyId}/`)) {
      return Promise.resolve(new Response('<Error><Code>NotImplemented</Code></Error>', { status: 501 }));
    }
    return s3.fetch(request);
  } });
  assert.deepEqual(result, { ok: false, reason: 'multipart' });
  assert.equal(s3.markers.length, 0);
  assert.equal(s3.calls.filter(({ op, signedBy }) => op === 'DeleteObject' && signedBy === WRITE.accessKeyId).length, 0);
});

test('retirement refuses a versioned object including one hidden by a delete marker', async t => {
  for (const hidden of [false, true]) {
    await t.test(hidden ? 'hidden by a marker' : 'visible', async () => {
      const s3 = provider({ versioning: true });
      const key = 'riaklo/versioned-object';
      const url = objectUrl(fields, key);
      const put = await s3Request(s3.fetch, fields, credentials.write, url,
        { method: 'PUT', body: Uint8Array.of(1), timeoutMs: 1000 });
      assert.equal(put.status, 200);
      const version = put.headers.get('x-amz-version-id');
      assert.ok(version);
      if (hidden) {
        assert.equal((await s3Request(s3.fetch, fields, credentials.write, url, { method: 'DELETE', timeoutMs: 1000 })).status, 204);
      }
      const multipart = new LinkMultipart(fields, credentials.write, key, request =>
        request.method === 'DELETE' && new URL(request.url).searchParams.has('versionId')
          ? Promise.resolve(new Response('<Error><Code>NotImplemented</Code></Error>', { status: 501 }))
          : s3.fetch(request));
      await assert.rejects(multipart.delete(version), /Unexpected link storage response/);
      assert.equal(s3.versions.length, 1);
      assert.equal(s3.markers.length, hidden ? 1 : 0);
      assert.equal(s3.calls.filter(({ op }) => op === 'DeleteObject').length, hidden ? 1 : 0);
    });
  }
});

test('version fallback requires HEAD to confirm the ordinary DELETE removed the object', async () => {
  const s3 = provider({ versionIdsOnly: true });
  const key = 'riaklo/undeleted-object';
  const put = await s3Request(s3.fetch, fields, credentials.write, objectUrl(fields, key),
    { method: 'PUT', body: Uint8Array.of(1), timeoutMs: 1000 });
  const version = put.headers.get('x-amz-version-id');
  assert.ok(version);
  const multipart = new LinkMultipart(fields, credentials.write, key, request =>
    request.method === 'DELETE' && !new URL(request.url).search
      ? Promise.resolve(new Response(null, { status: 204 }))
      : s3.fetch(request));
  await assert.rejects(multipart.delete(version), /Unexpected link storage response/);
  assert.equal(s3.objects.size, 1);
});

test('a multipart save probe recognizes the XML-encoded apostrophe in its own key', async () => {
  const s3 = provider();
  assert.deepEqual(await checkLinkLocation({ ...fields, prefix: "team's/" }, credentials, zones, {
    fetch: async request => {
      const response = await s3.fetch(request);
      const url = new URL(request.url);
      return url.searchParams.has('uploads') && request.method === 'GET' ?
        new Response((await response.text()).replaceAll("team's/", 'team&apos;s/'), { status: response.status, headers: response.headers }) : response;
    },
  }), { ok: true });
});

test('multipart completion reuses the same ETag across XML quote spellings', async () => {
  for (const quote of ['"', '&quot;', '&#34;', '&#x22;']) {
    let complete = '';
    const multipart = new LinkMultipart(fields, credentials.write, 'riaklo/object', async request => {
      if (request.method === 'GET') return new Response(`<ListPartsResult><Part><PartNumber>1</PartNumber><Size>1</Size><ETag>${quote}example${quote}</ETag></Part></ListPartsResult>`);
      complete = await request.text();
      return new Response('<CompleteMultipartUploadResult><ETag>"example"</ETag></CompleteMultipartUploadResult>');
    });
    await multipart.complete('upload', (await multipart.parts('upload'))!);
    assert.match(complete, /<ETag>"example"<\/ETag>/);
  }
});

test('an object lists only its own multipart sessions, never another key under the same prefix', async () => {
  const multipart = new LinkMultipart(fields, credentials.write, 'riaklo/object', async () => new Response('<ListMultipartUploadsResult>'
    + '<Upload><Key>riaklo/object</Key><UploadId>own</UploadId></Upload><Upload><Key>riaklo/object-2</Key><UploadId>other</UploadId></Upload>'
    + '<IsTruncated>false</IsTruncated></ListMultipartUploadsResult>'));
  assert.deepEqual(await multipart.sessions(), { ids: ['own'], truncated: false });
});

test('a streamed part can finish after a simulated minute without exceeding its upload lease', async t => {
  const existing = Object.getOwnPropertyDescriptor(globalThis, 'FixedLengthStream');
  Object.defineProperty(globalThis, 'FixedLengthStream', { configurable: true, value: class extends TransformStream { constructor() { super(); } } });
  t.after(() => existing ? Object.defineProperty(globalThis, 'FixedLengthStream', existing) : Reflect.deleteProperty(globalThis, 'FixedLengthStream'));
  let deadline = 0;
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { deadline = ms; return timeout.signal; });
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; controller.enqueue(Uint8Array.of(17)); } });
  const multipart = new LinkMultipart(fields, credentials.write, 'riaklo/slow-part', async request => {
    const reader = request.body!.getReader();
    assert.deepEqual((await reader.read()).value, Uint8Array.of(17));
    if (deadline <= 61_000) timeout.abort(new Error('streamed part timed out after one minute'));
    assert.ok(deadline < 300_000, 'the provider deadline must precede the upload lease');
    stream.enqueue(Uint8Array.of(23));
    stream.close();
    request.signal.throwIfAborted();
    assert.deepEqual((await reader.read()).value, Uint8Array.of(23));
    assert.equal((await reader.read()).done, true);
    return new Response(null, { status: 200, headers: { etag: '"part-1"' } });
  });
  assert.deepEqual(await multipart.part('upload', 1, body, 2), { etag: 'part-1', sha256: sha256(Uint8Array.of(17, 23)) });
});

test('part and complete reject missing ETags, and verifyParts checks multi-part digests and identity', async () => {
  const existing = Object.getOwnPropertyDescriptor(globalThis, 'FixedLengthStream');
  Object.defineProperty(globalThis, 'FixedLengthStream', { configurable: true, value: class extends TransformStream { constructor() { super(); } } });
  try {
    const missingPartEtag = new LinkMultipart(fields, credentials.write, 'riaklo/no-etag', async () => new Response(null, { status: 200 }));
    await assert.rejects(missingPartEtag.part('upload', 1, new Blob([Uint8Array.of(1)]).stream(), 1), /Unexpected link storage response/);

    const missingCompleteEtag = new LinkMultipart(fields, credentials.write, 'riaklo/no-etag', async () =>
      new Response('<CompleteMultipartUploadResult><Key>riaklo/no-etag</Key></CompleteMultipartUploadResult>'));
    await assert.rejects(missingCompleteEtag.complete('upload', [{ number: 1, etag: '"a"' }]), /Unexpected link storage response/);

    const first = Uint8Array.of(1, 2, 3), second = Uint8Array.of(4, 5);
    const whole = Uint8Array.of(1, 2, 3, 4, 5);
    const parts = [{ size: first.byteLength, sha256: sha256(first) }, { size: second.byteLength, sha256: sha256(second) }];
    const saved = { etag: sha256(whole), version: 'v1' };
    const answer = (response: Response) => new LinkMultipart(fields, credentials.write, 'riaklo/verify', async () => response).verifyParts(saved, parts);
    const okHeaders = (extra: Record<string, string> = {}) => ({ etag: `"${saved.etag}"`, 'content-length': String(whole.byteLength), 'x-amz-version-id': 'v1', ...extra });
    const chunked = (bytes: Uint8Array, step: number) => new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.byteLength; i += step) controller.enqueue(bytes.slice(i, i + step));
        controller.close();
      },
    });
    assert.deepEqual(await answer(new Response(chunked(whole, 2), { status: 200, headers: okHeaders() })), saved);
    assert.equal(await answer(new Response(Uint8Array.of(1, 2, 3, 4, 9), { status: 200, headers: okHeaders() })), 'mismatch');
    assert.equal(await answer(new Response(null, { status: 412 })), null);
    assert.equal(await answer(new Response(whole, { status: 200, headers: { 'content-length': String(whole.byteLength) } })), null);
    assert.equal(await answer(new Response(whole, { status: 200, headers: okHeaders({ 'x-amz-version-id': 'v2' }) })), null);
  } finally {
    if (existing) Object.defineProperty(globalThis, 'FixedLengthStream', existing);
    else Reflect.deleteProperty(globalThis, 'FixedLengthStream');
  }
});

test('an upload saved without a version matches the null version of the same ETag and nothing else', () => {
  const cases: [saved: [string | null, string | null], actual: [string | null, string | null], expected: boolean][] = [
    [['a', null], ['a', null], true],
    [['a', null], ['a', 'null'], true],
    [['a', null], ['b', 'null'], false],
    [['a', null], [null, 'null'], false],
    [['a', null], ['a', 'v1'], false],
    [['a', null], ['a', ''], false],
    [['a', 'null'], ['a', 'null'], true],
    [['a', 'null'], ['a', 'v1'], false],
    [['a', 'v1'], ['a', 'v1'], true],
    [['a', 'v1'], ['a', null], true],
    [['a', 'v1'], ['a', 'null'], false],
    [['a', 'v1'], ['a', 'v2'], false],
    [[null, null], ['a', 'null'], false],
    [[null, null], [null, null], false],
    [[null, 'v1'], ['a', 'v1'], true],
    [[null, 'v1'], ['a', 'null'], false],
  ];
  for (const [saved, actual, expected] of cases) {
    assert.equal(matchesLinkIdentity({ etag: saved[0], version: saved[1] }, { etag: actual[0], version: actual[1] }), expected,
      JSON.stringify({ saved, actual }));
  }
});

test('in a versioned bucket every probe version is deleted, not hidden behind a delete marker', async () => {
  const s3 = provider({ versioning: true });
  assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch }), { ok: true });
  assert.deepEqual(s3.versions, []);
  assert.deepEqual(s3.markers, []);
  assert.equal(s3.objects.size, 0);
  assert.deepEqual(s3.calls.filter(({ signedBy, op }) => signedBy === READ.accessKeyId && op !== 'GetObject').map(({ op, status }) => [op, status]),
    [['PutObject', 403], ['DeleteObject', 403], ['DeleteObjectVersion', 403]]);
  assert.ok(s3.calls.filter(({ op }) => op === 'DeleteObjectVersion').length >= 2);
  const keys = { [READ.accessKeyId]: { secret: READ.secretAccessKey, ops: new Set<S3Op>(READ_OPS) },
    [WRITE.accessKeyId]: { secret: WRITE.secretAccessKey, ops: new Set<S3Op>(ALL_OPS.filter(op => op !== 'DeleteObjectVersion')) } };
  const limited = provider({ versioning: true, keys });
  assert.equal((await checkLinkLocation(fields, credentials, zones, { fetch: limited.fetch })).ok, false);
});

test('a read key that may write or delete, or is the write key, fails the check', async (t) => {
  for (const extra of ['PutObject', 'DeleteObject', 'DeleteObjectVersion'] as S3Op[]) {
    await t.test(extra, async () => {
      const keys = { [READ.accessKeyId]: { secret: READ.secretAccessKey, ops: new Set<S3Op>([...READ_OPS, extra]) },
        [WRITE.accessKeyId]: { secret: WRITE.secretAccessKey, ops: new Set<S3Op>(ALL_OPS) } };
      for (const versioning of extra === 'DeleteObjectVersion' ? [true] : [false, true]) {
        const s3 = provider({ versioning, keys });
        assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch }), { ok: false, reason: 'read_key_writable' },
          `${extra} versioning=${versioning}`);
        assert.equal(s3.objects.size, 0);
        assert.deepEqual([s3.versions, s3.markers], [[], []]);
      }
    });
  }
  let sent = 0;
  const same = { read: credentials.write, write: credentials.write };
  assert.deepEqual(await checkLinkLocation(fields, same, zones, { fetch: async (r) => { sent++; return provider().fetch(r); } }),
    { ok: false, reason: 'read_key_writable' });
  assert.equal(sent, 0);
});

test('a virtual-hosted bucket is addressed under the endpoint', async () => {
  const s3 = provider({ pathStyle: false });
  assert.deepEqual(await checkLinkLocation({ ...fields, pathStyle: false }, credentials, zones, { fetch: s3.fetch }), { ok: true });
});

test('a public bucket fails the save check', async (t) => {
  for (const anonymous of [['GetObject'], ['ListObjects'], ['GetObject', 'ListObjects']] as S3Op[][]) {
    await t.test(anonymous.join('+'), async () => {
      const s3 = provider({ anonymous });
      assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch }), { ok: false, reason: 'public_bucket' });
      assert.equal(s3.objects.size, 0);
    });
  }
});

test('an endpoint that refuses unsigned requests with 400 (as R2 does) is private, and only a 2xx is public', async () => {
  const r2 = provider({ anonymousRefusal: 400 });
  assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: r2.fetch }), { ok: true });
  assert.deepEqual(r2.calls.filter(({ signedBy }) => signedBy === null).map(({ op, status }) => [op, status]),
    [['GetObject', 400], ['ListObjects', 400]]);
  for (const status of [404, 401, 403, 451]) {
    assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: provider({ anonymousRefusal: status }).fetch }), { ok: true }, String(status));
  }
  for (const status of [503, 408, 429]) {
    const broken = provider({ anonymousRefusal: status });
    assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: broken.fetch }), { ok: false, reason: 'bucket' }, String(status));
    assert.equal(broken.objects.size, 0);
  }
});

test('a write key that cannot read objects fails with auth', async () => {
  const keys = { [READ.accessKeyId]: { secret: READ.secretAccessKey, ops: new Set<S3Op>(READ_OPS) },
    [WRITE.accessKeyId]: { secret: WRITE.secretAccessKey, ops: new Set<S3Op>(ALL_OPS.filter(op => op !== 'GetObject')) } };
  const s3 = provider({ keys });
  assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch }), { ok: false, reason: 'auth' });
  assert.equal(s3.objects.size, 0);
});

test('refused hosts are refused before any request', async (t) => {
  const refused = [
    'http://s3.storage-fixture.test', 'https://localhost', 'https://storage.localhost', 'https://minio.internal', 'https://nas.local',
    'https://1.0.0.127.in-addr.arpa', 'https://kofra-acct.workers.dev', 'https://127.0.0.1', 'https://2130706433', 'https://0x7f000001',
    'https://[::1]', 'https://[fd00::1]', 'https://10.0.0.1', 'https://s3.storage-fixture.test:8443', 'https://s3.storage-fixture.test:443x',
    'https://user@s3.storage-fixture.test', 'https://:@s3.storage-fixture.test', 'https://s3.storage-fixture.test/bucket',
    'https://s3.storage-fixture.test/?x=1', 'https://s3.storage-fixture.test/#f', 'https://s3.storage-fixture.test.', 'https://single',
    'https://mail-suite.test', 'https://s3.mail-suite.test', 'https://content-fixture.test', 'https://S3.KOFRA-FIXTURE.TEST',
    ' https://s3.storage-fixture.test', 'https://s3.storage-fixture.test\\', 'https://s3.storage-fixture\t.test', `https://${'a'.repeat(600)}.test`,
  ];
  for (const endpoint of refused) {
    await t.test(endpoint.slice(0, 60), async () => {
      const s3 = provider();
      let sent = 0;
      const result = await checkLinkLocation({ ...fields, endpoint }, credentials, zones, { fetch: async (r) => { sent++; return s3.fetch(r); } });
      assert.deepEqual(result, { ok: false, reason: 'endpoint' });
      assert.equal(sent, 0);
    });
  }
  const nested = locationFields({ ...fields, endpoint: 'https://kofra-suite.test', bucket: 'mail', pathStyle: false }, refusedZones(['mail.kofra-suite.test']));
  assert.deepEqual(nested, { ok: false, field: '/endpoint', reason: 'endpoint' });
  assert.equal(refusedZones(['not a zone']), undefined);
  assert.equal(linkEndpoint(`https://${host}`, refusedZones(['not a zone'])), undefined);
  assert.deepEqual(await checkLinkLocation(fields, credentials, undefined, { fetch: provider().fetch }), { ok: false, reason: 'endpoint' });
  assert.equal(linkEndpoint(`https://${host}:443`, zones), `https://${host}`);
});

test('a 3xx is an error and is never followed', async (t) => {
  for (const status of [301, 302, 303, 307, 308]) {
    await t.test(String(status), async () => {
      let sent = 0;
      const s3 = provider({ redirect: status });
      const result = await checkLinkLocation(fields, credentials, zones, { fetch: async (request) => {
        sent++;
        assert.equal(request.redirect, 'manual');
        return s3.fetch(request);
      } });
      assert.deepEqual(result, { ok: false, reason: 'redirect' });
      assert.equal(sent, 1);
    });
  }
});

test('a missing multipart permission fails the save check with a fixed code', async (t) => {
  for (const missing of MULTIPART_OPS) {
    await t.test(missing, async () => {
      const write = { secret: WRITE.secretAccessKey, ops: new Set<S3Op>(ALL_OPS.filter(op => op !== missing)) };
      const limited = provider({ keys: { [READ.accessKeyId]: { secret: READ.secretAccessKey, ops: new Set<S3Op>(READ_OPS) }, [WRITE.accessKeyId]: write } });
      assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: limited.fetch }), { ok: false, reason: 'multipart' });
      assert.equal(limited.objects.size, 0);
    });
  }
  await t.test('a 200 error document to Complete', async () => {
    const s3 = provider({ completeError: true });
    assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: s3.fetch }), { ok: false, reason: 'multipart' });
    assert.equal(s3.uploads.size, 0);
  });
});

test('credential, bucket and network failures have their own codes', async () => {
  const wrongSecret = { ...credentials, write: S3Credentials.from({ ...WRITE, secretAccessKey: 'not-the-fake-secret' })! };
  assert.deepEqual(await checkLinkLocation(fields, wrongSecret, zones, { fetch: provider().fetch }), { ok: false, reason: 'auth' });
  const readless = provider({ keys: { [READ.accessKeyId]: { secret: READ.secretAccessKey, ops: new Set() },
    [WRITE.accessKeyId]: { secret: WRITE.secretAccessKey, ops: new Set(ALL_OPS) } } });
  assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: readless.fetch }), { ok: false, reason: 'auth' });
  assert.equal(readless.objects.size, 0);
  assert.deepEqual(await checkLinkLocation({ ...fields, bucket: 'other-bucket' }, credentials, zones, { fetch: provider().fetch }),
    { ok: false, reason: 'bucket' });
  assert.deepEqual(await checkLinkLocation(fields, credentials, zones, { fetch: async () => { throw new TypeError('connect failed'); } }),
    { ok: false, reason: 'network' });
});

test('no credential reaches a log line, an answer, a thrown error or an anonymous request', async (t) => {
  const lines: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  }
  const seen: string[] = [];
  const answers: unknown[] = [];
  const cases: Partial<FakeS3Options>[] = [{}, { anonymous: ['GetObject'] }, { redirect: 302 }, { completeError: true }];
  for (const overrides of cases) {
    const s3 = provider(overrides);
    answers.push(await checkLinkLocation(fields, credentials, zones, { fetch: async (request) => {
      if (!request.headers.has('authorization')) seen.push([...request.headers].join());
      seen.push(request.url);
      return s3.fetch(request);
    } }));
  }
  answers.push(await checkLinkLocation(fields, credentials, zones, { fetch: async () => { throw new Error(`boom ${WRITE.secretAccessKey}`); } }));
  const text = JSON.stringify([answers, lines, seen, credentials, String(credentials.read)]);
  for (const secret of [READ.secretAccessKey, WRITE.secretAccessKey, READ.accessKeyId, WRITE.accessKeyId]) assert.ok(!text.includes(secret));
  assert.deepEqual(lines, []);
});

test('ambiguous multipart completion cleans up the completed probe without leaving delete markers', async () => {
  for (const versioning of [false, true]) {
    const s3 = provider({ versioning });
    let dropped = false;
    const result = await checkLinkLocation(fields, credentials, zones, {
      fetch: async (request) => {
        const res = await s3.fetch(request);
        const url = new URL(request.url);
        if (!dropped && request.method === 'POST' && url.searchParams.has('uploadId') && !url.searchParams.has('uploads')) {
          dropped = true;
          throw new TypeError('connection reset after CompleteMultipartUpload committed');
        }
        return res;
      },
    });
    assert.deepEqual(result, { ok: false, reason: 'network' }, `versioning=${versioning}`);
    assert.equal(s3.objects.size, 0, `versioning=${versioning} must delete completed probe`);
    assert.equal(s3.uploads.size, 0, `versioning=${versioning} must leave no open uploads`);
    assert.deepEqual(s3.versions, [], `versioning=${versioning} must delete every probe version`);
    assert.deepEqual(s3.markers, [], `versioning=${versioning} must leave zero delete markers`);
  }
});

test('the check reasons are the contract\'s fixed reasons', async () => {
  const { STORAGE_CHECK_REASONS } = await import('../../../contracts/mail-api/src/errors.ts');
  const { LINK_CHECK_REASONS } = await import('../src/check.ts');
  assert.deepEqual([...LINK_CHECK_REASONS], [...STORAGE_CHECK_REASONS]);
});
