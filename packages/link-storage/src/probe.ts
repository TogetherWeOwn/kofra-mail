import type { S3Credentials } from './credentials.ts';
import { locationFingerprint, type LinkLocationFields } from './location.ts';
import { LinkBucketGone, LinkMultipart } from './multipart.ts';
import { deleteS3Object, discard, objectUrl, s3Request, type Fetcher } from './s3.ts';

/** No probe write starts later than this after the check starts. */
export const LINK_PROBE_WRITE_MS = 5 * 60_000;
/** How long a provider gets to finish a write whose reply was lost. */
const SETTLE_MS = 5 * 60_000;
const PASSES = 8;
const identifier = /^[A-Za-z0-9._~+/=-]{1,1024}$/;

/** What finds everything one check can leave in a bucket. It holds no secret. */
export interface LinkProbe {
  fields: LinkLocationFields;
  nonce: string;
  /** The check may still write before this time (ms), so recovery waits for it. */
  recoverAfter: number;
}

export interface LinkProbeJournal {
  /** Resolves once the probe is durable, with its write credential sealed. The check writes nothing before that. */
  record(probe: LinkProbe): Promise<void>;
  /** Removes the record. Called only when the bucket is known to hold nothing of the probe. */
  clear(probe: LinkProbe): Promise<void>;
}

export const randomNonce = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');

export function newLinkProbe(fields: LinkLocationFields, timeoutMs: number, nonce = randomNonce()): LinkProbe {
  return { fields, nonce, recoverAfter: Date.now() + LINK_PROBE_WRITE_MS + timeoutMs + SETTLE_MS };
}

/** The nonce of `fixedProbe` checks: the same for a location on every run, so the next run can find what a stopped one left. */
export const fixedNonce = async (fields: LinkLocationFields) => (await locationFingerprint(fields)).slice(0, 24);

export function linkProbeKeys({ fields, nonce }: LinkProbe) {
  if (!/^[0-9a-f]{24}$/.test(nonce)) throw new Error('Invalid link probe');
  const object = `${fields.prefix}link-probe-${nonce}`;
  return { object, readKey: `${object}-r`, multipart: `${object}-mp` };
}

/** True once the provider lists no open upload for exactly `key`. */
async function abortUploads(multipart: LinkMultipart): Promise<boolean> {
  for (let pass = 0; pass < PASSES; pass++) {
    const { ids, truncated } = await multipart.sessions();
    if (!ids.length) return !truncated;
    for (const id of ids) await multipart.abort(id);
  }
  return false;
}

/** True once `key` has no object, no hidden version and no delete marker. */
async function removeObject(probe: LinkProbe, key: string, write: S3Credentials, fetcher: Fetcher, timeoutMs: number): Promise<boolean> {
  const request = (method: 'HEAD' | 'DELETE', versionId?: string) => {
    const url = objectUrl(probe.fields, key);
    if (versionId !== undefined) url.search = new URLSearchParams({ versionId }).toString();
    return s3Request(fetcher, probe.fields, write, url, { method, timeoutMs });
  };
  for (let pass = 0; pass < PASSES; pass++) {
    const head = await request('HEAD');
    discard(head);
    const marker = head.headers.has('x-amz-delete-marker');
    if (head.status === 404 && !marker) return true;
    if (head.status !== 200 && head.status !== 404) return false;
    // Each version or marker removed by its id uncovers the one below it.
    const version = head.headers.get('x-amz-version-id') ?? undefined;
    if (version === undefined ? marker : !identifier.test(version)) return false;
    const removed = await deleteS3Object(request, version);
    discard(removed);
    if (!removed.ok && removed.status !== 404) return false;
  }
  return false;
}

/**
 * Removes one probe's exact keys and uploads. True only if the provider then showed none of them, or says that the
 * bucket is gone. A caller that needs the bucket passes `goneIsClean` false: that answer is then a failure, and the
 * keys are still tried.
 */
export async function removeLinkProbe(probe: LinkProbe, write: S3Credentials, fetcher: Fetcher, timeoutMs: number,
  goneIsClean = true): Promise<boolean> {
  const keys = linkProbeKeys(probe);
  let clean = false;
  try {
    clean = await abortUploads(new LinkMultipart(probe.fields, write, keys.multipart, fetcher));
  } catch (error) {
    if (goneIsClean && error instanceof LinkBucketGone) return true;
  }
  for (const key of Object.values(keys)) {
    clean = await removeObject(probe, key, write, fetcher, timeoutMs).catch(() => false) && clean;
  }
  return clean;
}

/**
 * Removes what an interrupted check left. Delete the probe's record only when this is
 * true; otherwise keep it and call again later. Repeated and concurrent calls are safe.
 */
export async function recoverLinkProbe(probe: LinkProbe, write: S3Credentials,
  options: { fetch?: Fetcher; timeoutMs?: number; now?: number } = {}): Promise<boolean> {
  if ((options.now ?? Date.now()) < probe.recoverAfter) return false;
  return removeLinkProbe(probe, write, options.fetch ?? (request => fetch(request)), options.timeoutMs ?? 10_000);
}
