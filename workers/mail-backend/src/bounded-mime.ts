import PostalMime, { type Email, type PostalMimeOptions } from 'postal-mime';
import { htmlToText } from './html-to-text.ts';
import { rustHtmlToText } from './rust-mime.ts';

// PostalMime 2.7.6 is pinned; parse-mail-equivalence.test.ts fails if the
// internals used here change.

// PostalMime holds every part it decodes several times over: the decoded
// chunks, a Blob of them and the Blob's copy, then for text the decoded string
// and the strings built from it.

export const MIME_OPTIONS = { attachmentEncoding: 'arraybuffer', maxNestingDepth: 32, maxRfc822NestingDepth: 3 } as const;

type PostalChunk = ArrayBuffer | Uint8Array | string;
type PostalDecoder = {
  chunks: PostalChunk[]; decoder?: TextDecoder; remainder?: string; maxChunkSize?: number;
  decodeChunks?(str: string): void; update(line: Uint8Array): void; finalize(): Promise<ArrayBuffer>;
};
type TextEntry = { type: 'text' | 'subMessage'; value: unknown };
type PostalNode = {
  state: string; contentDecoder: PostalDecoder | false; contentTransferEncoding?: { encoding?: string };
  contentType: { multipart?: string | false; parsed?: { value?: string | false; params?: Record<string, string | undefined> } };
  contentDisposition?: { parsed?: { value?: string | false } };
  parentNode?: PostalNode;
  getTextContent(): string;
  headerLines: string[]; headerSize: number;
  childNodes: PostalNode[];
  feed(line: Uint8Array): void;
  processHeaders(): void;
  finalize(): Promise<void>;
  finalizeChildNodes(): Promise<void>;
};
type PostalInternals = {
  root: PostalNode; currentNode: PostalNode; readPos: number; buf: ArrayBuffer; av: Uint8Array; options: PostalMimeOptions; rfc822NestingDepth: number;
  started: boolean; textMap?: Map<unknown, { plain?: TextEntry[]; html?: TextEntry[] }>; textContent?: Record<string, unknown>;
  processLine(line: Uint8Array, isFinal: boolean): Promise<void>; readLine(): { bytes: Uint8Array; done: boolean };
  finalize(): Promise<void>;
  processNodeTree(): Promise<void>; parse(buf: unknown): Promise<Email>;
};
const stock = PostalMime.prototype as unknown as PostalInternals;
const preparedNodes = new WeakSet<PostalNode>();

export type RefusalReason = 'html_to_text' | 'qp_unsplittable' | 'rfc822_encoded' | 'headers' | 'structure';
export class MailParseRefused extends Error {
  readonly reason: RefusalReason;
  constructor(reason: RefusalReason) { super(`Mail parse refused: ${reason}`); this.reason = reason; }
}

class WholeTextNeeded extends Error {
  readonly nodes: HtmlText[];
  constructor(nodes: HtmlText[]) { super('Whole text needed'); this.nodes = nodes; }
}

const MiB = 1024 * 1024;
export const WORKING_SET_BYTES = 45 * MiB;
export const WHOLE_TEXT_COST = 18;
export const TEXT_COSTS = { hr: 110 } as const;
export const MAX_TEXT_COST = WHOLE_TEXT_COST + Math.ceil(TEXT_COSTS.hr / 3);
export const HEADER_LIMITS = {
  lines: 8192, bytes: 448 * 1024, nodeBytes: 256 * 1024,
  addressLine: 1024, addressHeader: 124 * 1024, addresses: 128 * 1024,
  entriesPerAddressHeader: 4096, addressEntries: 8192,
} as const;
export const MAX_MIME_PARTS = 8192;
// The headers PostalMime parses addresses from.
const ADDRESS_HEADERS = new Set(['from', 'sender', 'delivered-to', 'return-path', 'to', 'cc', 'bcc', 'reply-to']);
const ADDRESS_OPERATORS = new Map([['"', '"'], ['(', ')'], ['<', '>'], [':', ';']]);

function checkAddressEntries(value: string, allowGroup = true): number {
  let expected = '';
  let start = 0;
  let count = 0;
  let group = false;
  let angleStart = 0;
  let hasAddress = false;
  const chargeEntry = (end: number) => {
    const entry = value.slice(start, end);
    if (group) return checkAddressEntries(entry, false);
    if (hasAddress) return 0;
    const encoded = entry.includes('=') && entry.includes('?');
    if (!encoded && entry.length * 3 <= HEADER_LIMITS.addressLine) return 0;
    const bytes = utf8.encode(entry.trim()).byteLength;
    // Without an angle address, PostalMime searches the display text for an
    // address. Tokenizing can join folded text into a single search string.
    if (bytes > HEADER_LIMITS.addressLine) throw new MailParseRefused('headers');
    // An encoded word can expand into a list that PostalMime parses again.
    return encoded ? bytes : 0;
  };
  // PostalMime first reads a group through its semicolon, then parses the
  // members.
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (expected) {
      if (expected === '"' && char === '\\') { i++; continue; }
      if (char !== expected) continue;
      // PostalMime keeps this angle token as an address, so it won't reparse
      // the display name as one. Nested '<' can change which text it keeps.
      if (char === '>') {
        const angle = value.slice(angleStart, i);
        hasAddress ||= angle.includes('@') && !angle.includes('<');
      }
      expected = '';
      if (char !== ';') continue;
    }
    if (char === ',' || char === ';') {
      count += chargeEntry(i);
      start = i + 1;
      group = false;
      hasAddress = false;
    } else {
      expected = ADDRESS_OPERATORS.get(char) ?? '';
      if (char === '<') angleStart = i + 1;
      if (char === ':') {
        hasAddress = false;
        if (allowGroup) {
          start = i + 1;
          group = true;
        }
      }
    }
  }
  return count + chargeEntry(value.length);
}

type HeaderField = { bytes: number; longestLine: number; lines: string[] };

export type PartBody = {
  raw: Uint8Array<ArrayBuffer>; start: number; end: number; size: number;
  split: boolean; qp: boolean; passThrough: boolean; decoder: () => PostalDecoder;
};
// How PostalMime turns a part's bytes into text (MimeNode.getTextContent).
export type TextSpec = { charset?: string; flowed: boolean; delSp: boolean };
export type PartSource = { body: PartBody; size: number; calendar?: TextSpec };

type TextNode = { body: PartBody; spec: TextSpec; html: boolean; ordinal: number };
type HtmlText = { ordinal: number; size: number; cost: number; node: PostalNode; token: boolean };
type Context = {
  parts: Map<ArrayBuffer, PartSource>;
  nonce: string; texts: TextNode[];
  pool: number; wholeTextCost: number;
  ordinal: number; whole: ReadonlySet<number>;
  html: HtmlText[];
  plainHtml: number;
  mimeParts: number;
  headers: { lines: number; bytes: number; addresses: number; addressEntries: number };
};

const utf8 = new TextEncoder();
const chunkBytes = (chunk: PostalChunk): Uint8Array => typeof chunk === 'string' ? utf8.encode(chunk)
  : chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk;

// The UTF-8 length of a string chunk, as a Blob stores it.
function chunkSize(chunk: PostalChunk): number {
  if (typeof chunk !== 'string') return chunk.byteLength;
  if (chunk.length <= 64) {
    let ascii = true;
    for (let i = 0; ascii && i < chunk.length; i++) ascii = chunk.charCodeAt(i) < 0x80;
    if (ascii) return chunk.length;
  }
  return utf8.encode(chunk).byteLength;
}

// A decoder emits a chunk per line, or per escape run and literal run of
// quoted-printable.
function* packed(batches: Iterable<PostalChunk[]>): Generator<Uint8Array> {
  let block = new Uint8Array(PACK_BYTES);
  let used = 0;
  for (const chunks of batches) {
    for (const chunk of chunks) {
      if (typeof chunk === 'string') {
        let ascii = chunk.length <= 64 && used + chunk.length <= PACK_BYTES;
        for (let i = 0; ascii && i < chunk.length; i++) ascii = chunk.charCodeAt(i) < 0x80;
        if (ascii) {
          for (let i = 0; i < chunk.length; i++) block[used++] = chunk.charCodeAt(i);
          continue;
        }
      } else if (chunk.byteLength <= 4096 && used + chunk.byteLength <= PACK_BYTES) {
        block.set(chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk, used);
        used += chunk.byteLength;
        continue;
      }
      const bytes = chunkBytes(chunk);
      if (used + bytes.byteLength <= PACK_BYTES) { block.set(bytes, used); used += bytes.byteLength; continue; }
      if (used) { yield block.subarray(0, used); block = new Uint8Array(PACK_BYTES); used = 0; }
      if (bytes.byteLength < PACK_BYTES) { block.set(bytes); used = bytes.byteLength; } else yield bytes;
    }
  }
  if (used) yield block.subarray(0, used);
}

// PostalMime's line reader: a line ends at LF; trailing CR and LF are not part of it.
function* lines(raw: Uint8Array, start: number, end: number): Generator<Uint8Array> {
  for (let pos = start; pos < end;) {
    const first = pos;
    let stop = pos;
    while (pos < end) {
      const c = raw[pos++];
      if (c !== 0x0d && c !== 0x0a) stop = pos;
      if (c === 0x0a) break;
    }
    yield raw.subarray(first, stop);
  }
}

// One line can hold a whole unwrapped base64 body. PostalMime's base64 decoder
// keeps only ASCII base64 characters, and an ASCII byte decodes to itself
// wherever a line is cut, so feeding a long line in pieces yields the same bytes.
const PIECE_BYTES = 64 * 1024;
const PACK_BYTES = 64 * 1024;
function* pieces(line: Uint8Array, size = PIECE_BYTES): Generator<Uint8Array> {
  if (line.byteLength <= size) { yield line; return; }
  for (let offset = 0; offset < line.byteLength; offset += size) yield line.subarray(offset, offset + size);
}

const isHex = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
// Where a quoted-printable string can be cut so that decodeChunks, window by
// window, gives the bytes it gives for the whole. decodeChunks first removes
// soft line breaks (/=\r?\n/g, left to right), which can join an '=' to hex
// digits after it, so the cut is chosen in the string as it is after that
// removal: at a surviving character, with no '=' among the two survivors
// before it (no escape =XX spans the cut, and the window before it does not end
// in a lone '=' or '=X', which PostalMime drops as a first part), the next
// window starting with a valid escape or a character other than '=', and no
// surrogate pair split. No soft line break spans a surviving character, so
// each window removes exactly the breaks the whole does.
export function safeCut(s: string, from: number): number {
  let survivors = 0;
  let last = -1;
  let beforeLast = -1;
  for (let i = 0; i + 2 < s.length;) {
    const c = s.charCodeAt(i);
    if (c === 61) {
      const next = s.charCodeAt(i + 1);
      if (next === 10) { i += 2; continue; }
      if (next === 13 && s.charCodeAt(i + 2) === 10) { i += 3; continue; }
    }
    if (survivors >= from && last !== 61 && beforeLast !== 61 && !(last >= 0xd800 && last <= 0xdbff) &&
        (c !== 61 || (isHex(s.charCodeAt(i + 1)) && isHex(s.charCodeAt(i + 2))))) return i;
    beforeLast = last;
    last = c;
    survivors++;
    i++;
  }
  return -1;
}

const QP_WINDOW = 64 * 1024;
const QP_UNSPLITTABLE = 4 * 1024 * 1024;
// QPDecoder.update for one line: str = remainder + decode(line) + '\n'; under
// maxChunkSize it all stays as the remainder, otherwise decodeChunks(str). The
// line is decoded in pieces (a TextDecoder stream decodes as the whole).
function* qpLine(decoder: PostalDecoder, line: Uint8Array): Generator<void> {
  const text = decoder.decoder!;
  const limit = decoder.maxChunkSize!;
  let pending = decoder.remainder!;
  decoder.remainder = '';
  let whole = true;
  const parts = [...pieces(line)];
  for (let i = 0; i <= parts.length; i++) {
    pending += i < parts.length ? text.decode(parts[i], { stream: i < parts.length - 1 }) : '\n';
    if (pending.length >= limit) whole = false;
    while (!whole && pending.length >= 2 * QP_WINDOW) {
      const cut = safeCut(pending, QP_WINDOW);
      if (cut < 0) {
        if (pending.length > QP_UNSPLITTABLE) throw new MailParseRefused('qp_unsplittable');
        break;
      }
      decoder.decodeChunks!(pending.slice(0, cut));
      pending = pending.slice(cut);
      yield;
    }
  }
  if (whole) { decoder.remainder = pending; return; }
  decoder.decodeChunks!(pending);
  yield;
}

const LONG_QP_LINE = 64 * 1024;
function* feed(decoder: PostalDecoder, line: Uint8Array, body: Pick<PartBody, 'split' | 'qp'>): Generator<PostalChunk[]> {
  const take = () => { const { chunks } = decoder; decoder.chunks = []; return chunks; };
  if (body.qp && line.byteLength > LONG_QP_LINE) {
    for (const _ of qpLine(decoder, line)) yield take();
    return;
  }
  for (const piece of body.split ? pieces(line) : [line]) {
    decoder.update(piece);
    yield take();
  }
}

// The decoded bytes of a body, in order. The decoders' finalize() adds their
// last chunks synchronously before it reads them back from a Blob.
function* decodedChunks(body: PartBody): Generator<Uint8Array> {
  const decoder = body.decoder();
  yield* packed((function* () {
    for (const line of lines(body.raw, body.start, body.end)) yield* feed(decoder, line, body);
    decoder.finalize().catch(() => {});
    const { chunks } = decoder;
    decoder.chunks = [];
    yield chunks;
  })());
}

function* blocks(input: Iterable<Uint8Array>, size = 64 * 1024): Generator<Uint8Array<ArrayBuffer>> {
  let block = new Uint8Array(size);
  let used = 0;
  for (const bytes of input) {
    for (let offset = 0; offset < bytes.byteLength;) {
      const count = Math.min(size - used, bytes.byteLength - offset);
      block.set(bytes.subarray(offset, offset + count), used);
      used += count;
      offset += count;
      if (used === size) { yield block; block = new Uint8Array(size); used = 0; }
    }
  }
  if (used) yield block.slice(0, used);
}

// getDecoder in PostalMime's decode-strings.js.
const charsetAliases = new Map([['iso-8859-8-i', 'iso-8859-8'], ['iso-8859-8-e', 'iso-8859-8']]);
export function charsetDecoder(charset?: string): TextDecoder {
  let label = (charset || 'utf8').trim().toLowerCase();
  label = charsetAliases.get(label) || label;
  try { return new TextDecoder(label); } catch { return new TextDecoder('windows-1252'); }
}

// MimeNode.getTextContent in pieces: the decoded text, then format=flowed.
const TEXT_BLOCK_BYTES = 256 * 1024;
function* textOf(node: Pick<TextNode, 'body' | 'spec'>): Generator<string> {
  const decoder = charsetDecoder(node.spec.charset);
  function* decoded(): Generator<string> {
    let previous: Uint8Array | null = null;
    for (const block of blocks(decodedChunks(node.body), TEXT_BLOCK_BYTES)) {
      if (previous) { const text = decoder.decode(previous, { stream: true }); if (text) yield text; }
      previous = block;
    }
    const text = decoder.decode(previous ?? new Uint8Array(0));
    if (text) yield text;
  }
  yield* node.spec.flowed ? flowed(decoded(), node.spec.delSp) : decoded();
}

// MimeNode.decodeFlowedText(str, delSp) in pieces: str.split(/\r?\n/) joined by
// '\n', except after an output line that ends with a space and is not '-- '
// (with delSp that space is dropped), then .replace(/^ /gm, '').
function* flowed(input: Iterable<string>, delSp: boolean): Generator<string> {
  let length = 0;
  let head = '';
  let held = 0;
  let cr = false;
  let lineStart = true;
  const out: string[] = [];
  // .replace(/^ /gm, ''): a space at the start or after \n, \r, U+2028, U+2029.
  const emit = (text: string) => {
    if (!text) return;
    let kept = text.replace(/([\n\r\u2028\u2029]) /g, '$1');
    if (lineStart && kept.charCodeAt(0) === 32) kept = kept.slice(1);
    lineStart = /[\n\r\u2028\u2029]$/.test(text);
    if (kept) out.push(kept);
  };
  const release = () => {
    for (; held > 0; held -= PIECE_BYTES) emit(' '.repeat(Math.min(held, PIECE_BYTES)));
    held = 0;
  };
  const append = (text: string) => {
    if (!text) return;
    if (length < 4) head = (head + text).slice(0, 4);
    length += text.length;
    let end = text.length;
    while (end > 0 && text.charCodeAt(end - 1) === 32) end--;
    if (end === 0) { held += text.length; return; }
    release();
    emit(text.slice(0, end));
    held = text.length - end;
  };
  const separator = () => {
    if (held && !(length === 3 && head === '-- ')) {
      if (!delSp) return;
      held--;
      length--;
      if (length < 4) head = head.slice(0, length);
      return;
    }
    release();
    emit('\n');
    length = 0;
    head = '';
  };
  for (let chunk of input) {
    if (cr) { chunk = `\r${chunk}`; cr = false; }
    if (chunk.endsWith('\r')) { cr = true; chunk = chunk.slice(0, -1); }
    const parts = chunk.split(/\r?\n/);
    for (let i = 0; i < parts.length; i++) {
      if (i) separator();
      append(parts[i]);
    }
    yield* out.splice(0);
  }
  if (cr) append('\r');
  release();
  yield* out.splice(0);
}

// textToHtml(str) without its <div> wrapper: escapeHtml(str) (trim, then
// &#xNN; for <>"'?&) with each \n as <br />.
function* textToHtml(node: TextNode): Generator<string> {
  let first = -1;
  let last = -1;
  let offset = 0;
  for (const text of textOf(node)) {
    if (first < 0) { const at = text.search(/\S/); if (at >= 0) first = offset + at; }
    const tail = /\S\s*$/.exec(text);
    if (tail) last = offset + tail.index;
    offset += text.length;
  }
  if (first < 0) return;
  offset = 0;
  for (const text of textOf(node)) {
    const from = Math.max(first - offset, 0);
    const to = Math.min(last + 1 - offset, text.length);
    offset += text.length;
    if (from >= to) { if (offset > last) break; continue; }
    yield text.slice(from, to).replace(/[<>"'?&]/g, c => `&#x${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')};`)
      .replace(/\n/g, '<br />');
  }
}

// A calendar part's content: textEncoder.encode(text.replace(/\r?\n/g, '\n').replace(/\n*$/, '\n')).
function* calendarBytes(body: PartBody, spec: TextSpec): Generator<Uint8Array> {
  let cr = false;
  let breaks = 0;
  const newlines = function* (count: number) {
    for (; count > 0; count -= PIECE_BYTES) yield utf8.encode('\n'.repeat(Math.min(count, PIECE_BYTES)));
  };
  for (let text of textOf({ body, spec })) {
    if (cr) { text = `\r${text}`; cr = false; }
    if (text.endsWith('\r')) { cr = true; text = text.slice(0, -1); }
    text = text.replace(/\r\n/g, '\n');
    let trailing = 0;
    while (trailing < text.length && text.charCodeAt(text.length - 1 - trailing) === 10) trailing++;
    if (trailing === text.length) { breaks += trailing; continue; }
    yield* newlines(breaks);
    yield utf8.encode(text.slice(0, text.length - trailing));
    breaks = trailing;
  }
  if (cr) { yield* newlines(breaks); yield utf8.encode('\r'); }
  yield utf8.encode('\n');
}

export function* sourceBlocks(source: PartSource): Generator<Uint8Array<ArrayBuffer>> {
  let total = 0;
  for (const block of blocks(source.calendar ? calendarBytes(source.body, source.calendar) : decodedChunks(source.body))) {
    total += block.byteLength;
    if (total > source.size) throw new Error('Attachment size changed on decode');
    yield block;
  }
  if (total !== source.size) throw new Error('Attachment size changed on decode');
}

export function sourceBytes(source: PartSource): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(source.size);
  let offset = 0;
  for (const block of sourceBlocks(source)) { bytes.set(block, offset); offset += block.byteLength; }
  return bytes;
}

// Which part PostalMime reads how, by the rules of its processNodeTree walk.
type Kind = 'attachment' | 'rfc822' | 'text' | 'calendar';
function kindOf(node: PostalNode): Kind {
  const type = node.contentType.parsed?.value;
  if (type === 'message/rfc822') return 'rfc822';
  if ((type === 'text/plain' || type === 'text/html') && node.contentDisposition?.parsed?.value !== 'attachment') return 'text';
  return type === 'text/calendar' || type === 'application/ics' ? 'calendar' : 'attachment';
}

const nestedParts = new WeakMap<ArrayBuffer, { parser: BoundedParser; body: PartBody }>();

class MeasuringDecoder {
  private start = -1;
  private end = -1;
  private size = 0;
  private readonly parser: BoundedParser;
  private readonly node: PostalNode;
  private readonly inner: PostalDecoder;
  private readonly kind: Kind;
  private readonly split: boolean;
  private readonly qp: boolean;
  private readonly expansion: Expansion | null;
  constructor(parser: BoundedParser, node: PostalNode, inner: PostalDecoder, kind: Kind) {
    this.parser = parser; this.node = node; this.inner = inner; this.kind = kind;
    // MimeNode.setupContentDecoder's own test for base64.
    this.split = /base64/i.test(node.contentTransferEncoding?.encoding ?? '');
    this.qp = typeof inner.decodeChunks === 'function';
    this.expansion = kind === 'text' && node.contentType.parsed?.value === 'text/html'
      ? new Expansion(/^utf-16(le)?$/i.test(node.contentType.parsed?.params?.charset ?? '') ? 'le' : /^utf-16be$/i.test(node.contentType.parsed?.params?.charset ?? '') ? 'be' : null)
      : null;
  }

  update(line: Uint8Array): void {
    if (this.start < 0) this.start = line.byteOffset;
    else if (line.byteOffset !== this.end) throw new MailParseRefused('structure');
    // PostalMime has already read past this line's LF.
    this.end = (this.parser as unknown as PostalInternals).readPos;
    for (const chunks of feed(this.inner, line, { split: this.split, qp: this.qp })) {
      for (const chunk of chunks) {
        this.size += chunkSize(chunk);
        this.expansion?.add(chunk);
      }
    }
  }

  async finalize(): Promise<ArrayBuffer> {
    this.inner.finalize().catch(() => {});
    for (const chunk of this.inner.chunks) {
      this.size += chunkSize(chunk);
      this.expansion?.add(chunk);
    }
    this.inner.chunks = [];
    const { inner, parser, node } = this;
    const Decoder = inner.constructor as new (options: { decoder?: TextDecoder }) => PostalDecoder;
    const text = inner.decoder;
    const decoder = () => new Decoder({ decoder: text && new TextDecoder(text.encoding, { fatal: text.fatal, ignoreBOM: text.ignoreBOM }) });
    const body: PartBody = { raw: parser.raw, start: Math.max(this.start, 0), end: Math.max(this.end, 0), size: this.size,
      split: this.split, qp: this.qp, passThrough: !('remainder' in inner), decoder };
    const { context } = parser;
    if (this.kind === 'text' || this.kind === 'calendar') {
      const ordinal = context.ordinal++;
      const html = this.kind === 'text' && node.contentType.parsed?.value === 'text/html';
      const cost = this.size && context.wholeTextCost * this.size + (this.expansion?.cost ?? 0);
      const record = { ordinal, size: this.size, cost, node, token: false };
      if (html) context.html.push(record);
      const params = node.contentType.parsed?.params ?? {};
      const spec = { charset: params.charset, flowed: /^flowed$/i.test(params.format ?? ''), delSp: /^yes$/i.test(params.delsp ?? '') };
      // A calendar part is never decoded whole: PostalMime's rewrite of its
      // trailing newlines (/\n*$/) is quadratic.
      // On retry, stream unreserved text so encoded forwards can use the remaining pool.
      const retry = context.whole.size > 0;
      const whole = this.kind !== 'calendar' && (retry ? context.whole.has(ordinal) : cost <= context.pool);
      if (whole) {
        if (!retry) context.pool -= cost;
        if (this.size && spec.flowed) {
          // PostalMime's decodeFlowedText is quadratic (it re-joins the text
          // per line).
          let text: string | undefined;
          node.getTextContent = () => text ??= Array.from(textOf({ body, spec })).join('');
        }
        if (html && this.size) linearHtmlToText(node);
        else if (this.kind === 'text' && this.size) {
          if (context.plainHtml + this.size > WHOLE_PLAIN_HTML_BYTES) wholePlain(node, context, { body, spec, html: false, ordinal });
          else context.plainHtml += this.size;
        }
        return sourceBytes({ body, size: this.size }).buffer;
      }
      const empty = textOf({ body, spec }).next().done;
      const token = empty ? '' : tokenFor(context, { body, spec, html, ordinal });
      record.token = token !== '';
      node.getTextContent = () => token;
      return new ArrayBuffer(0);
    }
    const stand = new ArrayBuffer(0);
    context.parts.set(stand, { body, size: this.size });
    if (this.kind === 'rfc822') nestedParts.set(stand, { parser, body });
    return stand;
  }
}

// PostalMime converts an HTML part's text with its own htmlToText, whose
// regular expressions backtrack.
function linearHtmlToText(node: PostalNode): void {
  const read = node.getTextContent.bind(node);
  let text: string | undefined;
  let converted: string | undefined;
  const whole = () => text ??= read();
  const plain = { replace: () => plain, toString: () => converted ??= convertHtml(whole()) };
  const value = { replace: () => plain, toString: whole };
  node.getTextContent = () => value as unknown as string;
}

const convertHtml = (html: string) => rustHtmlToText(html) ?? htmlToText(html);

class Expansion {
  private lt = 0;
  private h = 0;
  private r = 0;
  private readonly utf16: 'le' | 'be' | null;
  private odd = -1;
  constructor(utf16: 'le' | 'be' | null) { this.utf16 = utf16; }
  get cost(): number { return TEXT_COSTS.hr * Math.min(this.lt, this.h, this.r); }
  add(chunk: PostalChunk): void {
    if (typeof chunk === 'string') {
      for (let i = 0; i < chunk.length; i++) this.unit(chunk.charCodeAt(i));
      return;
    }
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (!this.utf16) {
      for (let i = 0; i < bytes.length; i++) this.unit(bytes[i]);
      return;
    }
    for (let i = 0; i < bytes.length; i++) {
      if (this.odd < 0) { this.odd = bytes[i]; continue; }
      this.unit(this.utf16 === 'le' ? this.odd | bytes[i] << 8 : this.odd << 8 | bytes[i]);
      this.odd = -1;
    }
  }
  private unit(c: number): void {
    if (c === 0x3c) this.lt++;
    else if (c === 0x68) this.h++;
    else if (c === 0x72) this.r++;
  }
}

const WHOLE_PLAIN_HTML_BYTES = 64 * 1024;
// PostalMime calls escapeHtml(text) = text.trim().replace(...),
// then .replace(/\n/g, '<br />') and puts the result between '<div>' and
// '</div>'.
function wholePlain(node: PostalNode, context: Context, text: TextNode): void {
  const read = node.getTextContent.bind(node);
  let whole: string | undefined;
  let token: string | undefined;
  const escaped = { replace: () => escaped, toString: () => token ??= tokenFor(context, text) };
  const trimmed = { replace: () => escaped };
  const value = { trim: () => trimmed, toString: () => whole ??= read() };
  node.getTextContent = () => value as unknown as string;
}

// A multipart node's own body (preamble) is never part of the results.
class DiscardingDecoder {
  chunks: PostalChunk[] = [];
  update(): void {}
  async finalize(): Promise<ArrayBuffer> { return new ArrayBuffer(0); }
}

// PostalMime's trim, escaping and joins leave tokens as they are.
function tokenFor(context: Context, node: TextNode): string {
  return `\uE000${context.nonce}:${context.texts.push(node) - 1}\uE001`;
}

class BoundedParser extends PostalMime {
  readonly context: Context;
  readonly raw: Uint8Array<ArrayBuffer>;
  private range: { start: number; end: number } | null = null;
  private readonly depth: number;
  constructor(context: Context, raw: Uint8Array<ArrayBuffer>, options: PostalMimeOptions = MIME_OPTIONS, depth = 0) {
    // PostalMime takes the rfc822 nesting depth as its second argument.
    super(...[options, depth] as unknown as [PostalMimeOptions]);
    this.context = context;
    this.raw = raw;
    this.depth = depth;
    this.prepareNode((this as unknown as PostalInternals).root);
  }

  parseRange(buf: ArrayBuffer, start: number, end: number): Promise<Email> {
    if (start >= end) return this.parse(new ArrayBuffer(0));
    this.range = { start, end };
    return this.parse(buf);
  }

  readLine(): { bytes: Uint8Array; done: boolean } {
    const self = this as unknown as PostalInternals;
    if (this.range) {
      self.av = new Uint8Array(self.buf, 0, this.range.end);
      self.readPos = this.range.start;
      this.range = null;
    }
    return stock.readLine.call(this);
  }

  async processLine(line: Uint8Array, isFinal: boolean): Promise<void> {
    const self = this as unknown as PostalInternals;
    const before = self.currentNode;
    await stock.processLine.call(this, line, false);
    const node = self.currentNode;
    // A closing boundary can return to an existing parent.
    if (node !== before && !preparedNodes.has(node)) this.prepareNode(node);
    if (isFinal) await stock.finalize.call(this);
  }

  private prepareNode(node: PostalNode): void {
    if (++this.context.mimeParts > MAX_MIME_PARTS) throw new MailParseRefused('structure');
    preparedNodes.add(node);
    const { feed, processHeaders } = node;
    const fields: string[] = [];
    let field: HeaderField | undefined;
    const flush = () => {
      if (!field) return;
      const folded = field.lines.join('\n');
      this.checkAddressField(field, folded);
      fields.push(folded);
      field = undefined;
    };
    node.feed = line => {
      if (node.state !== 'header' || !line.length) return feed.call(node, line);
      const { headers } = this.context;
      if (++headers.lines > HEADER_LIMITS.lines || (headers.bytes += line.length) > HEADER_LIMITS.bytes ||
        node.headerSize + line.length > HEADER_LIMITS.nodeBytes) throw new MailParseRefused('headers');
      feed.call(node, line);
      const text = node.headerLines.pop()!;
      if (!/^\s/.test(text)) flush();
      field ??= { bytes: 0, longestLine: 0, lines: [] };
      field.bytes += line.length;
      field.longestLine = Math.max(field.longestLine, line.length);
      field.lines.push(text);
    };
    node.processHeaders = () => {
      flush();
      // Stock sees one entry per field, so its backward continuation pass
      // never splices or joins them.
      node.headerLines = fields;
      processHeaders.call(node);
      node.headerLines = [];
      fields.length = 0;
      node.feed = feed;
      node.processHeaders = processHeaders;
      const decoder = node.contentDecoder;
      if (decoder) {
        node.contentDecoder = (node.contentType.multipart ? new DiscardingDecoder()
          : new MeasuringDecoder(this, node, decoder, kindOf(node))) as unknown as PostalDecoder;
      }
    };
    let finalizedChildren = 0;
    node.finalizeChildNodes = async () => {
      // At each sibling boundary, stock walks all previous children again.
      while (finalizedChildren < node.childNodes.length) {
        await node.childNodes[finalizedChildren].finalize();
        finalizedChildren++;
      }
    };
  }

  private checkAddressField(field: HeaderField, folded: string): void {
    const unfolded = folded.replace(/\s+/g, ' ');
    const colon = unfolded.indexOf(':');
    const name = (colon < 0 ? unfolded : unfolded.slice(0, colon)).trim().toLowerCase();
    if (!ADDRESS_HEADERS.has(name)) return;
    const { headers } = this.context;
    headers.addresses += field.bytes;
    if (field.longestLine > HEADER_LIMITS.addressLine || field.bytes > HEADER_LIMITS.addressHeader || headers.addresses > HEADER_LIMITS.addresses) {
      throw new MailParseRefused('headers');
    }
    const value = colon < 0 ? '' : unfolded.slice(colon + 1).trim();
    let entries = 1;
    for (let i = 0; i < value.length; i++) {
      if (value[i] === ',' || value[i] === ';') entries++;
    }
    entries += checkAddressEntries(value);
    headers.addressEntries += entries;
    if (entries > HEADER_LIMITS.entriesPerAddressHeader || headers.addressEntries > HEADER_LIMITS.addressEntries) {
      throw new MailParseRefused('headers');
    }
  }

  async processNodeTree(): Promise<void> {
    await stock.processNodeTree.call(this);
    // An entry without plain text gets htmlToText of its HTML when the message
    // has plain text elsewhere. The outermost parser's textMap holds the entries
    // of every nested parser.
    if (this.depth) return;
    const self = this as unknown as PostalInternals;
    if (!self.textContent || !('plain' in self.textContent)) return;
    const needed = this.context.html.filter(({ node }) => {
      // The walk's selector: the nearest multipart/alternative ancestor, or the part.
      let selector = node;
      for (let parent = node.parentNode; parent; parent = parent.parentNode) {
        if (parent.contentType.multipart === 'alternative') { selector = parent; break; }
      }
      const entry = self.textMap?.get(selector);
      // Whole HTML wraps the decoded string. Streamed HTML is a token or ''.
      return entry !== undefined && !entry.plain && String(node.getTextContent()) !== '';
    });
    if (needed.some(({ token }) => token)) throw new WholeTextNeeded(needed);
  }
}

// PostalMime parses an inline message/rfc822 part with a new PostalMime of its
// own over the part's content.
const stockParse = stock.parse;
stock.parse = async function (this: PostalInternals, buf: unknown): Promise<Email> {
  const nested = buf instanceof ArrayBuffer ? nestedParts.get(buf) : undefined;
  if (!nested) return stockParse.call(this, buf);
  const { parser: outer, body } = nested;
  const { context } = outer;
  let parsed: Email;
  let parser: BoundedParser;
  if (body.passThrough) {
    // Pass-through content is each line followed by LF: the same lines.
    parser = new BoundedParser(context, outer.raw, this.options, this.rfc822NestingDepth);
    parsed = await parser.parseRange((outer as unknown as PostalInternals).buf, body.start, body.end);
  } else {
    if (2 * body.size > context.pool) throw new MailParseRefused('rfc822_encoded');
    context.pool -= 2 * body.size;
    const content = sourceBytes({ body, size: body.size });
    parser = new BoundedParser(context, content, this.options, this.rfc822NestingDepth);
    parsed = await parser.parse(content.buffer);
  }
  this.started = true;
  this.textMap = (parser as unknown as PostalInternals).textMap;
  // PostalMime reads of a nested message's text and HTML only whether they are
  // empty; the entries, merged into the outer textMap, carry the text itself.
  (parser as unknown as PostalInternals).textContent = undefined;
  if (parsed.text) parsed.text = ' ';
  if (parsed.html) parsed.html = ' ';
  return parsed;
};

export type TextResult = { template: string; whole?: string; chunks(): Generator<string> };

function expand(context: Context, template: string | undefined, html: boolean): TextResult {
  const value = template ?? '';
  const pattern = new RegExp(`\uE000${context.nonce}:(\\d+)\uE001`, 'g');
  return {
    template: value,
    ...value.includes(`\uE000${context.nonce}:`) ? {} : { whole: value },
    *chunks() {
      let at = 0;
      for (const match of value.matchAll(pattern)) {
        if (match.index > at) yield value.slice(at, match.index);
        at = match.index + match[0].length;
        const node = context.texts[Number(match[1])];
        // A plain node's text reaches the HTML result only through textToHtml,
        // and an HTML node's text the plain result only through htmlToText.
        if (html && !node.html) yield* textToHtml(node);
        else if (html === node.html) yield* textOf(node);
        else throw new Error('Unexpected text token');
      }
      if (at < value.length) yield value.slice(at);
    },
  };
}

export type BoundedMime = {
  parsed: Email;
  contents: Array<Uint8Array<ArrayBuffer> | PartSource>;
  text: TextResult; html: TextResult;
};

export function decodedAttachment(content: unknown): Uint8Array<ArrayBuffer> {
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  // PostalMime emits calendar parts as views even in arraybuffer mode.
  if (content instanceof Uint8Array && content.buffer instanceof ArrayBuffer) {
    return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  }
  throw new Error('Invalid decoded attachment');
}

export type BoundedOptions = { textPool: number; wholeTextCost?: number };
export const INDEX_OPTIONS = { workingSet: WORKING_SET_BYTES, wholeTextCost: WHOLE_TEXT_COST };
export const indexOptions = (rawBytes: number): BoundedOptions =>
  ({ textPool: Math.max(0, INDEX_OPTIONS.workingSet - rawBytes), wholeTextCost: INDEX_OPTIONS.wholeTextCost });

export async function boundedMime(raw: Uint8Array<ArrayBuffer>, options = indexOptions(raw.byteLength)): Promise<BoundedMime> {
  const cost = options.wholeTextCost ?? WHOLE_TEXT_COST;
  try {
    return await boundedParse(raw, options.textPool, cost, new Set());
  } catch (error) {
    if (!(error instanceof WholeTextNeeded)) throw error;
    const reserved = error.nodes.reduce((total, node) => total + node.cost, 0);
    if (reserved > options.textPool) throw new MailParseRefused('html_to_text');
    try {
      return await boundedParse(raw, options.textPool - reserved, cost, new Set(error.nodes.map(({ ordinal }) => ordinal)));
    } catch (again) {
      throw again instanceof WholeTextNeeded ? new MailParseRefused('html_to_text') : again;
    }
  }
}

async function boundedParse(raw: Uint8Array<ArrayBuffer>, pool: number, wholeTextCost: number, whole: ReadonlySet<number>): Promise<BoundedMime> {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => byte.toString(16).padStart(2, '0')).join('');
  const context: Context = { parts: new Map(), nonce, texts: [], pool, wholeTextCost, ordinal: 0, whole, html: [],
    plainHtml: 0, mimeParts: 0, headers: { lines: 0, bytes: 0, addresses: 0, addressEntries: 0 } };
  const parser = new BoundedParser(context, raw);
  // A whole-buffer view is parsed in place; PostalMime copies any other view.
  const input = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength ? raw.buffer : raw;
  const parsed = await parser.parse(input);
  const calendar = new RegExp(`^\uE000${nonce}:(\\d+)\uE001\n$`);
  const contents = parsed.attachments.map((attachment): Uint8Array<ArrayBuffer> | PartSource => {
    const { content } = attachment;
    if (content instanceof ArrayBuffer) return context.parts.get(content) ?? decodedAttachment(content);
    const bytes = decodedAttachment(content);
    const match = bytes.byteLength < 64 ? calendar.exec(new TextDecoder().decode(bytes)) : null;
    if (!match) return bytes;
    const { body, spec } = context.texts[Number(match[1])];
    let size = 0;
    for (const block of calendarBytes(body, spec)) size += block.byteLength;
    return { body, size, calendar: spec };
  });
  return { parsed, contents, text: expand(context, parsed.text, false), html: expand(context, parsed.html, true) };
}

export type ViewPart = {
  size: number;
  head(bytes: number): Uint8Array<ArrayBuffer>;
  blocks(): Generator<Uint8Array<ArrayBuffer>>;
};

const BLOCK_BYTES = 64 * 1024;
function viewPart(content: Uint8Array<ArrayBuffer> | PartSource): ViewPart {
  if (content instanceof Uint8Array) {
    return {
      size: content.byteLength,
      head: bytes => content.slice(0, bytes),
      *blocks() { for (let offset = 0; offset < content.byteLength; offset += BLOCK_BYTES) yield content.slice(offset, offset + BLOCK_BYTES); },
    };
  }
  return {
    size: content.size,
    head(bytes) {
      const head = new Uint8Array(Math.min(bytes, content.size));
      let offset = 0;
      for (const block of sourceBlocks(content)) {
        if (offset === head.byteLength) break;
        const count = Math.min(block.byteLength, head.byteLength - offset);
        head.set(block.subarray(0, count), offset);
        offset += count;
      }
      return head;
    },
    blocks: () => sourceBlocks(content),
  };
}

export type ViewMime = BoundedMime & { parts: ViewPart[] };

export async function viewMime(raw: Uint8Array<ArrayBuffer>, options = indexOptions(raw.byteLength)): Promise<ViewMime> {
  try {
    const bounded = await boundedMime(raw, options);
    return { ...bounded, parts: bounded.contents.map(viewPart) };
  } catch (error) {
    if (error instanceof MailParseRefused) console.error(JSON.stringify({ code: 'mail_view_refused', reason: error.reason }));
    throw error;
  }
}
