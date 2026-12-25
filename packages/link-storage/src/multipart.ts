import type { S3Credentials } from './credentials.ts';
import type { LinkLocationFields } from './location.ts';
import { boundedText, bucketUrl, deleteS3Object, discard, objectUrl, s3Request, type Fetcher } from './s3.ts';
import { xmlText as tag } from './xml-text.ts';

export const LINK_PART_TIMEOUT_MS = 4 * 60_000;

const identifier = /^[A-Za-z0-9._~+/=-]{1,1024}$/;
const etag = /^"?[\x21\x23-\x7e]{1,128}"?$/;
const objectTag = /^(?:"([\x21\x23-\x7e]{1,128})"|([\x21\x23-\x7e]{1,128}))$/;
export function objectEtag(value: string | undefined | null): string | null {
  const match = value && objectTag.exec(value);
  return match ? match[1] ?? match[2] : null;
}

export type LinkIdentity = { etag: string | null; version: string | null };

export function matchesLinkIdentity(saved: LinkIdentity, actual: LinkIdentity): boolean {
  if (saved.etag === null) return saved.version !== null && actual.version === saved.version;
  // R2 can return a version on Complete that it omits on reads.
  // S3 reports "null" for an object stored before versioning was enabled.
  return actual.etag === saved.etag && (actual.version === null || actual.version === (saved.version ?? 'null'));
}

type Sha256Stream = WritableStream<Uint8Array> & { readonly digest: Promise<ArrayBuffer> };
const sha256Stream = (): Sha256Stream => {
  const Ctor = (crypto as unknown as { DigestStream?: new (algorithm: string) => Sha256Stream }).DigestStream;
  if (!Ctor) throw new Error('DigestStream unavailable');
  return new Ctor('SHA-256');
};
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');

const encode = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
declare const FixedLengthStream: new (length: number) => {
  readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>;
};
const badReply = (): never => { throw new Error('Unexpected link storage response'); };
const root = (xml: string, name: string) => new RegExp(`^\\s*(?:<\\?xml[^?]*\\?>\\s*)?<${name}(?:\\s+[^>]*)?>([\\s\\S]*)</${name}>\\s*$`).exec(xml)?.[1];
function length(raw: string | undefined | null): number | undefined {
  if (!raw || !/^(0|[1-9][0-9]*)$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** The provider says that the bucket itself does not exist, so nothing in it does. */
export class LinkBucketGone extends Error {
  constructor() { super('Link storage bucket does not exist'); }
}

/** A multipart provider call never preserves caller headers or retries a streamed body. */
export class LinkMultipart {
  private readonly fields: LinkLocationFields;
  private readonly credentials: S3Credentials;
  private readonly key: string;
  private readonly fetcher: Fetcher;
  constructor(fields: LinkLocationFields, credentials: S3Credentials, key: string, fetcher: Fetcher = request => fetch(request)) {
    this.fields = fields;
    this.credentials = credentials;
    this.key = key;
    this.fetcher = fetcher;
  }

  private call(method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE', params?: Record<string, string>,
    body?: string | ReadableStream<Uint8Array>, headers?: Record<string, string>, bucket = false,
    timeoutMs = method === 'PUT' ? LINK_PART_TIMEOUT_MS : method === 'POST' ? 60_000 : 20_000) {
    const url = bucket ? bucketUrl(this.fields) : objectUrl(this.fields, this.key);
    if (params) url.search = new URLSearchParams(params).toString();
    return s3Request(this.fetcher, this.fields, this.credentials, url, { method, body, headers, timeoutMs });
  }

  private async xml(response: Response, name: string) {
    if (!response.ok) { discard(response); return badReply(); }
    const xml = root(await boundedText(response, 128 * 1024) ?? '', name);
    return xml === undefined ? badReply() : xml;
  }

  async create(): Promise<string> {
    const xml = await this.xml(await this.call('POST', { uploads: '' }, undefined, { 'content-type': 'application/octet-stream' }), 'InitiateMultipartUploadResult');
    const id = tag(xml, 'UploadId');
    return id && identifier.test(id) ? id : badReply();
  }

  async part(uploadId: string, partNumber: number, body: ReadableStream<Uint8Array>, bytes: number): Promise<{ etag: string; sha256: string }> {
    // The native pipe enforces length at the stream boundary as well as on the HTTP header.
    const hash = sha256Stream();
    void hash.digest.catch(() => {});
    const writer = hash.getWriter();
    const hashed = new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        await writer.write(chunk);
        controller.enqueue(chunk);
      },
      async flush() {
        await writer.close();
      },
    });
    const fixed = new FixedLengthStream(bytes);
    const pumping = body.pipeThrough(hashed).pipeTo(fixed.writable);
    void pumping.catch(() => {}); // The provider can reject while the native pipe is already failing.
    // fetch can reject before consuming a byte; stop the pipe in that case.
    const reader = fixed.readable;
    try {
      const response = await this.call('PUT', { uploadId, partNumber: String(partNumber) }, reader, { 'content-length': String(bytes) });
      discard(response);
      if (!response.ok) return badReply();
      const tag = objectEtag(response.headers.get('etag'));
      if (tag === null) return badReply();
      await pumping;
      return { etag: tag, sha256: hex(await hash.digest) };
    } catch (error) {
      void reader.cancel().catch(() => {});
      void writer.abort(error).catch(() => {});
      throw error;
    } finally {
      writer.releaseLock();
    }
  }

  async parts(uploadId: string): Promise<{ number: number; size: number; etag: string }[] | null> {
    const response = await this.call('GET', { uploadId });
    if (response.status === 404) { discard(response); return null; }
    const xml = await this.xml(response, 'ListPartsResult');
    if (tag(xml, 'IsTruncated') === 'true') return badReply();
    const parts = [];
    for (const [, part] of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
      const number = length(tag(part, 'PartNumber')), size = length(tag(part, 'Size')), entityTag = tag(part, 'ETag');
      if (!number || size === undefined || !entityTag || !etag.test(entityTag)) return badReply();
      parts.push({ number, size, etag: entityTag });
    }
    return parts;
  }

  async complete(uploadId: string, parts: readonly { number: number; etag: string }[]): Promise<{ etag: string; version: string | null }> {
    const xml = `<CompleteMultipartUpload>${parts.map(part => `<Part><PartNumber>${part.number}</PartNumber><ETag>${encode(part.etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
    const response = await this.call('POST', { uploadId }, xml, { 'content-type': 'application/xml' });
    const version = this.version(response);
    // Complete can return HTTP 200 with an Error body.
    const result = await this.xml(response, 'CompleteMultipartUploadResult');
    const etag = objectEtag(tag(result, 'ETag'));
    return etag === null ? badReply() : { etag, version };
  }

  private version(response: Response): string | null {
    const value = response.headers.get('x-amz-version-id');
    if (value !== null && !identifier.test(value)) return badReply();
    return value;
  }

  async head(): Promise<({ size: number } & LinkIdentity) | null> {
    const response = await this.call('HEAD');
    discard(response);
    if (response.status === 404) return null;
    const size = length(response.headers.get('content-length'));
    return response.ok && size !== undefined
      ? { size, etag: objectEtag(response.headers.get('etag')), version: this.version(response) } : badReply();
  }

  async verifyParts(expected: LinkIdentity & { etag: string }, parts: readonly { size: number; sha256: string }[]):
    Promise<{ etag: string; version: string | null } | 'mismatch' | null> {
    const total = parts.reduce((sum, part) => sum + part.size, 0);
    const response = await this.call('GET', undefined, undefined, { 'if-match': `"${expected.etag}"` }, false, LINK_PART_TIMEOUT_MS);
    if (response.status !== 200) { discard(response); return null; }
    let version: string | null;
    try { version = this.version(response); }
    catch { discard(response); return null; }
    const actualSize = length(response.headers.get('content-length'));
    const actual: LinkIdentity = { etag: objectEtag(response.headers.get('etag')), version };
    if (actualSize !== total || !matchesLinkIdentity(expected, actual) || !response.body) { discard(response); return null; }
    const reader = response.body.getReader();
    let index = 0;
    let remaining = parts[0]?.size ?? 0;
    let hash = sha256Stream();
    void hash.digest.catch(() => {});
    let activeWriter: WritableStreamDefaultWriter<Uint8Array> | null = hash.getWriter();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let offset = 0;
        while (offset < value.byteLength) {
          if (index >= parts.length || !activeWriter) return 'mismatch';
          const take = Math.min(remaining, value.byteLength - offset);
          const slice = offset === 0 && take === value.byteLength ? value : value.subarray(offset, offset + take);
          await activeWriter.write(slice);
          offset += take;
          remaining -= take;
          if (remaining === 0) {
            await activeWriter.close();
            activeWriter.releaseLock();
            activeWriter = null;
            if (hex(await hash.digest) !== parts[index].sha256) return 'mismatch';
            index++;
            if (index < parts.length) {
              remaining = parts[index].size;
              hash = sha256Stream();
              void hash.digest.catch(() => {});
              activeWriter = hash.getWriter();
            }
          }
        }
      }
      if (index !== parts.length || remaining !== 0) return null;
      return { etag: expected.etag, version: actual.version ?? expected.version };
    } catch {
      return null;
    } finally {
      if (activeWriter) {
        void activeWriter.abort().catch(() => {});
        activeWriter.releaseLock();
      }
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async sessions(): Promise<{ ids: string[]; truncated: boolean }> {
    const response = await this.call('GET', { uploads: '', prefix: this.key, 'max-uploads': '32' }, undefined, undefined, true);
    // Any other 404 can come from something in front of the provider.
    if (response.status === 404 && tag(root(await boundedText(response) ?? '', 'Error') ?? '', 'Code') === 'NoSuchBucket') throw new LinkBucketGone();
    const xml = await this.xml(response, 'ListMultipartUploadsResult');
    const ids = [];
    for (const [, part] of xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
      if (tag(part, 'Key') !== this.key) continue;
      const id = tag(part, 'UploadId');
      if (!id || !identifier.test(id)) return badReply();
      ids.push(id);
    }
    return { ids, truncated: tag(xml, 'IsTruncated') === 'true' };
  }

  async abort(uploadId: string): Promise<void> {
    const response = await this.call('DELETE', { uploadId });
    discard(response);
    if (!response.ok && response.status !== 404) return badReply();
  }

  async delete(version: string | null): Promise<void> {
    const response = await deleteS3Object((method, versionId) => this.call(method, versionId ? { versionId } : undefined), version ?? undefined);
    discard(response);
    if (!response.ok && response.status !== 404) return badReply();
  }
}
