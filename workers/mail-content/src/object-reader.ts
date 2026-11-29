import { AwsClient } from 'aws4fetch';
import type { VerdictLevel } from '../../../contracts/mail-api/src/wire.ts';
import { workspaceMailBucket } from '../../mail-backend/src/directory.ts';
import { MAX_TEXT_COST, MIME_OPTIONS, viewMime, WORKING_SET_BYTES, type TextResult, type ViewMime, type ViewPart } from '../../mail-backend/src/bounded-mime.ts';
import { parseObjectKey } from '../../mail-backend/src/object-key.ts';
import { MAX_RAW_BYTES, readExact, sha256 } from '../../mail-backend/src/bytes.ts';
import { reserveMime } from './mime-budget.ts';
import { shareMime } from './mime-flight.ts';
import type { MessageRecord } from './verify.ts';

const keyOf = (value: unknown, kind: 'raw' | 'att'): value is string =>
  typeof value === 'string' && value.length === kind.length + 1 + 64 + 1 + 26 && parseObjectKey(value)?.kind === kind;
const levels = new Set<VerdictLevel>(['none', 'spam', 'suspicious', 'phishing']);

/** RPC is a boundary: check the complete projection before any object read. */
export function checkedRecord(value: unknown): MessageRecord | null {
  if (!value || typeof value !== 'object') return null;
  const { rawKey, attachments, verdict } = value as Record<string, unknown>;
  if (!keyOf(rawKey, 'raw') || !Array.isArray(attachments) || typeof verdict !== 'string') return null;
  const parts = new Set<number>();
  const list: MessageRecord['attachments'][number][] = [];
  for (const item of attachments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const { part, objectKey } = item;
    if (!Number.isSafeInteger(part) || part < 1 || parts.has(part) || (objectKey !== null && !keyOf(objectKey, 'att'))) return null;
    parts.add(part);
    list.push({ part, objectKey });
  }
  return { rawKey, attachments: list, verdict: levels.has(verdict as VerdictLevel) ? verdict : 'phishing' };
}

export type ContentStoreConfig = Partial<Record<
  'CONTENT_S3_ENDPOINT' | 'CONTENT_S3_ACCESS_KEY_ID' | 'CONTENT_S3_SECRET_ACCESS_KEY', string
>>;

export function readOnlyObjects(env: ContentStoreConfig, ws: string, requestSignal: AbortSignal,
    keepAlive?: (work: Promise<void>) => void) {
  const { CONTENT_S3_ENDPOINT: endpoint, CONTENT_S3_ACCESS_KEY_ID: accessKeyId, CONTENT_S3_SECRET_ACCESS_KEY: secretAccessKey } = env;
  const origin = endpoint ? URL.parse(endpoint) : null;
  if (!origin || origin.protocol !== 'https:' || origin.href !== `${origin.origin}/` || !accessKeyId || !secretAccessKey) {
    throw new Error('content store is not configured');
  }
  const endpointOrigin = origin.origin;
  const bucket = workspaceMailBucket(ws);
  const s3 = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto', retries: 0 });
  async function get(key: string, kind: 'raw' | 'att', ownerSignal: AbortSignal) {
    if (!keyOf(key, kind)) throw new Error('invalid mail object key');
    const headersDeadline = kind === 'att' ? new AbortController() : undefined;
    // Raw reads use the flight's total deadline. Part streams still have
    // their own header timeout and per-chunk idle deadline below.
    const signal = headersDeadline ? AbortSignal.any([ownerSignal, headersDeadline.signal]) : ownerSignal;
    const timer = headersDeadline && setTimeout(() => headersDeadline.abort(new DOMException('object header timeout', 'TimeoutError')), 60_000);
    let response: Response;
    try {
      response = await s3.fetch(`${endpointOrigin}/${bucket}/${key}`, {
        method: 'GET', redirect: 'manual', signal,
        cf: { cacheTtlByStatus: { '100-599': -1 } },
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const header = response.headers.get('content-length');
    const size = header && /^\d{1,8}$/.test(header) ? Number(header) : NaN;
    if (response.status !== 200 || !response.body || !(size > 0 && size <= MAX_RAW_BYTES)) {
      void response.body?.cancel().catch(() => {});
      throw new Error('mail object unavailable');
    }
    return { stream: response.body, size, signal };
  }
  return {
    withMime<T>(rawKey: string, sub: string, purpose: 'body' | 'att' | 'cid', prepare: (mail: MailMime) => T | Promise<T>): Promise<T> {
      // Equal raw keys in different buckets must not share an object read.
      return shareMime(`${bucket}/${rawKey}`, sub, requestSignal, async (install, byteWaitMs, flightSignal) => {
        const { stream, size, signal } = await get(rawKey, 'raw', flightSignal);
        try {
          const { textPool, claim } = await admitView(size, signal, byteWaitMs);
          install(claim());
          const raw = await readExact(stream, size, MAX_RAW_BYTES);
          signal.throwIfAborted();
          if (await sha256(raw) !== parseObjectKey(rawKey)?.digest) throw new Error('mail object digest mismatch');
          signal.throwIfAborted();
          // The parse that indexed the part numbers, in bounded memory.
          return await viewMime(raw, { textPool });
        } catch (error) {
          void stream.cancel().catch(() => {});
          throw error;
        }
      }, prepare, purpose, keepAlive);
    },
    async attachment(proof: AttachmentProof) {
      const { stream, size } = await get(proof.key, 'att', requestSignal);
      if (size !== proof.size) {
        void stream.cancel().catch(() => {});
        throw new Error('attachment length mismatch');
      }
      return verifiedAttachmentStream(stream, proof);
    },
  };
}

export type MailMime = ViewMime;

/**
 * What a viewing parse of a `rawBytes` message may spend on text parts decoded
 * whole (including those htmlToText needs) and on encoded inline forwards. It
 * is charged with the raw message to the isolate's working set, so concurrent
 * parses together stay within it: enough for everything the index path's pool
 * allows, since text parts total at most the raw size (each decoded byte
 * costing at most MAX_TEXT_COST) and the encoded forwards of each nesting
 * level too (each costing twice its decoded size), but no more
 * than the working set leaves beside the raw message. Larger text is read in blocks.
 */
export const viewTextPool = (rawBytes: number) => Math.max(0,
  Math.min(WORKING_SET_BYTES - rawBytes, (MAX_TEXT_COST + 2 * MIME_OPTIONS.maxRfc822NestingDepth) * rawBytes));

/** Admits a viewing parse of a `rawBytes` message: its raw message and text pool, from the isolate's working set. */
export async function admitView(rawBytes: number, signal: AbortSignal, waitMs?: number) {
  const textPool = viewTextPool(rawBytes);
  return { textPool, claim: await reserveMime(rawBytes + textPool, signal, waitMs) };
}

/** The HTML for the sanitiser: the string itself, or, if it holds a large text part, a stream of it. */
export function htmlInput(html: TextResult): string | ReadableStream<Uint8Array> {
  if (html.whole !== undefined) return html.whole;
  const chunks = html.chunks();
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      for (;;) {
        const next = chunks.next();
        if (next.done) { controller.close(); return; }
        if (next.value) { controller.enqueue(encoder.encode(next.value)); return; }
      }
    },
    cancel() { chunks.return(undefined); },
  }, { highWaterMark: 0 });
}
export const EXTERNAL_PART_BYTES = 256 * 1024;
const proofBlockBytes = 64 * 1024;

export type AttachmentProof = { key: string; size: number; blocks: readonly string[] };

const hex = (digest: ArrayBuffer) => Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');

/**
 * Keep only digests, not the decoded MIME part, for the response transfer. The
 * part is decoded from the raw message one 64 KiB block at a time.
 */
export async function proveAttachment(key: string, part: ViewPart): Promise<AttachmentProof> {
  const whole = new crypto.DigestStream('SHA-256');
  const writer = whole.getWriter();
  const digest = whole.digest;
  digest.catch(() => {});
  const blocks: string[] = [];
  try {
    for (const block of part.blocks()) {
      if (block.byteLength !== Math.min(proofBlockBytes, part.size - blocks.length * proofBlockBytes)) throw new Error('attachment block mismatch');
      await writer.write(block);
      blocks.push(await sha256(block));
    }
  } catch (error) {
    await writer.abort(error).catch(() => {});
    throw error;
  }
  await writer.close();
  if (hex(await digest) !== parseObjectKey(key)?.digest) throw new Error('attachment digest mismatch');
  return { key, size: part.size, blocks };
}

export function verifiedAttachmentStream(stream: ReadableStream<Uint8Array>, proof: AttachmentProof): ReadableStream<Uint8Array> {
  const reader = stream.getReader({ mode: 'byob' });
  let offset = 0;
  async function read(view: Uint8Array<ArrayBuffer>) {
    const { promise, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => reject(new DOMException('attachment body idle', 'TimeoutError')), 30_000);
    try { return await Promise.race([reader.read(view), promise]); }
    finally { clearTimeout(timer); }
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (offset === proof.size) {
          if (!(await read(new Uint8Array(1))).done) throw new Error('attachment length mismatch');
          controller.close();
          return;
        }
        // Read no more than one bounded block before authenticating and emitting it.
        const length = Math.min(proofBlockBytes, proof.size - offset);
        let block = new Uint8Array(length);
        let filled = 0;
        while (filled < length) {
          const { done, value } = await read(block.subarray(filled));
          if (done || !value?.byteLength) throw new Error('attachment length mismatch');
          filled += value.byteLength;
          block = new Uint8Array(value.buffer as ArrayBuffer, value.byteOffset + value.byteLength - filled, length);
        }
        if (await sha256(block) !== proof.blocks[offset / proofBlockBytes]) throw new Error('attachment bytes mismatch');
        offset += length;
        controller.enqueue(block);
      } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
      }
    },
    cancel() { return reader.cancel(); },
  }, { highWaterMark: 0 });
}

