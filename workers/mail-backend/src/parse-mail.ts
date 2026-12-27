import { ChunkedHtmlParser, type AttributeUse, type ValueReader } from './html-chunks.ts';
import { addressParser, type Address, type Email } from 'postal-mime';
import { boundedMime, MailParseRefused, sourceBlocks, viewMime, type PartSource, type TextResult } from './bounded-mime.ts';
import { sha256 } from './bytes.ts';
import { bodyFromChunks } from './mail-text.ts';
import { parseObjectKey } from './object-key.ts';
import { indexedAttachmentName, isSafeMessageId, shortenedAttachmentName, threadingHeaders, type ThreadingHeaders } from '../../../contracts/mail-api/src/headers.ts';
import { LIMITS } from '../../../contracts/mail-api/src/limits.ts';
import type { Address as WireAddress } from '../../../contracts/mail-api/src/wire.ts';
import { sanitiseCss } from '../../mail-content/src/css.ts';
import { kept as keptElements, maxStyleBytes, removed as removedElements } from '../../mail-content/src/elements.ts';


const EXTERNAL_ATTACHMENT_BYTES = 256 * 1024;
export const MAX_INDEXED_ATTACHMENTS = 512;

function addresses(input: Address[] | undefined): string {
  if (!input) return '';
  return input.flatMap(x => x.group ? x.group.map(y => y.address) : [x.address]).filter(Boolean).join(', ').slice(0, 4096);
}

function bodyStart(bytes: Uint8Array): number | null {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 10) continue;
    if (bytes[i + 1] === 10) return i + 2;
    if (bytes[i + 1] === 13 && bytes[i + 2] === 10) return i + 3;
  }
  return null;
}

function headerIds(value: string | undefined): string[] {
  return value?.slice(0, 8192).match(/<[^<>\s]{1,512}>/g) ?? [];
}

export type MessageDisplay = {
  from: WireAddress; to: WireAddress[]; cc: WireAddress[]; replyTo: WireAddress[];
  hasHtml: boolean; remoteImages: boolean; backgroundsRead?: true; textTruncated: boolean;
  inline: number[]; syntheticPart?: number; replyHeaders: ThreadingHeaders;
  searchFrom: string; searchTo: string; searchSubject: string;
};

export const normalizeSearch = (value: string) => value.normalize('NFKC').toLowerCase();

function wireAddresses(input: Address[] | undefined): WireAddress[] {
  return (input ?? []).flatMap(x => x.group ?? [x]).filter(x => x.address).slice(0, 100)
    .map(x => ({ email: x.address!.slice(0, 512), name: x.name.slice(0, 512) }));
}

export class RawDigestMismatch extends Error { constructor() { super('Raw message digest mismatch'); } }

async function verifyRaw(raw: Uint8Array<ArrayBuffer>, rawKey: string): Promise<void> {
  const key = parseObjectKey(rawKey);
  if (key?.kind !== 'raw') throw new Error('Raw message digest mismatch');
  if (await sha256(raw) !== key.digest) throw new RawDigestMismatch();
}

export async function readMailMime(raw: Uint8Array<ArrayBuffer>, rawKey: string) {
  await verifyRaw(raw, rawKey);
  return viewMime(raw);
}

function hex(digest: ArrayBuffer): string {
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function partDigest(source: PartSource): Promise<string> {
  const stream = new crypto.DigestStream('SHA-256');
  const writer = stream.getWriter();
  const digest = stream.digest;
  digest.catch(() => {});
  try {
    for (const block of sourceBlocks(source)) await writer.write(block);
  } catch (error) {
    await writer.abort(error).catch(() => {});
    throw error;
  }
  await writer.close();
  return hex(await digest);
}

export function partStream(source: PartSource, digest: string): ReadableStream<Uint8Array> {
  const blocks = sourceBlocks(source);
  const check = new crypto.DigestStream('SHA-256');
  const writer = check.getWriter();
  const checked = check.digest;
  checked.catch(() => {});
  let held: Uint8Array<ArrayBuffer> | null = null;
  const stop = (reason: unknown) => writer.abort(reason).catch(() => {});
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const next = await blocks.next();
          if (next.done) {
            await writer.close();
            if (hex(await checked) !== digest) throw new Error('Attachment digest changed on decode');
            if (held) controller.enqueue(held);
            controller.close();
            return;
          }
          await writer.write(next.value);
          const previous = held;
          held = next.value;
          if (previous) { controller.enqueue(previous); return; }
        }
      } catch (error) {
        await stop(error);
        throw error;
      }
    },
    async cancel(reason) { blocks.return(undefined); await stop(reason); },
  }, { highWaterMark: 0 });
}

export async function parseMail(raw: Uint8Array<ArrayBuffer>, rawKey: string, mailApiEnabled = false) {
  const key = parseObjectKey(rawKey)!;
  await verifyRaw(raw, rawKey);
  let bounded: Awaited<ReturnType<typeof boundedMime>>;
  try {
    bounded = await boundedMime(raw);
  } catch (error) {
    if (error instanceof MailParseRefused) console.error({ code: 'mail_parse_refused', reason: error.reason });
    throw error;
  }
  const { parsed, contents, text, html } = bounded;
  // PostalMime keeps only the first From address.
  const fromFields = parsed.headers.filter(header => header.key === 'from');
  const fromMailboxes = fromFields.length === 1
    ? addressParser(fromFields[0].value).flatMap(x => x.group ? x.group : [x]).filter(x => x.address).length : 0;
  const singleFrom = fromMailboxes === 1;
  const part = bodyStart(raw);
  const messageId = headerIds(parsed.messageId)[0] ?? null;
  const dedupeKey = messageId && part !== null ? `${messageId}:${await sha256(raw.subarray(part))}` : `raw/${key.digest}`;
  const subject = (parsed.subject ?? '').slice(0, 4096);
  const subjectNorm = subject.normalize('NFC').trim().replace(/^(?:(?:re|fw|fwd):\s*)+/i, '').toLowerCase();
  const subjectKey = await sha256(new Uint8Array(new TextEncoder().encode(subjectNorm)));
  const body = bodyFromChunks(parsed.text ? text.chunks() : undefined, parsed.html ? html.chunks() : undefined);
  const count = parsed.attachments.length;
  const kept = count > MAX_INDEXED_ATTACHMENTS ? MAX_INDEXED_ATTACHMENTS - 1 : count;
  const sizeOf = (content: Uint8Array | PartSource) => content instanceof Uint8Array ? content.byteLength : content.size;
  const attachments = parsed.attachments.slice(0, kept).map((attachment, index) => {
    const size = sizeOf(contents[index]);
    return {
      part: index + 1,
      name: mailApiEnabled ? indexedAttachmentName(shortenedAttachmentName(attachment.filename ?? '')) : (attachment.filename ?? '').slice(0, 512),
      mimeType: attachment.mimeType.slice(0, 255),
      size,
      external: size >= EXTERNAL_ATTACHMENT_BYTES ? contents[index] : null,
    };
  });
  if (kept < count) {
    let size = 0;
    for (let i = kept; i < count; i++) size += sizeOf(contents[i]);
    attachments.push({ part: kept + 1, name: `(${count - kept} more attachments)`, mimeType: 'application/octet-stream',
      size, external: null });
  }
  const display: MessageDisplay | undefined = mailApiEnabled ? buildDisplay(parsed, text, html, subject, body, kept) : undefined;
  return {
    display,
    size: raw.byteLength, sentDate: parsed.date ?? null, sender: addresses(parsed.from ? [parsed.from] : []),
    to: addresses(parsed.to), cc: addresses(parsed.cc), subject, subjectNorm, subjectKey, body, snippet: body.trim().slice(0, 240),
    messageId, dedupeKey, attachments, visibleParts: kept, singleFrom,
    refs: [...headerIds(parsed.inReplyTo).slice(-1), ...headerIds(parsed.references).slice(-20).reverse()],
  };
}

const remoteImageUrl = /^(?:https?:)?\/\//i;
const space = /[\t\n\f\r ]/;

export function remoteSrcset(value: string): boolean {
  // A srcset URL is one non-whitespace token; interior commas (e.g. in a
  // data URL) belong to that URL. After it, commas separate descriptors.
  let i = 0;
  while (i < value.length) {
    while (i < value.length && (value[i] === ',' || space.test(value[i]))) i++;
    const start = i;
    while (i < value.length && !space.test(value[i])) i++;
    const url = value.slice(start, i);
    if (remoteImageUrl.test(url)) return true;
    if (url.endsWith(',')) continue;
    let parentheses = 0;
    while (i < value.length) {
      const char = value[i++];
      if (char === '(') parentheses++;
      else if (char === ')' && parentheses) parentheses--;
      else if (char === ',' && !parentheses) break;
    }
  }
  return false;
}

// HTML whitespace (the `space` class), by UTF-16 code unit.
const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
const URL_START = 8;

export function srcsetReader(): ValueReader {
  let state: 'between' | 'url' | 'descriptors' = 'between';
  let start = '';
  let last = 0;
  let parentheses = 0;
  let remote = false;
  return {
    add(piece) {
      for (let i = 0; i < piece.length && !remote; i++) {
        const c = piece.charCodeAt(i);
        if (state === 'between') {
          if (c === 0x2c || isSpace(c)) continue;
          state = 'url';
          start = piece[i];
          last = c;
        } else if (state === 'url') {
          if (!isSpace(c)) {
            if (start.length < URL_START) start += piece[i];
            last = c;
          } else if (remoteImageUrl.test(start)) remote = true;
          else if (last === 0x2c) state = 'between';
          else { state = 'descriptors'; parentheses = 0; }
        } else if (c === 0x28) parentheses++;
        else if (c === 0x29 && parentheses) parentheses--;
        else if (c === 0x2c && !parentheses) state = 'between';
      }
    },
    value() {
      if (state === 'url' && remoteImageUrl.test(start)) remote = true;
      return remote ? '//' : '';
    },
  };
}

function styleReader(): ValueReader {
  let css = '';
  return {
    add(piece) { if (css.length <= maxStyleBytes) css += piece; },
    value: () => css.length > maxStyleBytes ? '' : css,
  };
}

export const imageAttributes = (name: string, tag: string): AttributeUse =>
  name === 'src' && tag === 'img' ? 'start' : name === 'srcset' && (tag === 'img' || tag === 'source') ? srcsetReader()
    : name === 'style' && keptElements.has(tag) ? styleReader() : 'none';

const remoteBackground = (css: string, inline: boolean): boolean =>
  /url\(/i.test(css) && sanitiseCss(css, inline).some(part => typeof part !== 'string');

const trackedElements = new Set([...removedElements, 'style']);

function hasRemoteImages(html: Iterable<string>): boolean {
  let remote = false;
  let removed = 0;
  let sheet: ValueReader | null = null;
  const parser = new ChunkedHtmlParser({
    onopentag(name, attrs) {
      remote = (name === 'img' && remoteImageUrl.test(attrs.src?.trimStart() ?? '')) || remoteSrcset(attrs.srcset ?? '') ||
        (!removed && remoteBackground(attrs.style ?? '', true));
      if (remote) parser.pause();
      else if (removedElements.has(name)) removed++;
      else if (name === 'style' && !removed) sheet = styleReader();
    },
    ontext(text) { sheet?.add(text); },
    onclosetag(name, implied) {
      if (removedElements.has(name)) removed--;
      if (name !== 'style' || !sheet) return;
      // The content Worker drops a style element that never ends.
      remote = !implied && remoteBackground(sheet.value(), false);
      sheet = null;
      if (remote) parser.pause();
    },
  }, imageAttributes, 0, trackedElements);
  for (const chunk of html) {
    parser.write(chunk);
    if (remote) return true;
  }
  parser.end();
  return remote;
}

function textOverflows(text: Iterable<string>, limit: number): boolean {
  const buffer = new Uint8Array(limit);
  const encoder = new TextEncoder();
  let offset = 0;
  for (const chunk of text) {
    if (!chunk) continue;
    if (offset === limit) return true;
    const { read, written } = encoder.encodeInto(chunk, buffer.subarray(offset));
    offset += written;
    if (read < chunk.length) return true;
  }
  return false;
}

function buildDisplay(parsed: Email, text: TextResult, html: TextResult, subject: string, body: string, kept: number): MessageDisplay {
  const from = wireAddresses(parsed.from ? [parsed.from] : [])[0] ?? { name: '', email: '' };
  const to = wireAddresses(parsed.to);
  const cc = wireAddresses(parsed.cc);
  const messageIdFields = parsed.headers.filter(header => header.key === 'message-id');
  const parent = messageIdFields.length === 1 ? messageIdFields[0].value.trim() : '';
  const references = parsed.references?.slice(0, 8192)
    .match(/(?<![^\s,)>])<[^<>\s]+>(?![^\s,<(])/g)?.filter(isSafeMessageId) ?? [];
  const encoder = new TextEncoder();
  return {
    from, to, cc, replyTo: wireAddresses(parsed.replyTo), hasHtml: !!parsed.html,
    remoteImages: !!parsed.html && hasRemoteImages(html.chunks()), backgroundsRead: true,
    textTruncated: parsed.text
      ? textOverflows(text.chunks(), LIMITS.messageTextBytes)
      : encoder.encode(body).byteLength >= LIMITS.messageTextBytes - 3,
    inline: parsed.attachments.slice(0, kept).flatMap((a, i) => a.contentId && a.disposition !== 'attachment' ? [i + 1] : []),
    ...(kept < parsed.attachments.length ? { syntheticPart: kept + 1 } : {}),
    replyHeaders: threadingHeaders([...references.slice(0, 1), ...references.slice(Math.max(1, references.length - 10)), isSafeMessageId(parent) ? parent : ''], LIMITS),
    searchFrom: normalizeSearch(`${from.name} ${from.email}`),
    searchTo: normalizeSearch([...to, ...cc].map(a => `${a.name} ${a.email}`).join(' ')),
    searchSubject: normalizeSearch(subject),
  };
}

export type ParsedMail = Awaited<ReturnType<typeof parseMail>>;
