import assert from 'node:assert/strict';
import { test } from 'node:test';
import PostalMime, { type Email } from 'postal-mime';
import { boundedMime, INDEX_OPTIONS, MailParseRefused, sourceBytes, VIEW_PART_BYTES, viewMime, viewTextBudget, type PartSource } from '../src/bounded-mime.ts';
import { MAX_RAW_BYTES, sha256 } from '../src/bytes.ts';
import { parseMail } from '../src/parse-mail.ts';
import { corpusMessage, rng, type Rng } from './fixtures/mail-corpus.ts';
import { CASES } from './fixtures/parse-mail-memory-cases.ts';
import { parseMail as referenceParseMail } from './fixtures/parse-mail-reference.ts';
import { installDigestStream } from './fixtures/digest-stream.ts';

// M3-14b: text parts read in blocks (tokens), calendar parts re-encoded in
// blocks, inline message/rfc822 parts parsed in place and long quoted-printable
// lines decoded in windows must give exactly what PostalMime gives. Here every
// text part is streamed (a text budget of 0), so each message goes through
// those paths, and the expanded text and HTML, every attachment's bytes and
// parseMail's output are compared with the unbounded parse.

installDigestStream();
const OPTIONS = { attachmentEncoding: 'arraybuffer', maxNestingDepth: 32, maxRfc822NestingDepth: 3 } as const;
const STREAMED = { textBudget: 0, stream: true };
const MiB = 1024 ** 2;
const enc = new TextEncoder();
const bytesOf = (text: string) => new Uint8Array(enc.encode(text));
const latin1 = (text: string) => Uint8Array.from(text, c => c.charCodeAt(0) & 0xff);
const keyOf = async (raw: Uint8Array<ArrayBuffer>) => `raw/${await sha256(raw)}/01KBN8ZJ7G0000000000000000`;
const join = (chunks: Iterable<string>) => { let out = ''; for (const chunk of chunks) out += chunk; return out; };
const failure = async (run: () => Promise<unknown>) => {
  try { await run(); return null; } catch (error) { return error; }
};
const bytesOfContent = (content: unknown) => content instanceof ArrayBuffer ? new Uint8Array(content)
  : content instanceof Uint8Array ? new Uint8Array(content.buffer as ArrayBuffer, content.byteOffset, content.byteLength) : assert.fail('content');

type Internals = { textContent?: Record<string, unknown>; textMap?: Map<unknown, { plain?: unknown[]; html?: Array<{ type: string; value: unknown }> }>;
  processNodeTree(): Promise<void> };
// Whether PostalMime, at any nesting level, makes plain text of a non-empty
// HTML part with htmlToText: the one case the streamed parse refuses.
async function needsHtmlToText(raw: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const proto = PostalMime.prototype as unknown as Internals;
  const original = proto.processNodeTree;
  let found = false;
  proto.processNodeTree = async function (this: Internals) {
    await original.call(this);
    if (!this.textContent || !('plain' in this.textContent)) return;
    for (const entry of this.textMap?.values() ?? []) {
      if (!entry.plain && entry.html?.some(({ type, value }) => type === 'text' && value !== '')) found = true;
    }
  };
  try { await PostalMime.parse(raw, OPTIONS).catch(() => {}); } finally { proto.processNodeTree = original; }
  return found;
}

type Tally = { messages: number; texts: number; htmls: number; calendars: number; refused: Record<string, number> };
const tally = (): Tally => ({ messages: 0, texts: 0, htmls: 0, calendars: 0, refused: {} });

type Stock = { stock?: Email; stockError: unknown };
async function stockParse(raw: Uint8Array<ArrayBuffer>): Promise<Stock> {
  let stock: Email | undefined;
  const stockError = await failure(async () => { stock = await PostalMime.parse(raw, OPTIONS); });
  return { stock, stockError };
}

async function assertStreamed(raw: Uint8Array<ArrayBuffer>, label: string, counts: Tally, { stock, stockError }: Stock) {
  counts.messages++;
  let bounded: Awaited<ReturnType<typeof boundedMime>> | undefined;
  const boundedError = await failure(async () => { bounded = await boundedMime(raw, STREAMED); });
  if (boundedError instanceof MailParseRefused) {
    counts.refused[boundedError.reason] = (counts.refused[boundedError.reason] ?? 0) + 1;
    assert.equal(boundedError.reason, 'html_to_text', `${label}: refusal`);
    // PostalMime may fail such a message later on; either way it is not indexed.
    assert.ok(await needsHtmlToText(raw), `${label}: refused without htmlToText of a streamed part`);
    return;
  }
  assert.equal((boundedError as Error | null)?.message, (stockError as Error | null)?.message, `${label}: parse error`);
  if (!stock || !bounded) return;
  const { parsed, contents, text, html } = bounded;
  // The templates are empty exactly when the text is; expanded, they are the text.
  assert.equal(!!parsed.text, !!stock.text, `${label}: text present`);
  assert.equal(!!parsed.html, !!stock.html, `${label}: html present`);
  assert.equal(join(text.chunks()), stock.text ?? '', `${label}: text`);
  assert.equal(join(html.chunks()), stock.html ?? '', `${label}: html`);
  if (parsed.text !== stock.text) counts.texts++;
  if (parsed.html !== stock.html) counts.htmls++;
  const rest = (value: Email) => ({ ...value, text: undefined, html: undefined, attachments: value.attachments.map(({ content: _c, ...a }) => a) });
  assert.deepEqual(rest(parsed), rest(stock), `${label}: PostalMime result`);
  assert.equal(contents.length, stock.attachments.length);
  for (const [i, content] of contents.entries()) {
    const expected = bytesOfContent(stock.attachments[i].content);
    if (content instanceof Uint8Array) { assert.deepEqual(content, expected, `${label}: attachment ${i + 1}`); continue; }
    if (content.calendar) counts.calendars++;
    assert.equal(content.size, expected.byteLength, `${label}: attachment ${i + 1} size`);
    assert.deepEqual(sourceBytes(content), expected, `${label}: attachment ${i + 1} bytes`);
  }
}

// parseMail with every text part streamed against the reference parseMail.
async function assertIndexed(raw: Uint8Array<ArrayBuffer>, label: string) {
  const key = await keyOf(raw);
  const budget = INDEX_OPTIONS.textBudget;
  INDEX_OPTIONS.textBudget = 0;
  try {
    for (const api of [true]) {
      let reference: Awaited<ReturnType<typeof referenceParseMail>> | undefined;
      let current: Awaited<ReturnType<typeof parseMail>> | undefined;
      const referenceError = await failure(async () => { reference = await referenceParseMail(raw, key, api); });
      const currentError = await failure(async () => { current = await parseMail(raw, key, api); });
      if (currentError instanceof MailParseRefused) continue; // checked by assertStreamed
      assert.equal((currentError as Error | null)?.message, (referenceError as Error | null)?.message, `${label}: parseMail error (api ${api})`);
      if (!reference || !current) continue;
      const strip = (value: Awaited<ReturnType<typeof parseMail>>) => ({ ...value, attachments: value.attachments.map(({ external, ...row }) => ({ ...row, stored: !!external })) });
      assert.deepEqual(strip(current), strip(reference), `${label}: parseMail (api ${api})`);
      for (const [i, { external }] of current.attachments.entries()) {
        const expected: unknown = reference.attachments[i].external;
        if (!external || !expected) continue;
        const bytes = external instanceof Uint8Array ? external : sourceBytes(external as PartSource);
        assert.deepEqual(bytes, expected, `${label}: stored part ${i + 1} (api ${api})`);
      }
    }
  } finally {
    INDEX_OPTIONS.textBudget = budget;
  }
}

// The viewing parse returns PostalMime's result, with each part decoded on read.
async function assertViewed(raw: Uint8Array<ArrayBuffer>, label: string, { stock, stockError }: Stock) {
  let viewed: Awaited<ReturnType<typeof viewMime>> | undefined;
  const viewError = await failure(async () => { viewed = await viewMime(raw); });
  assert.equal((viewError as Error | null)?.message, (stockError as Error | null)?.message, `${label}: view parse error`);
  if (!stock || !viewed) return;
  const withoutContent = (value: Email) => ({ ...value, attachments: value.attachments.map(({ content: _c, ...a }) => a) });
  assert.deepEqual(withoutContent(viewed), withoutContent(stock), `${label}: view result`);
  for (const [i, attachment] of viewed.attachments.entries()) {
    const expected = bytesOfContent(stock.attachments[i].content);
    if (expected.byteLength > VIEW_PART_BYTES) continue;
    assert.deepEqual(bytesOfContent(attachment.content), expected, `${label}: viewed attachment ${i + 1}`);
  }
}

async function assertAll(raw: Uint8Array<ArrayBuffer>, label: string, counts: Tally, view = true) {
  const stock = await stockParse(raw);
  await assertStreamed(raw, label, counts, stock);
  await assertIndexed(raw, label);
  if (view) await assertViewed(raw, label, stock);
}

const head = 'From: Sender <sender@example.test>\r\nTo: rcpt@example.test\r\nSubject: Text edge case\r\nMessage-ID: <text@example.test>\r\nMIME-Version: 1.0\r\n';
const mixed = (boundary: string, parts: string[]) => `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n` +
  parts.map(part => `--${boundary}\r\n${part}\r\n`).join('') + `--${boundary}--\r\n`;
const b64 = (bytes: Uint8Array, width = 76) => Buffer.from(bytes).toString('base64').match(new RegExp(`.{1,${width}}`, 'g'))?.join('\r\n') ?? '';
const int = (r: Rng, n: number) => Math.floor(r() * n);
const pick = <T>(r: Rng, items: readonly T[]): T => items[int(r, items.length)];

// Text over several 256 KiB blocks, dense with what the text transforms look
// at: line ends (CRLF, LF, bare CR), trailing and leading spaces, '-- '
// signature lines, Unicode line separators and whitespace, characters textToHtml
// escapes, and multi-byte characters that a block boundary can split. Lines
// are long: PostalMime's format=flowed join copies the text per joined line.
function fuzzText(r: Rng, size: number): string {
  const atoms = ['word', ' ', ' ', '  ', '\r', '--', '\u2028', '\u00A0', '\u3000', '\uFEFF', '<b>', '&amp;', '"', "'", '?',
    'é', '日本', '😀', '\t', '=', '=41'];
  const ends = ['\r\n', '\n', ' \r\n', '  \n', '\r\n-- \r\n', '\r\n\r\n', ' \r\n \r\n', '\r\r\n'];
  let text = pick(r, ['', ' \r\n', '\u3000\n']);
  while (text.length < size) {
    let line = pick(r, ['', ' ', '  ']);
    const width = 100 + int(r, 400);
    while (line.length < width) line += pick(r, atoms);
    text += line + pick(r, ends);
  }
  return text + pick(r, ['', ' ', '\r\n', '\r\n\r\n\n', '  \r\n', '\r', ' '.repeat(300_000)]);
}

test('streamed text matches the unbounded parse on the scaled M3-14b shapes', async t => {
  const counts = tally();
  for (const kind of ['plain-text-body', 'inline-forward', 'calendar', 'qp-escape-dense-lines', 'qp-single-line', 'qp-body', 'qp-long-lines']) {
    await assertAll(new Uint8Array(enc.encode(CASES[kind](320 * 1024))), kind, counts);
  }
  t.diagnostic(JSON.stringify(counts));
  assert.ok(counts.texts >= 3 && counts.calendars >= 1, JSON.stringify(counts));
});

test('streamed text matches the unbounded parse on format=flowed, calendar and textToHtml text', async t => {
  const counts = tally();
  for (let seed = 1; seed <= 4; seed++) {
    const r = rng(seed);
    const text = fuzzText(r, 270_000 + int(r, 60_000));
    const charset = pick(r, ['utf-8', 'utf-16le', 'iso-8859-1', 'windows-1252']);
    const encoded = charset === 'utf-16le' ? new Uint8Array(Buffer.from(text, 'utf16le')) : charset === 'utf-8' ? bytesOf(text) : latin1(text);
    const flowed = pick(r, ['', '; format=flowed', '; format=flowed; delsp=yes', '; format=Flowed; DelSp=Yes']);
    const body = b64(encoded);
    // As a plain body beside an alternative part (its HTML is textToHtml of the text),
    // as a calendar attachment and as an HTML body.
    await assertAll(bytesOf(head + mixed('txt', [`Content-Type: text/plain; charset=${charset}${flowed}\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}`,
      'Content-Type: multipart/alternative; boundary=alt\r\n\r\n--alt\r\nContent-Type: text/plain\r\n\r\nshort\r\n--alt\r\nContent-Type: text/html\r\n\r\n<p>short</p>\r\n--alt--'])),
    `plain ${seed}`, counts);
    await assertAll(bytesOf(head + mixed('cal', ['Content-Type: text/plain\r\n\r\nInvite.',
      `Content-Type: text/calendar; method=request; charset=${charset}${flowed}\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}`])), `calendar ${seed}`, counts);
    await assertAll(bytesOf(`${head}Content-Type: text/html; charset=${charset}\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}\r\n`), `html ${seed}`, counts);
  }
  t.diagnostic(JSON.stringify(counts));
  assert.ok(counts.texts >= 4 && counts.htmls >= 8 && counts.calendars >= 4, JSON.stringify(counts));
});

test('streamed HTML finds remote images and index text across block boundaries', async t => {
  const counts = tally();
  const filler = (n: number) => '<p>caf&eacute; &#x1F600; &amp; text</p>\r\n'.repeat(n);
  // A remote image, an entity and a tag that a 256 KiB block boundary splits.
  for (const [i, html] of [
    `<html><head><title>t</title><style>${'x'.repeat(300_000)}</style></head><body>${filler(10)}<img src="https://example.test/a.png"></body></html>`,
    `${filler(6_000)}<img srcset="data:x,y 1x, https://example.test/b.png 2x">${filler(10)}`,
    `${'<script>'.padEnd(262_141, ' ')}&amp;</script>${filler(10)}<img src="cid:x">`,
    `${'a'.repeat(262_142)}<img\r\nsrc=https://example.test/c.png>`,
    `<p>${' '.repeat(70_000)}</p>${'&nbsp;'.repeat(60_000)}`,
  ].entries()) {
    await assertAll(bytesOf(`${head}Content-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n`), `html ${i}`, counts);
    await assertAll(bytesOf(`${head}Content-Type: multipart/alternative; boundary=alt\r\n\r\n--alt\r\nContent-Type: text/plain\r\n\r\n${'plain '.repeat(20_000)}\r\n` +
      `--alt\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${html.replace(/=/g, '=3D')}\r\n--alt--\r\n`), `alternative ${i}`, counts);
  }
  t.diagnostic(JSON.stringify(counts));
  assert.ok(counts.htmls >= 10, JSON.stringify(counts));
});

test('a streamed HTML part that needs htmlToText is refused, and parses as before within the budget', async () => {
  const raw = bytesOf(head + mixed('mix', ['Content-Type: text/plain\r\n\r\nPlain part.', `Content-Type: text/html\r\n\r\n<p>${'html '.repeat(1000)}</p>`]));
  await assert.rejects(boundedMime(raw, STREAMED), (error: unknown) => error instanceof MailParseRefused && error.reason === 'html_to_text');
  assert.ok(await needsHtmlToText(raw));
  const counts = tally();
  await assertAll(raw, 'mixed within the budget', counts);
  // With the default budget the same message is not refused by parseMail.
  const key = await keyOf(raw);
  assert.deepEqual(await parseMail(raw, key, true), await referenceParseMail(raw, key, true));
});

test('long quoted-printable lines decode in windows to the bytes of the whole', async t => {
  const counts = tally();
  for (let seed = 1; seed <= 6; seed++) {
    const r = rng(1000 + seed);
    const alphabet = ['=', '=', '=4', '=41', '=4a', '=Zz', '=\r', 'A', '1', 'f', 'x', ' ', '\t', '\r', '\xe9', '\xff', '=\t', '=='];
    const lines = Array.from({ length: 1 + int(r, 3) }, () => {
      let line = '';
      const width = pick(r, [100, 70_000, 140_000, 200_000]);
      while (line.length < width) line += pick(r, alphabet);
      return line + pick(r, ['', '=', '=4', ' ']);
    });
    const charset = pick(r, ['utf-8', 'iso-8859-1', 'utf-16le', 'x-unknown']);
    const body = latin1(lines.join(pick(r, ['\r\n', '\n'])));
    const prefix = latin1(head + mixed('qp', ['Content-Type: text/plain\r\n\r\nBody.', `Content-Type: application/octet-stream; charset=${charset}\r\n` +
      'Content-Disposition: attachment; filename=q.bin\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nPLACEHOLDER']).split('PLACEHOLDER')[0]);
    const raw = new Uint8Array(prefix.byteLength + body.byteLength + 8);
    raw.set(prefix);
    raw.set(body, prefix.byteLength);
    raw.set(latin1('\r\n--qp--'), prefix.byteLength + body.byteLength);
    await assertAll(raw, `qp attachment ${seed}`, counts);
    // The same lines as a text body.
    await assertAll(new Uint8Array([...latin1(`${head}Content-Type: text/plain; charset=${charset}\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n`), ...body]),
      `qp body ${seed}`, counts);
  }
  t.diagnostic(JSON.stringify(counts));
});

test('a quoted-printable line with no safe place to cut is refused', async () => {
  const raw = bytesOf(head + mixed('qp', ['Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n' + '='.repeat(5 * MiB)]));
  await assert.rejects(boundedMime(raw), (error: unknown) => error instanceof MailParseRefused && error.reason === 'qp_unsplittable');
  await assert.rejects(parseMail(raw, await keyOf(raw), true), /qp_unsplittable/);
});

test('inline message/rfc822 parts parse in place, nested, encoded and empty', async t => {
  const counts = tally();
  const inner = (depth: number): string => depth === 0
    ? `Subject: Innermost\r\nFrom: a@example.test\r\n${mixed('in0', [`Content-Type: text/plain; format=flowed\r\n\r\n${'flowed text \r\n'.repeat(3_000)}`,
      `Content-Type: application/pdf\r\nContent-Disposition: attachment; filename=p.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(bytesOf('pdf'.repeat(30_000)))}`,
      `Content-Type: text/calendar\r\n\r\nBEGIN:VCALENDAR\r\n${'X:y\r\n'.repeat(15_000)}END:VCALENDAR\r\n`])}`
    : `Subject: Level ${depth}\r\nFrom: l${depth}@example.test\r\n${mixed(`l${depth}`, [`Content-Type: text/plain\r\n\r\nlevel ${depth}`, `Content-Type: message/rfc822\r\n\r\n${inner(depth - 1)}`])}`;
  for (const [name, raw] of Object.entries({
    nested: bytesOf(head + mixed('top', ['Content-Type: text/plain\r\n\r\nSee below.', `Content-Type: message/rfc822\r\nContent-Disposition: inline\r\n\r\n${inner(2)}`])),
    'past the depth limit': bytesOf(head + mixed('top', [`Content-Type: message/rfc822\r\n\r\n${inner(3)}`])),
    'LF line ends': bytesOf((head + mixed('top', [`Content-Type: message/rfc822\r\n\r\n${inner(1)}`])).replace(/\r\n/g, '\n')),
    'bare CR in lines': bytesOf(head + mixed('top', [`Content-Type: message/rfc822\r\n\r\nSubject: x\r\r\n\r\nbody\rline\r\r\n${'z'.repeat(70_000)}\r`])),
    'base64 encoded': bytesOf(head + mixed('top', [`Content-Type: message/rfc822\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(bytesOf(inner(1)))}`])),
    'quoted-printable encoded': bytesOf(head + mixed('top', [`Content-Type: message/rfc822\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${inner(0).replace(/=/g, '=3D')}`])),
    empty: bytesOf(head + mixed('top', ['Content-Type: message/rfc822\r\n\r\n', 'Content-Type: text/plain\r\n\r\nafter'])),
    'no final line end': bytesOf(`${head}Content-Type: message/rfc822\r\n\r\nSubject: last\r\n\r\n${'end '.repeat(70_000)}`),
    'delivery report': bytesOf(head.replace('MIME-Version: 1.0\r\n', '') + 'Content-Type: multipart/report; report-type=delivery-status; boundary="dsn"\r\n\r\n' +
      `--dsn\r\nContent-Type: message/delivery-status\r\n\r\nAction: failed\r\n--dsn\r\nContent-Type: message/rfc822\r\n\r\n${inner(0)}\r\n--dsn--\r\n`),
    'large preamble and epilogue': bytesOf(`${head}Content-Type: multipart/mixed; boundary=pre\r\n\r\n${'preamble\r\n'.repeat(5_000)}--pre\r\n` +
      `Content-Type: text/plain\r\n\r\nbody\r\n--pre--\r\n${'epilogue\r\n'.repeat(5_000)}`),
  })) {
    const started = performance.now();
    await assertAll(raw, name, counts);
    t.diagnostic(`${name}: ${Math.round(performance.now() - started)} ms`);
  }
  t.diagnostic(JSON.stringify(counts));
  assert.ok(counts.texts >= 5 && counts.calendars >= 3, JSON.stringify(counts));
});

test('an encoded inline message/rfc822 over 4 MiB is refused', async () => {
  const inner = `Subject: big\r\n\r\n${'line of the inner message\r\n'.repeat(Math.ceil(4.2 * MiB / 27))}`;
  const raw = bytesOf(head + mixed('top', [`Content-Type: message/rfc822\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(bytesOf(inner))}`]));
  await assert.rejects(boundedMime(raw), (error: unknown) => error instanceof MailParseRefused && error.reason === 'rfc822_encoded');
});

test('the viewing parse refuses text over its budget and decodes no part over its limit', async () => {
  // 10 MiB of text in a 10 MiB message is over the budget of (45 - 10) / 4 MiB.
  const raw = bytesOf(`${head}Content-Type: text/plain\r\n\r\n${'a viewed line of text\r\n'.repeat(Math.ceil(10 * MiB / 23))}`);
  assert.ok(viewTextBudget(raw.byteLength) < 9 * MiB);
  const logged: unknown[] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => { logged.push(...args); };
  try {
    await assert.rejects(viewMime(raw), (error: unknown) => error instanceof MailParseRefused && error.reason === 'text_too_large');
  } finally { console.error = log; }
  assert.deepEqual(logged, [JSON.stringify({ code: 'mail_view_refused', reason: 'text_too_large' })]);
  assert.ok(raw.byteLength < MAX_RAW_BYTES);
  // A part over the limit parses, and is refused when its bytes are read.
  const big = bytesOf(head + mixed('big', ['Content-Type: text/plain\r\n\r\nBig part.',
    `Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=big.bin\r\n\r\n${'0123456789abcde\r\n'.repeat(Math.ceil(VIEW_PART_BYTES / 16) + 1)}`]));
  const mime = await viewMime(big);
  assert.equal(mime.text, 'Big part.\n');
  const partLog: unknown[] = [];
  console.error = (...args: unknown[]) => { partLog.push(...args); };
  try {
    assert.throws(() => { void mime.attachments[0].content; }, (error: unknown) => error instanceof MailParseRefused && error.reason === 'part_too_large');
  } finally { console.error = log; }
  assert.deepEqual(partLog, [JSON.stringify({ code: 'mail_view_refused', reason: 'part_too_large' })]);
});

test('streamed text matches the unbounded parse on 80 seeded messages', async t => {
  const counts = tally();
  for (let seed = 1; seed <= 80; seed++) await assertAll(corpusMessage(seed), `seed ${seed}`, counts, seed % 3 === 0);
  t.diagnostic(JSON.stringify(counts));
  assert.ok(counts.texts >= 25 && counts.htmls >= 6 && counts.calendars >= 12, JSON.stringify(counts));
});
