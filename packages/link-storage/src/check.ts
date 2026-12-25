import type { S3Credentials } from './credentials.ts';
import { locationFields, type LinkLocationFields } from './location.ts';
import { fixedNonce, LINK_PROBE_WRITE_MS, linkProbeKeys, newLinkProbe, randomNonce, removeLinkProbe, type LinkProbeJournal } from './probe.ts';
import { boundedText, bucketUrl, deleteS3Object, discard, objectUrl, s3Request, versionDeleteUnsupported, type Fetcher } from './s3.ts';
import { xmlText } from './xml-text.ts';

export const LINK_CHECK_REASONS = ['endpoint', 'redirect', 'public_bucket', 'read_key_writable', 'auth', 'bucket', 'multipart', 'network'] as const;
export type LinkCheckReason = (typeof LINK_CHECK_REASONS)[number];
export type LinkCheckResult = { ok: true } | { ok: false; reason: LinkCheckReason };

export interface LinkCheckOptions {
  /** Defaults to the global `fetch`. */
  fetch?: Fetcher;
  /** Per request; default 10 s. */
  timeoutMs?: number;
  /** Stores what `recoverLinkProbe` needs after a stop. Without it or `fixedProbe`, a stopped check can leave its probe behind. */
  journal?: LinkProbeJournal;
  /**
   * For a caller with nowhere to keep a journal. Every check of a location uses the same probe names and first
   * removes what a stopped one left. Checks of one location must not overlap: they fail each other.
   */
  fixedProbe?: boolean;
  /** Once aborted, only the request in flight and the cleanup still run. An unfinished check then answers `network`. */
  signal?: AbortSignal;
}

class CheckFailure extends Error {
  readonly reason: LinkCheckReason;
  constructor(reason: LinkCheckReason) { super(reason); this.reason = reason; }
}

class JournalFailure extends Error {
  constructor(cause: unknown) { super('Link probe journal failed', { cause }); }
}

const PROBE_BYTES = 'k';
const uploadIdPattern = /<UploadId>([A-Za-z0-9._~+/=-]{1,1024})<\/UploadId>/;
const idPattern = /^[A-Za-z0-9._~+/=-]{1,1024}$/;

/** `fetcher` until `deadline` aborts: that ends the running request, and no later one is sent. */
const until = (deadline: AbortSignal, fetcher: Fetcher): Fetcher => async request => {
  deadline.throwIfAborted();
  return fetcher(new Request(request, { signal: AbortSignal.any([request.signal, deadline]) }));
};

/**
 * Runs the check for `fields` with the read-only and read-write credentials.
 * `zones` are the refused zones for this caller (the override refuses our own
 * domains; the operator's deployment config refuses only the required zones).
 * Rejects only if `options.journal` cannot record the probe; nothing was written then.
 */
export async function checkLinkLocation(fields: LinkLocationFields, credentials: { read: S3Credentials; write: S3Credentials },
  zones: readonly string[] | undefined, options: LinkCheckOptions = {}): Promise<LinkCheckResult> {
  const valid = locationFields(fields, zones);
  if (!valid.ok) return { ok: false, reason: 'endpoint' };
  const location = valid.fields;
  let fetcher: Fetcher = options.fetch ?? (request => fetch(request));
  const timeoutMs = options.timeoutMs ?? 10_000;
  const probe = newLinkProbe(location, timeoutMs, options.fixedProbe ? await fixedNonce(location) : undefined);
  // With a fixed name, only the content tells this check's object from another's.
  const probeBody = options.fixedProbe ? randomNonce() : PROBE_BYTES;
  const writeUntil = Date.now() + LINK_PROBE_WRITE_MS;
  const { object: probeKey, readKey, multipart: multipartKey } = linkProbeKeys(probe);
  let recorded = false;
  // True while the outcome of a write is unknown.
  let unsettled = false;
  // True while an earlier check's probe may still be in the bucket.
  let leftovers = false;
  const refuseIfStopped = () => { if (options.signal?.aborted) throw new CheckFailure('network'); };
  const cleanup: (() => Promise<Response>)[] = [];

  const call = async (as: S3Credentials | undefined, method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE', url: URL,
    body?: string | Uint8Array<ArrayBuffer>, headers?: Record<string, string>): Promise<Response> => {
    refuseIfStopped();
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
  /** Sends a request that can leave something in the bucket. Only a refusal settles it here; a success settles once its cleanup is known. */
  const write = async (...args: Parameters<typeof call>): Promise<Response> => {
    if (Date.now() > writeUntil) throw new CheckFailure('network');
    refuseIfStopped();
    unsettled = true;
    const response = await call(...args);
    if (response.status >= 400 && response.status < 500 && response.status !== 408) unsettled = false;
    return response;
  };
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
  const deleteProbe = (key: string, versionId: string | undefined) =>
    deleteS3Object((method, version) => call(credentials.write, method, removal(key, version)), versionId);

  // The check needs the bucket, so an answer that it is gone does not count as clean here.
  const removeProbe = () => removeLinkProbe(probe, credentials.write, fetcher, timeoutMs, false);
  const expectOwnProbe = async () => {
    const got = expect(await call(credentials.read, 'GET', objectAt(probeKey)), [200], 'auth', 'bucket');
    if (await boundedText(got, 1024) !== probeBody) throw new CheckFailure('bucket');
  };

  try {
    if (credentials.read.reveal().accessKeyId === credentials.write.reveal().accessKeyId) throw new CheckFailure('read_key_writable');
    const bucket = bucketUrl(location);
    discard(expect(await call(credentials.write, 'HEAD', bucket), [200], 'auth', 'bucket'));

    await options.journal?.record(probe).catch(cause => { throw new JournalFailure(cause); });
    recorded = true;
    if (options.fixedProbe) leftovers = !await removeProbe();
    const put = expect(await write(credentials.write, 'PUT', objectAt(probeKey), probeBody,
      { 'content-type': 'application/octet-stream' }), [200], 'auth', 'bucket');
    discard(put);
    const probeVersion = versionOf(put);
    cleanup.push(() => deleteProbe(probeKey, probeVersion));
    unsettled = false;
    await expectOwnProbe();
    discard(expect(await call(credentials.write, 'HEAD', objectAt(probeKey)), [200], 'auth', 'bucket'));

    const readPut = await write(credentials.read, 'PUT', objectAt(readKey), PROBE_BYTES, { 'content-type': 'application/octet-stream' });
    discard(readPut);
    if (readPut.ok) {
      const written = versionOf(readPut);
      cleanup.push(() => deleteProbe(readKey, written));
      unsettled = false;
      throw new CheckFailure('read_key_writable');
    }
    if (readPut.status !== 401 && readPut.status !== 403) throw new CheckFailure('bucket');
    // An ordinary DELETE (of a key that does not exist) and, in a versioned bucket, a version
    // DELETE of the probe: S3 grants the two separately, and either could hide or remove link files.
    const readDeletes = [objectAt(readKey), ...(probeVersion === undefined ? [] : [removal(probeKey, probeVersion)])];
    for (const url of readDeletes) {
      const readDelete = await (url.search === '' ? write : call)(credentials.read, 'DELETE', url);
      if (readDelete.ok) {
        const marker = versionOf(readDelete);
        discard(readDelete);
        if (url.search === '' && marker !== undefined) cleanup.push(() => deleteProbe(readKey, marker));
        unsettled = false;
        throw new CheckFailure('read_key_writable');
      }
      if (url.search !== '' && await versionDeleteUnsupported(readDelete)) continue;
      discard(readDelete);
      if (readDelete.status !== 401 && readDelete.status !== 403) throw new CheckFailure('bucket');
    }

    // Only a 2xx can return bytes or a listing; any 4xx is a refusal (R2's S3 endpoint answers
    // 400 to unsigned requests); anything else is unexpected. A 3xx is already `redirect`.
    const refusedAnonymously = (response: Response) => {
      discard(response);
      if (response.ok) throw new CheckFailure('public_bucket');
      if (response.status === 408 || response.status === 429) throw new CheckFailure('bucket');
      if (response.status < 400 || response.status >= 500) throw new CheckFailure('bucket');
    };
    refusedAnonymously(await call(undefined, 'GET', objectAt(probeKey)));
    const list = new URL(bucket);
    list.search = new URLSearchParams({ 'list-type': '2', prefix: probeKey }).toString();
    refusedAnonymously(await call(undefined, 'GET', list));
    // A 404 also counts as a refusal, so an overlapping check that removed the object must not hide a public bucket.
    if (options.fixedProbe) await expectOwnProbe();

    const created = expect(await write(credentials.write, 'POST', objectAt(multipartKey, 'uploads')), [200], 'multipart', 'multipart');
    const uploadId = uploadIdPattern.exec(await boundedText(created) ?? '')?.[1];
    if (!uploadId) throw new CheckFailure('multipart');
    let completed: { versionId: string | undefined } | undefined;
    cleanup.push(() => completed ? deleteProbe(multipartKey, completed.versionId)
      : call(credentials.write, 'DELETE', objectAt(multipartKey, new URLSearchParams({ uploadId }).toString())));
    unsettled = false;
    // A string body makes fetch add a Content-Type after signing.
    const part = expect(await write(credentials.write, 'PUT', objectAt(multipartKey, new URLSearchParams({ partNumber: '1', uploadId }).toString()),
      Uint8Array.of(PROBE_BYTES.charCodeAt(0))), [200], 'multipart', 'multipart');
    discard(part);
    unsettled = false;
    const etag = part.headers.get('etag');
    if (!etag || !/^"?[\x21\x23-\x7e]{1,128}"?$/.test(etag)) throw new CheckFailure('multipart');
    const parts = expect(await call(credentials.write, 'GET', objectAt(multipartKey, new URLSearchParams({ uploadId }).toString())),
      [200], 'multipart', 'multipart');
    if (!/<PartNumber>1<\/PartNumber>/.test(await boundedText(parts) ?? '')) throw new CheckFailure('multipart');
    const completion = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag.replace(/[<>&]/g, '')}</ETag></Part></CompleteMultipartUpload>`;
    const completeReply = await write(credentials.write, 'POST', objectAt(multipartKey, new URLSearchParams({ uploadId }).toString()),
      completion, { 'content-type': 'application/xml' });
    // The upload was there a moment ago. It can be gone because this Complete was applied and then repeated on the way.
    if (completeReply.status === 404) unsettled = true;
    const complete = expect(completeReply, [200], 'multipart', 'multipart');
    const completeVersion = versionOf(complete);
    // S3 can answer 200 with an error document to a Complete.
    const result = await boundedText(complete);
    if (!result || !result.includes('<CompleteMultipartUploadResult') || result.includes('<Error>')) throw new CheckFailure('multipart');
    completed = { versionId: completeVersion };
    unsettled = false;
    discard(expect(await deleteProbe(multipartKey, completeVersion), [200, 204], 'multipart', 'multipart'));
    cleanup.pop();

    const second = expect(await write(credentials.write, 'POST', objectAt(multipartKey, 'uploads')), [200], 'multipart', 'multipart');
    const secondId = uploadIdPattern.exec(await boundedText(second) ?? '')?.[1];
    if (!secondId) throw new CheckFailure('multipart');
    const sessionUrl = (id: string) => objectAt(multipartKey, new URLSearchParams({ uploadId: id }).toString());
    cleanup.push(() => call(credentials.write, 'DELETE', sessionUrl(secondId)));
    unsettled = false;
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
    if (leftovers && !await removeProbe()) throw new CheckFailure('bucket');
    leftovers = false;
    return { ok: true };
  } catch (error) {
    if (error instanceof JournalFailure) throw error.cause;
    return { ok: false, reason: error instanceof CheckFailure ? error.reason : 'network' };
  } finally {
    let clean = !unsettled && !leftovers;
    // A caller waits for this. With a record, recovery finishes what is left, so the whole cleanup gets the time of one request.
    if (options.journal) fetcher = until(AbortSignal.timeout(timeoutMs), fetcher);
    // After an abort these steps refuse to run, and `removeProbe` does the whole removal.
    for (const step of cleanup.reverse()) {
      const response = await step().catch(() => undefined);
      if (response) discard(response);
      if (!response?.ok && response?.status !== 404) clean = false;
    }
    // A lost reply can still be applied after this removal, so the record then stays for recovery.
    if (clean && recorded) await options.journal?.clear(probe).catch(() => {});
    else if (!clean) await removeProbe();
  }
}
