// The few S3 calls link storage makes, signed with SigV4. Every request uses
// `redirect: 'manual'` (a 3xx is an error, never followed), a fixed deadline
// and only the headers built here. Response headers are never passed on.

import { AwsClient } from 'aws4fetch';
import type { S3Credentials } from './credentials.ts';
import type { LinkLocationFields } from './location.ts';

export type Fetcher = (request: Request) => Promise<Response>;

const encodeKey = (key: string) => key.split('/').map(encodeURIComponent).join('/');

/** The bucket's URL: `https://<endpoint>/<bucket>` path-style, `https://<bucket>.<endpoint>/` otherwise. */
export function bucketUrl(fields: LinkLocationFields): URL {
  const endpoint = new URL(fields.endpoint);
  return fields.pathStyle ? new URL(`${endpoint.origin}/${fields.bucket}`) : new URL(`https://${fields.bucket}.${endpoint.hostname}/`);
}

/** An object's URL. `key` is the full key, prefix included. */
export function objectUrl(fields: LinkLocationFields, key: string): URL {
  const base = bucketUrl(fields);
  return new URL(fields.pathStyle ? `${base.href}/${encodeKey(key)}` : `${base.origin}/${encodeKey(key)}`);
}

export interface S3RequestInit {
  method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE';
  body?: string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;
  headers?: Record<string, string>;
  timeoutMs: number;
}

/** Sends one request, signed if `credentials` is given, anonymous otherwise. Network failures throw. */
export async function s3Request(fetcher: Fetcher, fields: LinkLocationFields, credentials: S3Credentials | undefined,
  url: URL, init: S3RequestInit): Promise<Response> {
  const stream = init.body instanceof ReadableStream ? init.body : undefined;
  const request: RequestInit = {
    method: init.method,
    headers: { ...init.headers },
    body: stream ? undefined : init.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(init.timeoutMs),
  };
  const attach = (signed: Request) => {
    const streaming = { body: stream, duplex: 'half' } as const;
    return stream ? new Request(signed, streaming) : signed;
  };
  if (!credentials) return fetcher(attach(new Request(url, request)));
  const { accessKeyId, secretAccessKey } = credentials.reveal();
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: fields.region, retries: 0 });
  // Sign metadata without inspecting the stream. aws4fetch signs S3 with UNSIGNED-PAYLOAD.
  return fetcher(attach(await client.sign(url.href, { ...request, aws: { allHeaders: true } })));
}

/** Reads at most `max` bytes of a body as UTF-8; undefined if larger or not text. */
export async function boundedText(response: Response, max = 64 * 1024): Promise<string | undefined> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let text = '';
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      total += value.byteLength;
      if (total > max) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** A version DELETE may return this on a provider that does not support versioning. */
export async function versionDeleteUnsupported(response: Response): Promise<boolean> {
  if (response.status !== 501) return false;
  const xml = await boundedText(response, 4096);
  return /^\s*(?:<\?xml[^>]*\?>\s*)?<Error>\s*<Code>NotImplemented<\/Code>[\s\S]*<\/Error>\s*$/.test(xml ?? '');
}

/** Deletes the exact version, or verifies an unversioned provider's fallback. */
export async function deleteS3Object(request: (method: 'DELETE' | 'HEAD', versionId?: string) => Promise<Response>,
  versionId?: string): Promise<Response> {
  const versionDelete = await request('DELETE', versionId);
  if (versionId === undefined || !await versionDeleteUnsupported(versionDelete)) return versionDelete;

  // R2 reports a version ID on write and omits it on HEAD. A versioned
  // provider can report a hidden object as a 404 with a delete marker.
  const head = async (statuses: number[]) => {
    const response = await request('HEAD');
    discard(response);
    return statuses.includes(response.status) && !response.headers.has('x-amz-version-id') && !response.headers.has('x-amz-delete-marker');
  };
  if (!await head([200, 404])) return versionDelete;
  const fallback = await request('DELETE');
  if (!fallback.ok && fallback.status !== 404) return fallback;
  discard(fallback);
  return await head([404]) ? fallback : versionDelete;
}

/** Discards a body without reading it. */
export function discard(response: Response): void {
  void response.body?.cancel().catch(() => {});
}
