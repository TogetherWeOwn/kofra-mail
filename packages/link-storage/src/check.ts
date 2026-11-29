// The save-time check (workspace override) and deploy-time check (deployment
// config) of a link storage location (docs/m3-outbound-plan.md, M3-15a).
//
// In order: the endpoint rules; HeadBucket; a 1-byte probe put and get; an
// anonymous GET and an anonymous list of the probe, both of which must be
// refused; a probe multipart (create, part, ListParts, complete, delete); a
// second multipart that is created and aborted; then the probe delete. The read
// key must read the probe but be refused a write and a delete. Probes are
// deleted by version id where the provider supports it. The
// answer is one fixed reason code. Provider bodies, headers and statuses are
// never returned or logged.

import type { S3Credentials } from './credentials.ts';
import { locationFields, type LinkLocationFields } from './location.ts';
import { boundedText, bucketUrl, discard, objectUrl, s3Request, type Fetcher } from './s3.ts';
import { xmlText } from './xml-text.ts';

export const LINK_CHECK_REASONS = ['endpoint', 'redirect', 'public_bucket', 'read_key_writable', 'auth', 'bucket', 'multipart', 'network'] as const;
export type LinkCheckReason = (typeof LINK_CHECK_REASONS)[number];
export type LinkCheckResult = { ok: true } | { ok: false; reason: LinkCheckReason };

export interface LinkCheckOptions {
  /** Defaults to the global `fetch`. */
  fetch?: Fetcher;
  /** Per request; default 10 s. */
  timeoutMs?: number;
}

class CheckFailure extends Error {
  readonly reason: LinkCheckReason;
  constructor(reason: LinkCheckReason) { super(reason); this.reason = reason; }
}

const PROBE_BYTES = 'k';
const uploadIdPattern = /<UploadId>([A-Za-z0-9._~+/=-]{1,1024})<\/UploadId>/;
const idPattern = /^[A-Za-z0-9._~+/=-]{1,1024}$/;
const notImplemented = /^\s*(?:<\?xml[^>]*\?>\s*)?<Error>\s*<Code>NotImplemented<\/Code>[\s\S]*<\/Error>\s*$/;

/**
 * Runs the check for `fields` with the read-only and read-write credentials.
 * `zones` are the refused zones for this caller (the override refuses our own
 * domains; the operator's deployment config refuses only the required zones).
 */
export async function checkLinkLocation(fields: LinkLocationFields, credentials: { read: S3Credentials; write: S3Credentials },
  zones: readonly string[] | undefined, options: LinkCheckOptions = {}): Promise<LinkCheckResult> {
  // The endpoint rules run again here, so nothing is ever sent to a refused host.
  const valid = locationFields(fields, zones);
  if (!valid.ok) return { ok: false, reason: 'endpoint' };
  const location = valid.fields;
  const fetcher: Fetcher = options.fetch ?? (request => fetch(request));
  const timeoutMs = options.timeoutMs ?? 10_000;
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');
  const probeKey = `${location.prefix}link-probe-${nonce}`;
  const multipartKey = `${location.prefix}link-probe-${nonce}-mp`;
  const cleanup: (() => Promise<unknown>)[] = [];

  const call = async (as: S3Credentials | undefined, method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE', url: URL,
    body?: string | Uint8Array<ArrayBuffer>, headers?: Record<string, string>): Promise<Response> => {
    let response: Response;
    try {
      response = await s3Request(fetcher, location, as, url, { method, body, headers, timeoutMs });
    } catch {
      throw new CheckFailure('network');
    }
    if (response.status >= 300 && response.status < 400) {
      discard(response);
      throw new CheckFailure('redirect');
    }
    return response;
  };
  // Expects one of `ok`; a 401 or 403 is `denied`; anything else is `other`.
  const expect = (response: Response, ok: number[], denied: LinkCheckReason, other: LinkCheckReason): Response => {
    if (ok.includes(response.status)) return response;
    discard(response);
    throw new CheckFailure(response.status === 401 || response.status === 403 ? denied : other);
  };
  const objectAt = (key: string, query = '') => {
    const url = objectUrl(location, key);
    url.search = query;
    return url;
  };

  // In a versioned bucket a plain DELETE only adds a delete marker, so each probe
  // is deleted by the version id its write returned (if the provider returned one).
  const versionOf = (response: Response) => {
    const id = response.headers.get('x-amz-version-id');
    return id && idPattern.test(id) ? id : undefined;
  };
  const removal = (key: string, versionId: string | undefined) =>
    objectAt(key, versionId === undefined ? '' : new URLSearchParams({ versionId }).toString());
  const versionDeleteUnsupported = async (response: Response) =>
    response.status === 501 && notImplemented.test(await boundedText(response, 4096) ?? '');
  const deleteProbe = async (key: string, versionId: string | undefined) => {
    const response = await call(credentials.write, 'DELETE', removal(key, versionId));
    // R2 returns version IDs even though it only supports ordinary deletes.
    return versionId !== undefined && await versionDeleteUnsupported(response)
      ? call(credentials.write, 'DELETE', objectAt(key))
      : response;
  };

  try {
    // A read-only key must not be the write key.
    if (credentials.read.reveal().accessKeyId === credentials.write.reveal().accessKeyId) throw new CheckFailure('read_key_writable');
    const bucket = bucketUrl(location);
    discard(expect(await call(credentials.write, 'HEAD', bucket), [200], 'auth', 'bucket'));

    const put = expect(await call(credentials.write, 'PUT', objectAt(probeKey), PROBE_BYTES,
      { 'content-type': 'application/octet-stream' }), [200], 'auth', 'bucket');
    discard(put);
    const probeVersion = versionOf(put);
    cleanup.push(() => deleteProbe(probeKey, probeVersion).then(discard));
    const got = expect(await call(credentials.read, 'GET', objectAt(probeKey)), [200], 'auth', 'bucket');
    if (await boundedText(got, 1024) !== PROBE_BYTES) throw new CheckFailure('bucket');
    // The write key reads objects too (an upload's Complete is confirmed by HEAD): a denied HEAD is `auth`.
    discard(expect(await call(credentials.write, 'HEAD', objectAt(probeKey)), [200], 'auth', 'bucket'));

    // The read key is read-only: it may neither write nor delete.
    const readKey = `${probeKey}-r`;
    const readPut = await call(credentials.read, 'PUT', objectAt(readKey), PROBE_BYTES, { 'content-type': 'application/octet-stream' });
    discard(readPut);
    if (readPut.ok) {
      const written = versionOf(readPut);
      cleanup.push(() => deleteProbe(readKey, written).then(discard));
      throw new CheckFailure('read_key_writable');
    }
    if (readPut.status !== 401 && readPut.status !== 403) throw new CheckFailure('bucket');
    // An ordinary DELETE (of a key that does not exist) and, in a versioned bucket, a version
    // DELETE of the probe: S3 grants the two separately, and either could hide or remove link files.
    const readDeletes = [objectAt(readKey), ...(probeVersion === undefined ? [] : [removal(probeKey, probeVersion)])];
    for (const url of readDeletes) {
      const readDelete = await call(credentials.read, 'DELETE', url);
      if (readDelete.ok) {
        const marker = versionOf(readDelete);
        discard(readDelete);
        if (url.search === '' && marker !== undefined) cleanup.push(() => deleteProbe(readKey, marker).then(discard));
        throw new CheckFailure('read_key_writable');
      }
      // Reaching the versioned request means the ordinary DELETE was denied.
      if (url.search !== '' && await versionDeleteUnsupported(readDelete)) continue;
      discard(readDelete);
      if (readDelete.status !== 401 && readDelete.status !== 403) throw new CheckFailure('bucket');
    }

    // The bucket must be private: an anonymous read and an anonymous list of the probe are both refused.
    // This sees only the probe key; a policy that opens other keys or prefixes cannot be detected here.
    // Only a 2xx can return bytes or a listing; any 4xx is a refusal (R2's S3 endpoint answers
    // 400 to unsigned requests); anything else is unexpected. A 3xx is already `redirect`.
    const refusedAnonymously = (response: Response) => {
      discard(response);
      if (response.ok) throw new CheckFailure('public_bucket');
      // A timeout or rate limit says nothing about authorization.
      if (response.status === 408 || response.status === 429) throw new CheckFailure('bucket');
      if (response.status < 400 || response.status >= 500) throw new CheckFailure('bucket');
    };
    refusedAnonymously(await call(undefined, 'GET', objectAt(probeKey)));
    const list = new URL(bucket);
    list.search = new URLSearchParams({ 'list-type': '2', prefix: probeKey }).toString();
    refusedAnonymously(await call(undefined, 'GET', list));

    // A probe multipart upload, completed and deleted.
    const created = expect(await call(credentials.write, 'POST', objectAt(multipartKey, 'uploads')), [200], 'multipart', 'multipart');
    const uploadId = uploadIdPattern.exec(await boundedText(created) ?? '')?.[1];
    if (!uploadId) throw new CheckFailure('multipart');
    let completed: { versionId: string | undefined } | undefined;
    cleanup.push(() => completed ? deleteProbe(multipartKey, completed.versionId).then(discard)
      : call(credentials.write, 'DELETE', objectAt(multipartKey, new URLSearchParams({ uploadId }).toString())).then(discard));
    // A string body makes fetch add a Content-Type after signing.
    const part = expect(await call(credentials.write, 'PUT', objectAt(multipartKey, new URLSearchParams({ partNumber: '1', uploadId }).toString()),
      Uint8Array.of(PROBE_BYTES.charCodeAt(0))), [200], 'multipart', 'multipart');
    discard(part);
    const etag = part.headers.get('etag');
    if (!etag || !/^"?[\x21\x23-\x7e]{1,128}"?$/.test(etag)) throw new CheckFailure('multipart');
    const parts = expect(await call(credentials.write, 'GET', objectAt(multipartKey, new URLSearchParams({ uploadId }).toString())),
      [200], 'multipart', 'multipart');
    if (!/<PartNumber>1<\/PartNumber>/.test(await boundedText(parts) ?? '')) throw new CheckFailure('multipart');
    const completion = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag.replace(/[<>&]/g, '')}</ETag></Part></CompleteMultipartUpload>`;
    const complete = expect(await call(credentials.write, 'POST', objectAt(multipartKey, new URLSearchParams({ uploadId }).toString()),
      completion, { 'content-type': 'application/xml' }), [200], 'multipart', 'multipart');
    const completeVersion = versionOf(complete);
    // S3 can answer 200 with an error document to a Complete.
    const result = await boundedText(complete);
    if (!result || !result.includes('<CompleteMultipartUploadResult') || result.includes('<Error>')) throw new CheckFailure('multipart');
    completed = { versionId: completeVersion };
    discard(expect(await deleteProbe(multipartKey, completeVersion), [200, 204], 'multipart', 'multipart'));
    cleanup.pop();

    // A second multipart upload, created and aborted.
    const second = expect(await call(credentials.write, 'POST', objectAt(multipartKey, 'uploads')), [200], 'multipart', 'multipart');
    const secondId = uploadIdPattern.exec(await boundedText(second) ?? '')?.[1];
    if (!secondId) throw new CheckFailure('multipart');
    const sessionUrl = (id: string) => objectAt(multipartKey, new URLSearchParams({ uploadId: id }).toString());
    cleanup.push(() => call(credentials.write, 'DELETE', sessionUrl(secondId)).then(discard));
    // The sweeper must be able to find a session whose initiation reply was lost.
    const sessions = new URL(bucket);
    sessions.search = new URLSearchParams({ uploads: '', prefix: multipartKey, 'max-uploads': '32' }).toString();
    const listing = await boundedText(expect(await call(credentials.write, 'GET', sessions), [200], 'multipart', 'multipart')) ?? '';
    const matching = [...listing.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)]
      .filter(([, item]) => xmlText(item, 'Key') === multipartKey);
    const listedId = matching.length === 1 ? xmlText(matching[0][1], 'UploadId') : undefined;
    if (!listedId || !idPattern.test(listedId) || xmlText(listing, 'IsTruncated') === 'true') {
      throw new CheckFailure('multipart');
    }
    // R2 can list the same session under a different opaque upload ID.
    discard(expect(await call(credentials.write, 'DELETE', sessionUrl(listedId)), [200, 204], 'multipart', 'multipart'));
    if (listedId !== secondId) {
      discard(expect(await call(credentials.write, 'GET', sessionUrl(secondId)), [404], 'multipart', 'multipart'));
    }
    cleanup.pop();

    discard(expect(await deleteProbe(probeKey, probeVersion), [200, 204], 'auth', 'bucket'));
    cleanup.length = 0;
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof CheckFailure ? error.reason : 'network' };
  } finally {
    // Best effort; a cleanup failure never changes the answer.
    for (const step of cleanup.reverse()) await step().catch(() => {});
  }
}
