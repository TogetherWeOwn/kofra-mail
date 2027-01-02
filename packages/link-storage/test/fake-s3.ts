import { AwsV4Signer } from 'aws4fetch';
import { createHash } from 'node:crypto';

const objectTag = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export type S3Op = 'HeadBucket' | 'PutObject' | 'GetObject' | 'DeleteObject' | 'DeleteObjectVersion' | 'ListObjects' | 'CreateMultipart'
  | 'UploadPart' | 'ListParts' | 'CompleteMultipart' | 'AbortMultipart' | 'ListMultipartUploads';
export const ALL_OPS: readonly S3Op[] = ['HeadBucket', 'PutObject', 'GetObject', 'DeleteObject', 'DeleteObjectVersion', 'ListObjects',
  'CreateMultipart', 'UploadPart', 'ListParts', 'CompleteMultipart', 'AbortMultipart', 'ListMultipartUploads'];
export const READ_OPS: readonly S3Op[] = ['GetObject'];
export const MULTIPART_OPS: readonly S3Op[] = ['CreateMultipart', 'UploadPart', 'ListParts', 'CompleteMultipart', 'ListMultipartUploads', 'AbortMultipart'];

export interface FakeKey { secret: string; ops: Set<S3Op> }
export interface FakeS3Options {
  host: string;
  bucket: string;
  region?: string;
  pathStyle?: boolean;
  keys: Record<string, FakeKey>;
  anonymous?: S3Op[];
  redirect?: number;
  completeError?: boolean;
  /** The status of a refused unsigned request (403 by default; R2's S3 endpoint answers 400). */
  anonymousRefusal?: number;
  /** Keep every written version; a DELETE without `versionId` only adds a delete marker. */
  versioning?: boolean;
  /** Return version IDs on writes even though version DELETE is unsupported (R2). */
  versionIdsOnly?: boolean;
  /** Return an alias for each upload ID in ListMultipartUploads (R2). */
  listUploadAliases?: boolean;
  objectHeaders?: Record<string, string>;
}

export interface FakeCall { op: S3Op | 'unknown'; key: string; signedBy: string | null; status: number; unsignedPayload?: boolean }

export function fakeS3(options: FakeS3Options) {
  const region = options.region ?? 'auto';
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const uploads = new Map<string, Map<number, Uint8Array<ArrayBuffer>>>();
  const uploadKeys = new Map<string, string>();
  const failures = new Map<S3Op, number>();
  let loseUploadId = false;
  let loseCompleted: 200 | 404 | undefined;
  let bucketDeleted = false;
  const versions: { key: string; versionId: string }[] = [];
  const markers: { key: string; versionId: string }[] = [];
  let versionCounter = 0;
  const write = (key: string, body: Uint8Array<ArrayBuffer>): Record<string, string> => {
    objects.set(key, body);
    if (!options.versioning && !options.versionIdsOnly) return {};
    const versionId = `v${++versionCounter}`;
    if (options.versioning) versions.push({ key, versionId });
    return { 'x-amz-version-id': versionId };
  };
  const calls: FakeCall[] = [];
  let uploadCounter = 0;

  const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`,
    { status, headers: { 'content-type': 'application/xml' } });
  const error = (code: string, status: number) => xml(`<Error><Code>${code}</Code><Message>fake ${code}</Message></Error>`, status);

  async function signer(request: Request, body: Uint8Array<ArrayBuffer>): Promise<string | null | false> {
    const auth = request.headers.get('authorization');
    if (!auth) return null;
    const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(auth);
    if (!match) return false;
    const [, keyId, , signedRegion, signedHeaders] = match;
    const key = options.keys[keyId];
    const datetime = request.headers.get('x-amz-date');
    if (!key || signedRegion !== region || !datetime) return false;
    const headers = new Headers();
    const names = signedHeaders.split(';');
    if (request.headers.has('range') && !names.includes('range')) return false;
    for (const name of names) if (name !== 'host') headers.set(name, request.headers.get(name) ?? '');
    const expected = await new AwsV4Signer({ method: request.method, url: request.url, headers, body, accessKeyId: keyId,
      secretAccessKey: key.secret, service: 's3', region, datetime, allHeaders: true }).authHeader();
    return expected === auth ? keyId : false;
  }

  function locate(url: URL): { bucket: string; key: string } | undefined {
    if (options.pathStyle ?? true) {
      if (url.hostname !== options.host) return undefined;
      const [, bucket, ...rest] = url.pathname.split('/');
      return { bucket, key: rest.map(decodeURIComponent).join('/') };
    }
    if (url.hostname !== `${options.bucket}.${options.host}`) return undefined;
    return { bucket: options.bucket, key: url.pathname.slice(1).split('/').map(decodeURIComponent).join('/') };
  }

  function operation(method: string, key: string, query: URLSearchParams): S3Op | 'unknown' {
    if (!key) return method === 'HEAD' ? 'HeadBucket' : method === 'GET' && query.has('uploads') ? 'ListMultipartUploads'
      : method === 'GET' && query.get('list-type') === '2' ? 'ListObjects' : 'unknown';
    if (method === 'POST' && query.has('uploads')) return 'CreateMultipart';
    if (method === 'PUT' && query.has('uploadId') && query.has('partNumber')) return 'UploadPart';
    if (method === 'GET' && query.has('uploadId')) return 'ListParts';
    if (method === 'POST' && query.has('uploadId')) return 'CompleteMultipart';
    if (method === 'DELETE' && query.has('uploadId')) return 'AbortMultipart';
    if (method === 'DELETE' && query.has('versionId') && query.size === 1) return 'DeleteObjectVersion';
    if (query.size) return 'unknown';
    return ({ PUT: 'PutObject', GET: 'GetObject', HEAD: 'GetObject', DELETE: 'DeleteObject' } as const)[method as 'PUT'] ?? 'unknown';
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== 'https:') throw new TypeError('fake endpoint is https only');
    if (options.redirect) return new Response(null, { status: options.redirect, headers: { location: 'https://elsewhere.example/' } });
    const where = locate(url);
    if (!where) throw new TypeError('fetch failed: unknown fake host');
    const body = new Uint8Array(await request.arrayBuffer());
    const op = operation(request.method, where.key, url.searchParams);
    const signedBy = await signer(request, body);
    const record = (response: Response) => {
      calls.push({ op, key: where.key, signedBy: signedBy || null, status: response.status,
        ...(op === 'UploadPart' && { unsignedPayload: request.headers.get('x-amz-content-sha256') === 'UNSIGNED-PAYLOAD' }) });
      return response;
    };
    if (bucketDeleted || where.bucket !== options.bucket) {
      const missing = error('NoSuchBucket', 404);
      return record(request.method === 'HEAD' ? new Response(null, missing) : missing);
    }
    if (op === 'unknown') return record(error('NotImplemented', 501));
    if (signedBy === false) return record(error('SignatureDoesNotMatch', 403));
    if (op === 'DeleteObjectVersion' && options.versionIdsOnly) return record(error('NotImplemented', 501));
    const allowed = signedBy === null ? (options.anonymous ?? []).includes(op) : options.keys[signedBy].ops.has(op);
    if (!allowed) return record(signedBy === null && options.anonymousRefusal
      ? error('InvalidArgument', options.anonymousRefusal) : error('AccessDenied', 403));
    const remaining = failures.get(op) ?? 0;
    if (remaining > 0) { failures.set(op, remaining - 1); return record(error('ServiceUnavailable', 503)); }
    const requestedId = url.searchParams.get('uploadId') ?? '';
    const uploadId = options.listUploadAliases ? requestedId.replace(/^listed-/, '') : requestedId;
    switch (op) {
      case 'HeadBucket': return record(new Response(null, { status: 200 }));
      case 'PutObject': return record(new Response(null, { status: 200, headers: { etag: '"put"', ...write(where.key, body) } }));
      case 'GetObject': {
        const value = objects.get(where.key);
        if (!value) {
          const missing = error('NoSuchKey', 404);
          const marker = markers.findLast(m => m.key === where.key);
          if (marker) {
            missing.headers.set('x-amz-delete-marker', 'true');
            missing.headers.set('x-amz-version-id', marker.versionId);
          }
          return record(missing);
        }
        // S3 reports the version ID "null" for an object stored before versioning was enabled.
        const version = versions.findLast(v => v.key === where.key)?.versionId ?? (options.versioning && 'null');
        const headers = { etag: `"${objectTag(value)}"`, ...options.objectHeaders, ...(version && { 'x-amz-version-id': version }) };
        const match = request.headers.get('if-match');
        if (match !== null && match !== headers.etag) return record(error('PreconditionFailed', 412));
        // One byte range, as S3 serves it: 206 with Content-Range, or 416 past the end.
        const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
        if (range && (range[1] || range[2])) {
          const size = value.byteLength;
          const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
          const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
          if (start >= size || end < start) return record(new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } }));
          const part = value.slice(start, end + 1);
          return record(new Response(request.method === 'HEAD' ? null : part, { status: 206, headers: { ...headers,
            'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(part.byteLength) } }));
        }
        return record(new Response(request.method === 'HEAD' ? null : value, { status: 200,
          headers: { ...headers, 'content-length': String(value.byteLength) } }));
      }
      case 'DeleteObject': {
        objects.delete(where.key);
        if (!options.versioning) return record(new Response(null, { status: 204 }));
        // Versioned: the versions stay; a delete marker hides them.
        const markerId = `m${++versionCounter}`;
        markers.push({ key: where.key, versionId: markerId });
        return record(new Response(null, { status: 204, headers: { 'x-amz-version-id': markerId, 'x-amz-delete-marker': 'true' } }));
      }
      case 'DeleteObjectVersion': {
        const versionId = url.searchParams.get('versionId');
        const index = versions.findIndex(v => v.key === where.key && v.versionId === versionId);
        if (index !== -1) versions.splice(index, 1);
        const marker = markers.findIndex(v => v.key === where.key && v.versionId === versionId);
        if (marker !== -1) markers.splice(marker, 1);
        if (!versions.some(v => v.key === where.key)) objects.delete(where.key);
        return record(new Response(null, { status: 204 }));
      }
      case 'ListObjects': {
        const prefix = url.searchParams.get('prefix') ?? '';
        const keys = [...objects.keys()].filter(k => k.startsWith(prefix)).map(k => `<Contents><Key>${k}</Key></Contents>`).join('');
        return record(xml(`<ListBucketResult>${keys}</ListBucketResult>`));
      }
      case 'ListMultipartUploads': {
        const prefix = url.searchParams.get('prefix') ?? '';
        const entries = [...uploadKeys].filter(([, key]) => key.startsWith(prefix));
        const items = entries.map(([id, key]) => {
          const listedId = options.listUploadAliases ? `listed-${id}` : id;
          return `<Upload><Key>${key}</Key><UploadId>${listedId}</UploadId></Upload>`;
        });
        return record(xml(`<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>${items.join('')}</ListMultipartUploadsResult>`));
      }
      case 'CreateMultipart': {
        const id = `upload-${++uploadCounter}`;
        uploads.set(id, new Map());
        uploadKeys.set(id, where.key);
        if (loseUploadId) { loseUploadId = false; return record(error('ServiceUnavailable', 503)); }
        return record(xml(`<InitiateMultipartUploadResult><Bucket>${options.bucket}</Bucket><Key>${where.key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`));
      }
      case 'UploadPart': {
        const parts = uploads.get(uploadId);
        if (!parts) return record(error('NoSuchUpload', 404));
        const number = Number(url.searchParams.get('partNumber'));
        parts.set(number, body);
        return record(new Response(null, { status: 200, headers: { etag: `"${objectTag(body)}"` } }));
      }
      case 'ListParts': {
        const parts = uploads.get(uploadId);
        if (!parts) return record(error('NoSuchUpload', 404));
        return record(xml(`<ListPartsResult><IsTruncated>false</IsTruncated>${[...parts].map(([n, data]) => `<Part><PartNumber>${n}</PartNumber><ETag>"${objectTag(data)}"</ETag><Size>${data.byteLength}</Size></Part>`).join('')}</ListPartsResult>`));
      }
      case 'CompleteMultipart': {
        const parts = uploads.get(uploadId);
        if (!parts) return record(error('NoSuchUpload', 404));
        if (options.completeError) return record(xml('<Error><Code>InternalError</Code></Error>'));
        const requestXml = new TextDecoder().decode(body);
        const requested = [...requestXml.matchAll(/<Part>\s*<PartNumber>(\d+)<\/PartNumber>\s*<ETag>([^<]+)<\/ETag>\s*<\/Part>/g)]
          .map(([, n, tag]) => ({ number: Number(n), etag: tag.replaceAll('&quot;', '"').replaceAll('&#34;', '"').replaceAll('&#x22;', '"') }));
        if (requested.length !== parts.size || requested.some(({ number, etag }) => {
          const data = parts.get(number);
          return !data || (etag !== `"${objectTag(data)}"` && etag !== objectTag(data));
        })) {
          return record(error('InvalidPart', 400));
        }
        const bytes = new Uint8Array(Buffer.concat([...parts].sort(([a], [b]) => a - b).map(([, data]) => data)));
        const headers = write(where.key, bytes);
        uploads.delete(uploadId);
        uploadKeys.delete(uploadId);
        if (loseCompleted) {
          const status = loseCompleted;
          loseCompleted = undefined;
          return record(status === 404 ? error('NoSuchUpload', 404) : error('InternalError', 200));
        }
        const done = xml(`<CompleteMultipartUploadResult><Key>${where.key}</Key><ETag>&quot;${objectTag(bytes)}&quot;</ETag></CompleteMultipartUploadResult>`);
        for (const [name, value] of Object.entries(headers)) done.headers.set(name, value);
        return record(done);
      }
      case 'AbortMultipart': uploads.delete(uploadId); uploadKeys.delete(uploadId); return record(new Response(null, { status: 204 }));
    }
  }

  return { fetch: handle, objects, uploads, versions, markers, calls,
    fail(op: S3Op, count = 1) { failures.set(op, count); }, enableVersioning() { options.versioning = true; }, loseNextUploadId() { loseUploadId = true; },
    /** Applies the next Complete but answers an error: in a 200, or the 404 that a repeated Complete gets. */
    loseNextComplete(status: 200 | 404 = 200) { loseCompleted = status; },
    /** Deletes the bucket with everything in it. */
    deleteBucket() { bucketDeleted = true; objects.clear(); uploads.clear(); uploadKeys.clear(); versions.length = 0; markers.length = 0; } };
}
