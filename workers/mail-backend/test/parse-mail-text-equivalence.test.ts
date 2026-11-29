import assert from 'node:assert/strict';
import { test } from 'node:test';
import PostalMime, { type Email } from 'postal-mime';
import { boundedMime, HEADER_LIMITS, INDEX_OPTIONS, indexOptions, MailParseRefused, safeCut, sourceBytes, viewMime, type PartSource } from '../src/bounded-mime.ts';
import { viewTextPool } from '../../mail-content/src/object-reader.ts';
import { MAX_RAW_BYTES, sha256 } from '../src/bytes.ts';
import { parseMail } from '../src/parse-mail.ts';
import { corpusMessage, rng, type Rng } from './fixtures/mail-corpus.ts';
import { CASES, EXCHANGE_FORWARD_COUNT, exchangeForwardPart, LARGE_RECIPIENT_COUNT, largeRecipientHeader } from './fixtures/parse-mail-memory-cases.ts';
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
// Every text part streamed: decoding one whole never fits.
const streamed = (raw: Uint8Array) => ({ ...indexOptions(raw.byteLength), wholeTextCost: Infinity });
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
  const boundedError = await failure(async () => { bounded = await boundedMime(raw, streamed(raw)); });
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
  const cost = INDEX_OPTIONS.wholeTextCost;
  INDEX_OPTIONS.wholeTextCost = Infinity;
  try {
    for (const api of [true]) {
      let reference: Awaited<ReturnType<typeof referenceParseMail>> | undefined;
      let current: Awaited<ReturnType<typeof parseMail>> | undefined;
      const referenceError = await failure(async () => { reference = await referenceParseMail(raw, key, api); });
      const currentError = await failure(async () => { current = await parseMail(raw, key, api); });
      // Streamed, only a part that needs htmlToText (which needs it whole) can refuse the parse.
      if (currentError instanceof MailParseRefused) {
        assert.equal(currentError.reason, 'html_to_text', `${label}: parseMail refusal`);
        assert.ok(await needsHtmlToText(raw), `${label}: parseMail refused without htmlToText`);
        continue;
      }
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
    INDEX_OPTIONS.wholeTextCost = cost;
  }
}

// The viewing parse gives PostalMime's result: its text and HTML read through
// the tokens, and each part's bytes, first bytes and 64 KiB blocks decoded on read.
async function assertViewed(raw: Uint8Array<ArrayBuffer>, label: string, { stock, stockError }: Stock) {
  let viewed: Awaited<ReturnType<typeof viewMime>> | undefined;
  const viewError = await failure(async () => { viewed = await viewMime(raw); });
  assert.equal((viewError as Error | null)?.message, (stockError as Error | null)?.message, `${label}: view parse error`);
  if (!stock || !viewed) return;
  assert.equal(viewed.text.whole ?? join(viewed.text.chunks()), stock.text ?? '', `${label}: viewed text`);
  assert.equal(viewed.html.whole ?? join(viewed.html.chunks()), stock.html ?? '', `${label}: viewed html`);
  const rest = (value: Email) => ({ ...value, text: undefined, html: undefined, attachments: value.attachments.map(({ content: _c, ...a }) => a) });
  assert.deepEqual(rest(viewed.parsed), rest(stock), `${label}: view result`);
  assert.equal(viewed.parts.length, stock.attachments.length);
  for (const [i, part] of viewed.parts.entries()) {
    const expected = bytesOfContent(stock.attachments[i].content);
    assert.equal(part.size, expected.byteLength, `${label}: viewed part ${i + 1} size`);
    assert.deepEqual(part.head(12), expected.slice(0, 12), `${label}: viewed part ${i + 1} head`);
    const blocks = [...part.blocks()];
    assert.ok(blocks.every((block, n) => block.byteLength === Math.min(65_536, expected.byteLength - n * 65_536)), `${label}: part ${i + 1} blocks`);
    assert.deepEqual(new Uint8Array(Buffer.concat(blocks)), expected, `${label}: viewed part ${i + 1} bytes`);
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

// With the default options: PostalMime's text, HTML and attachment bytes, and
// the reference parseMail, for a message whose HTML parts get htmlToText.
async function assertDefault(raw: Uint8Array<ArrayBuffer>, label: string) {
  const { stock } = await stockParse(raw);
  const bounded = await boundedMime(raw);
  assert.equal(join(bounded.text.chunks()), stock!.text ?? '', `${label}: text`);
  assert.equal(join(bounded.html.chunks()), stock!.html ?? '', `${label}: html`);
  for (const [i, content] of bounded.contents.entries()) {
    assert.deepEqual(content instanceof Uint8Array ? content : sourceBytes(content), bytesOfContent(stock!.attachments[i].content), `${label}: part ${i + 1}`);
  }
  const key = await keyOf(raw);
  for (const api of [false, true]) {
    const strip = (value: Awaited<ReturnType<typeof parseMail>>) => ({ ...value, attachments: value.attachments.map(({ external, ...row }) => ({ ...row, stored: !!external })) });
    assert.deepEqual(strip(await parseMail(raw, key, api)), strip(await referenceParseMail(raw, key, api)), `${label}: parseMail (api ${api})`);
  }
}

test('an HTML part that needs htmlToText is decoded whole when its cost fits the raw-size pool, whatever came before it', async () => {
  const mixedHtml = (html: string, plain = 'Plain part.') => mixed('mix', [`Content-Type: text/plain\r\n\r\n${plain}`, `Content-Type: text/html\r\n\r\n${html}`]);
  const plain = 'a plain line before the html part\r\n'.repeat(Math.floor(900 * 1024 / 35));
  const newsletter = `<html><body>${'<p>news &amp; more</p>\r\n'.repeat(Math.floor(200 * 1024 / 24))}</body></html>`;
  for (const [name, raw] of Object.entries({
    // The review's two 1.12 MiB messages: a plain part takes most of a shared budget first.
    '900 KiB plain beside 200 KiB html': bytesOf(head + mixedHtml(newsletter, plain)),
    '900 KiB plain beside a forwarded 200 KiB html-only newsletter': bytesOf(head + mixed('top', [`Content-Type: text/plain\r\n\r\n${plain}`,
      `Content-Type: message/rfc822\r\n\r\nSubject: newsletter\r\nContent-Type: text/html\r\n\r\n${newsletter}`])),
    'small html beside plain': bytesOf(head + mixedHtml(`<p>${'html '.repeat(1000)}</p>`)),
    'html with a body tag and a script': bytesOf(head + mixedHtml(`<html><head><title>t</title></head><body><script>x</script>${'<p>a &amp; b</p>\r\n'.repeat(20_000)}</body></html>`)),
    'forwarded html beside plain': bytesOf(head + mixed('top', ['Content-Type: text/plain\r\n\r\nSee below.',
      `Content-Type: message/rfc822\r\n\r\nSubject: inner\r\n${mixedHtml('<p>inner</p>'.repeat(50_000))}`])),
  })) {
    assert.ok(await needsHtmlToText(raw), name);
    await assertDefault(raw, name);
  }
  // Over the pool: 3.1 MiB of HTML in a 3.2 MiB message costs 18 x 3.1 MiB > 45 - 3.2 MiB.
  const large = bytesOf(head + mixedHtml(`<p>${'html '.repeat(650_000)}</p>`));
  await assert.rejects(boundedMime(large), (error: unknown) => error instanceof MailParseRefused && error.reason === 'html_to_text');
  await assert.rejects(parseMail(large, await keyOf(large), true), /html_to_text/);
});

// Outermost parses (PostalMime.prototype.parse at nesting depth 0) while `run` runs.
async function topParses<T>(run: () => Promise<T>): Promise<{ parses: number; result?: T; error?: unknown }> {
  const proto = PostalMime.prototype as unknown as { parse(this: { rfc822NestingDepth: number }, buf: unknown): Promise<Email> };
  const original = proto.parse;
  let parses = 0;
  proto.parse = function (buf) { if (!this.rfc822NestingDepth) parses++; return original.call(this, buf); };
  try { const result = await run(); return { parses, result }; } catch (error) { return { parses, error }; } finally { proto.parse = original; }
}
// Parts of exactly `size` decoded bytes (one line each, so no line break is dropped).
const fill = (size: number, unit: string) => unit.repeat(Math.floor(size / unit.length)) + 'x'.repeat(size % unit.length);
const plainPart = (size: number) => `Content-Type: text/plain\r\n\r\n${fill(size, 'a plain line beside the html parts. ')}`;
const htmlPart = (size: number, n: number) => `Content-Type: text/html\r\n\r\n<p>${n}</p>${fill(size - `<p>${n}</p>`.length, '<p>news &amp; more</p>')}`;
// An attachment of `lines` quoted-printable lines of 1,000,000 bytes dense with escapes.
const qpDense = (lines: number) => `Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=q.bin\r\n` +
  `Content-Transfer-Encoding: quoted-printable\r\n\r\n${Array.from({ length: lines }, () => '=41x'.repeat(250_000)).join('\r\n')}`;
// The HTML part size s at which the pool left beside the message is `ratio` HTML parts decoded whole.
function htmlSizeFor(build: (s: number) => string, ratio: number): number {
  let s = 50_000;
  for (let i = 0; i < 30; i++) s = Math.floor((INDEX_OPTIONS.workingSet - bytesOf(build(s)).byteLength) / (INDEX_OPTIONS.wholeTextCost * ratio));
  return s;
}
// The review's 18.8 MB message: a plain part, then 16 HTML parts and a
// quoted-printable attachment dense with escapes. With the pool left after the
// plain part 15.5 HTML parts, a retry that reserved only the parts found as
// tokens found one more each parse.
// `twin` is the same message with one line of the attachment.
const plainBesideHtml = (lines: number) => {
  const build = (s: number, count = lines) => head + mixed('big', [plainPart(Math.floor(0.7 * s)), ...Array.from({ length: 16 }, (_, n) => htmlPart(s, n)), qpDense(count)]);
  const s = htmlSizeFor(build, 16.2);
  return { raw: bytesOf(build(s)), twin: bytesOf(build(s, 1)) };
};
// Its 20.6 MB message: 18 HTML parts beside a plain part and the same attachment, 17.5 of them fitting the pool.
const htmlBesidePlain = (lines: number) => {
  const build = (s: number) => head + mixed('big', ['Content-Type: text/plain\r\n\r\nA plain part.', ...Array.from({ length: 18 }, (_, n) => htmlPart(s, n)), qpDense(lines)]);
  return bytesOf(build(htmlSizeFor(build, 17.5)));
};

test('the HTML parts that need htmlToText are found in one parse, and the second parse is the last', async () => {
  // A plain part decoded whole leaves the pool too small for the HTML part
  // beside it, so the first parse makes it a token: the second decodes it
  // whole, its cost reserved, and streams the plain part instead.
  const retry = bytesOf(head + mixed('mix', [plainPart(1.9 * MiB), htmlPart(0.7 * MiB, 0)]));
  assert.ok(await needsHtmlToText(retry));
  assert.equal((await topParses(() => boundedMime(retry))).parses, 2);
  await assertDefault(retry, 'first retry');
  // The review's 3,023,767-byte message: plain parts that fill the pool, then
  // 17 inline forwards, each a plain part beside an HTML part. Every nested
  // HTML part is reserved after the first parse, not one forward per parse.
  const forward = (n: number) => `Content-Type: message/rfc822\r\n\r\nSubject: forward ${n}\r\nMIME-Version: 1.0\r\n` +
    mixed(`f${n}`, ['Content-Type: text/plain\r\n\r\nForwarded.', htmlPart(20_500, n)]);
  const forwards = bytesOf(head + mixed('top', [...Array.from({ length: 140 }, () => plainPart(19_000)), ...Array.from({ length: 17 }, (_, n) => forward(n))]));
  assert.ok(Math.abs(forwards.byteLength - 3_023_767) < 8192, `${forwards.byteLength} bytes`);
  const nested = await topParses(() => boundedMime(forwards));
  assert.equal(nested.error, undefined);
  assert.equal(nested.parses, 2);
  await assertDefault(forwards, '17 forwards');
  // The 18.8 MB message is accepted in two parses, and the 20.6 MB one refused
  // after one, its HTML parts costing more than the pool.
  const { raw: accepted, twin } = plainBesideHtml(17);
  assert.ok(accepted.byteLength > 18.6e6 && accepted.byteLength < 19e6, `${accepted.byteLength} bytes`);
  const big = await topParses(() => boundedMime(accepted));
  assert.equal(big.error, undefined);
  assert.equal(big.parses, 2);
  // PostalMime takes over 20 s on the attachment; the text is the same beside one line of it.
  const { stock } = await stockParse(twin);
  assert.equal(join(big.result!.text.chunks()), stock!.text);
  assert.equal(join(big.result!.html.chunks()), stock!.html);
  assert.equal(big.result!.contents.length, stock!.attachments.length);
  const refused = htmlBesidePlain(19);
  assert.ok(refused.byteLength > 20.4e6 && refused.byteLength < 20.8e6, `${refused.byteLength} bytes`);
  const over = await topParses(() => boundedMime(refused));
  assert.ok(over.error instanceof MailParseRefused && over.error.reason === 'html_to_text');
  assert.equal(over.parses, 1);
  await assertDefault(plainBesideHtml(1).raw, 'the 18.8 MB message, one attachment line');
});

test('HTML that PostalMime\'s htmlToText backtracks on converts in linear time, as PostalMime converts it', async () => {
  const message = (html: string) => bytesOf(head + mixed('mix', ['Content-Type: text/plain\r\n\r\nA plain part.', `Content-Type: text/html\r\n\r\n${html}`]));
  const shapes = { '<': '<', '<!--': '<!--', '<a href=x ': '<a href=x ', '<script>': '<script>', '<br': '<br' };
  for (const [name, unit] of Object.entries(shapes)) {
    // Small enough for PostalMime: the same result.
    const small = message(unit.repeat(Math.ceil(8192 / unit.length)));
    assert.ok(await needsHtmlToText(small), name);
    await assertDefault(small, `${name}, 8 KiB`);
    // The review's 256 KiB message took 31.8 s of CPU in PostalMime; 512 KiB is decoded whole too.
    const large = message(unit.repeat(Math.ceil(512 * 1024 / unit.length)));
    const started = process.cpuUsage();
    const parsed = await parseMail(large, await keyOf(large), true);
    const { user, system } = process.cpuUsage(started);
    assert.ok(user + system < 5_000_000, `${name}: ${(user + system) / 1000} ms of CPU for 512 KiB`);
    assert.ok(parsed.body.startsWith('A plain part.'), name);
  }
});

test('HTML of deeply nested or unclosed tags is read in linear time', async () => {
  // The review's 2 MiB of <b> took 65.5 s of CPU with htmlparser2's unbounded stack.
  for (const [name, html] of [['2 MiB of <b>', '<b>'.repeat(Math.ceil(2 * 1024 * 1024 / 3))], ['40,000 <b> then 1 MiB of </i>', `${'<b>'.repeat(40_000)}${'</i>'.repeat(262_144)}`]]) {
    const raw = bytesOf(`${head}Content-Type: text/html\r\n\r\n${html}<p>after</p><img src="https://e.test/i.png">`);
    const started = process.cpuUsage();
    const parsed = await parseMail(raw, await keyOf(raw), true);
    const { user, system } = process.cpuUsage(started);
    assert.ok(user + system < 3_000_000, `${name}: ${(user + system) / 1000} ms of CPU`);
    assert.equal(parsed.body.trim(), 'after');
    assert.equal(parsed.display?.remoteImages, true);
  }
});

test('a format=flowed part decoded whole is read in linear time, as PostalMime reads it', async () => {
  const flowed = (type: string, delsp: string, lines: number) => bytesOf(`${head}Content-Type: ${type}; charset=utf-8; format=flowed; delsp=${delsp}\r\n\r\n` +
    `${'a flowed line \r\n'.repeat(lines)}${'a \r\n'.repeat(lines)}the end\r\n`);
  for (const type of ['text/plain', 'text/html']) {
    for (const delsp of ['yes', 'no']) {
      // Small enough for PostalMime's quadratic decodeFlowedText: the same result.
      await assertDefault(flowed(type, delsp, 2000), `${type} delsp=${delsp}, small`);
      // The review's 2 MiB body took 58 s of CPU; it is decoded whole.
      const large = flowed(type, delsp, Math.floor(2 * 1024 * 1024 / 20));
      const started = process.cpuUsage();
      const bounded = await boundedMime(large);
      const parsed = await parseMail(large, await keyOf(large), true);
      const { user, system } = process.cpuUsage(started);
      assert.ok(user + system < 10_000_000, `${type} delsp=${delsp}: ${(user + system) / 1000} ms of CPU for 2 MiB`);
      assert.ok(bounded.text.whole !== undefined || type === 'text/html', `${type}: decoded whole`);
      assert.ok(parsed.body.length > 0);
    }
  }
});

test('a nested parse keeps no copy of its text or HTML', async () => {
  const proto = PostalMime.prototype as unknown as { parse(this: { rfc822NestingDepth: number }, buf: unknown): Promise<Email> };
  const original = proto.parse;
  const nested: Email[] = [];
  proto.parse = async function (buf) {
    const parsed = await original.call(this, buf);
    if (this.rfc822NestingDepth) nested.push(parsed);
    return parsed;
  };
  const raw = bytesOf(CASES['nested-forwards']());
  let bounded: Awaited<ReturnType<typeof boundedMime>>;
  try { bounded = await boundedMime(raw); } finally { proto.parse = original; }
  // Three nested messages (each seen by PostalMime's sub-parser and by the
  // parse in place), with text and HTML that PostalMime reads only as non-empty.
  assert.equal(new Set(nested).size, 3);
  for (const message of nested) assert.deepEqual([message.text, message.html], [' ', ' ']);
  const { stock } = await stockParse(raw);
  assert.equal(join(bounded.text.chunks()), stock!.text);
  assert.equal(join(bounded.html.chunks()), stock!.html);
});

const cpu = async (run: () => Promise<unknown>) => {
  const started = process.cpuUsage();
  const error = await failure(run);
  const { user, system } = process.cpuUsage(started);
  return { ms: (user + system) / 1000, error };
};

test('a calendar part is never decoded whole: its trailing newlines are rewritten in linear time', async () => {
  // The review's case: a text/calendar attachment of CRLF lines, then 'x' (1 MB took 76.4 s in PostalMime).
  const calendar = (lines: number) => bytesOf(head + mixed('cal', ['Content-Type: text/plain\r\n\r\nInvite.',
    `Content-Type: text/calendar; method=REQUEST\r\nContent-Disposition: attachment; filename=invite.ics\r\n\r\n${'\r\n'.repeat(lines)}x\r\n${'\r\n'.repeat(lines)}`]));
  await assertDefault(calendar(2000), 'small calendar');
  const large = calendar(Math.floor(1_000_000 / 4));
  const run = await cpu(() => boundedMime(large));
  assert.equal(run.error, null);
  assert.ok(run.ms < 5000, `${run.ms} ms of CPU for a 1 MB calendar`);
});

test('headers past the measured bounds are refused in bounded time, and ordinary headers parse as PostalMime parses them', async t => {
  const message = (headers: string) => bytesOf(`${headers}MIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nbody\r\n`);
  const folds = (bytes: number) => `Subject: x${'\r\n y'.repeat(Math.floor(bytes / 4))}\r\n`;
  const addresses = (bytes: number, unit: string) => `To: ${unit.repeat(Math.floor(bytes / unit.length))}x@y\r\n`;
  // The review's shapes: 0.5 and 1 MiB of folds (6.2 s and 28.7 s in PostalMime), 0.5 and 1 MiB of 'b@c,' (15.2 s and 68.7 s), 1.9 MiB of '"a" <b@c>, ' (31.6 s).
  for (const [name, raw] of [['0.5 MiB of folds', message(folds(512 * 1024))], ['1 MiB of folds', message(folds(1024 * 1024))],
    ['0.5 MiB of b@c,', message(addresses(512 * 1024, 'b@c,'))], ['1 MiB of b@c,', message(addresses(1024 * 1024, 'b@c,'))],
    ['1.9 MiB of "a" <b@c>,', message(addresses(1.9 * 1024 * 1024, '"a" <b@c>, '))]] as const) {
    const run = await cpu(async () => parseMail(raw, await keyOf(raw), true));
    assert.ok(run.error instanceof MailParseRefused && run.error.reason === 'headers', `${name}: ${String(run.error)}`);
    assert.ok(run.ms < 2000, `${name}: ${run.ms} ms of CPU`);
  }
  // At the bounds: accepted, as PostalMime parses them, in bounded time.
  const { lines, nodeBytes, addressHeader, addresses: total } = HEADER_LIMITS;
  const namedAddress = '"Recipient Name" <recipient@example.test>,';
  const foldedAddresses = (bytes: number, name = 'To') => {
    const recipientsPerLine = 12;
    const count = Math.floor((bytes - 16) / (namedAddress.length + 1 / recipientsPerLine));
    const lines = Array.from({ length: Math.ceil(count / recipientsPerLine) }, (_, index) =>
      namedAddress.repeat(Math.min(recipientsPerLine, count - index * recipientsPerLine)));
    return `${name}: ${lines.join('\r\n ')}x@y\r\n`;
  };
  const atBounds = [
    ['folded lines and bytes', message(`Subject: x${`\r\n ${'y'.repeat(Math.floor(nodeBytes / lines) - 1)}`.repeat(lines - 16)}\r\n`)],
    ['two address headers', message(foldedAddresses(addressHeader - 1024) + foldedAddresses(total - addressHeader - 1024, 'Cc'))],
  ] as const;
  for (const [name, raw] of atBounds) {
    const run = await cpu(() => boundedMime(raw));
    assert.equal(run.error, null, name);
    assert.ok(run.ms < 2000, `${name}: ${run.ms} ms of CPU`);
    t.diagnostic(`${name}: ${Math.round(run.ms)} ms of CPU`);
    await assertDefault(raw, name);
  }
  // The count, per-node bytes, per-address-field bytes, or aggregate address bytes cross their individual limits.
  const over = [message(`Subject: x${'\r\n y'.repeat(lines)}\r\n`), message(foldedAddresses(addressHeader + 64)),
    message(`Subject: ${'x'.repeat(nodeBytes + 16)}\r\n`),
    message(foldedAddresses(addressHeader - 1024) + foldedAddresses(total - addressHeader + 2048, 'Cc'))];
  for (const raw of over) assert.equal(((await failure(() => boundedMime(raw))) as MailParseRefused | null)?.reason, 'headers');
  // A real message with 200 recipients, a long Received chain and DKIM signatures passes.
  const recipients = Array.from({ length: 200 }, (_, i) => `"Recipient ${i}" <recipient.${i}@example.test>`);
  const real = bytesOf(`${Array.from({ length: 30 }, (_, i) => `Received: from mx${i}.example.test (mx${i}.example.test [192.0.2.${i}])\r\n\tby mx${i + 1}.example.test with ESMTPS id ${i}abc\r\n\tfor <a@example.test>; Thu, 01 Jan 2026 00:00:${String(i).padStart(2, '0')} +0000\r\n`).join('')}` +
    `DKIM-Signature: v=1; a=rsa-sha256; d=example.test; s=s1;\r\n\tb=${'A'.repeat(76)}\r\n\t${'B'.repeat(76)}\r\n${head}` +
    `To: ${recipients.slice(0, 100).join(',\r\n ')}\r\nCc: ${recipients.slice(100).join(',\r\n ')}\r\n` + mixed('m', ['Content-Type: text/plain\r\n\r\nHello.']));
  await assertDefault(real, '200 recipients');
  // The 100 To recipients, after the To header of `head`.
  assert.equal((await boundedMime(real)).parsed.to?.length, 101);
});

function shortAddressEntries(count: number, separator: string): string {
  const perLine = 128;
  return Array.from({ length: Math.ceil(count / perLine) }, (_, i) => {
    const onLine = Math.min(count - i * perLine, perLine);
    return `a${`${separator}a`.repeat(onLine - 1)}`;
  }).join(`${separator}\r\n `);
}

test('short address entries stay within the CPU budget at the address-list limits', async t => {
  const { entriesPerAddressHeader, addressEntries } = HEADER_LIMITS;
  const message = (to: string, cc: string, extra = '') => bytesOf(`To: ${to}\r\nCc: ${cc}\r\n${extra}\r\nHello.\r\n`);
  const to = shortAddressEntries(entriesPerAddressHeader, ',');
  const cc = shortAddressEntries(addressEntries - entriesPerAddressHeader, ';');
  const accepted = message(to, cc);
  const run = await cpu(() => boundedMime(accepted));
  assert.equal(run.error, null);
  assert.ok(run.ms < 2000, `${run.ms} ms of CPU at the address-list limits`);
  t.diagnostic(`short entries at both address-list limits: ${Math.round(run.ms)} ms of CPU`);
  const { parsed } = await boundedMime(accepted);
  assert.equal(parsed.to?.length, entriesPerAddressHeader);
  assert.equal(parsed.cc?.length, addressEntries - entriesPerAddressHeader);

  const perFieldOver = message(`${to},\r\n a`, 'b');
  const aggregateOver = message(to, cc, 'Bcc: a\r\n');
  const headersOnly = bytesOf(`To: ${to}\r\nCc: ${cc}`);
  await boundedMime(headersOnly);
  const headersOnlyOver = bytesOf(`To: ${to}\r\nCc: ${cc};a`);
  for (const raw of [perFieldOver, aggregateOver, headersOnlyOver]) {
    const refused = await failure(() => boundedMime(raw));
    assert.ok(refused instanceof MailParseRefused && refused.reason === 'headers', String(refused));
  }
});

test('physical address lines and encoded address fields stay within the header work limits', async t => {
  const message = (to: string) => bytesOf(`To: ${to}\r\n\r\nHello.\r\n`);
  const tail = '" <reader@example.test>';
  const longName = 'a'.repeat(HEADER_LIMITS.addressLine - 'To: "'.length - tail.length);
  const run = await cpu(() => boundedMime(message(`"${longName}${tail}`)));
  assert.equal(run.error, null);
  assert.ok(run.ms < 2000, `${run.ms} ms of CPU at the address-line limit`);
  t.diagnostic(`address line at the limit: ${Math.round(run.ms)} ms of CPU`);

  const word = (value: string) => `=?UTF-8?B?${Buffer.from(value).toString('base64')}?=`;
  const normal = `${word('Renée Reader')} <reader@example.test>`;
  const encoded = word('Legacy Reader <legacy@example.test> ');
  const { parsed } = await boundedMime(message(`${normal}, ${encoded}`));
  assert.deepEqual(parsed.to, [{ name: 'Renée Reader', address: 'reader@example.test' },
    { name: 'Legacy Reader', address: 'legacy@example.test' }]);
  const folded = `${word('Renée')}\r\n ${word('Reader')} <reader@example.test>`;
  await assertDefault(message(folded), 'folded encoded display name');
  const groupMembers = Array.from({ length: 30 }, (_, i) => `${word(`Renée Reader ${i}`)} <reader${i}@example.test>`);
  const group = `Project Team: ${groupMembers.join(',\r\n ')};`;
  assert.ok(Buffer.byteLength(group.replaceAll('\r\n', '')) > 1024);
  const groupMessage = message(group);
  await assertViewed(groupMessage, 'group of folded encoded names', await stockParse(groupMessage));
  assert.equal((await boundedMime(groupMessage)).parsed.to?.[0]?.group?.length, groupMembers.length);

  const quoted = Array.from({ length: 100 }, (_, i) => `"${word(`Renée Reader ${i}`)}" <reader${i}@example.test>`).join(',\r\n ');
  for (const [label, raw] of [['quoted encoded names', message(quoted)],
    ['group with quoted encoded names', message(`Project Team: ${quoted};`)]] as const) {
    await assertViewed(raw, label, await stockParse(raw));
  }

  const commented = `${word('Renée Reader')} (Project contact)`;
  const nearLimit = (entry: string) => {
    const remaining = HEADER_LIMITS.entriesPerAddressHeader - Buffer.byteLength(entry) - 1;
    return `${shortAddressEntries(remaining, ',')},\r\n ${entry}`;
  };
  for (const entry of [encoded, commented]) await boundedMime(message(nearLimit(entry)));
  const longComment = `${word('Renée Reader')} (${('Keep this synthetic contact note. '.repeat(8) + '\r\n ').repeat(5)}end)`;
  await assertDefault(message(`${longComment} <reader@example.test>`), 'encoded name and folded comment with a literal address');
  for (const to of [`"${longName}a${tail}`, `${nearLimit(encoded)},\r\n reader@example.test`,
    `${nearLimit(commented)},\r\n reader@example.test`, longComment]) {
    const refused = await failure(() => boundedMime(message(to)));
    assert.ok(refused instanceof MailParseRefused && refused.reason === 'headers', String(refused));
  }
  await assert.rejects(() => boundedMime(bytesOf(`To: ${nearLimit(commented)},\r\n reader@example.test`)),
    (error: unknown) => error instanceof MailParseRefused && error.reason === 'headers');
});

test('address budgets use the unfolded header name and value', async () => {
  for (const field of ['To\r\n : ', ' \r\n To: ']) {
    const message = (value: string) => bytesOf(`${field}${value}\r\n\r\nHello.\r\n`);
    const ordinary = message('"Reader; Team" <reader@example.test>');
    await assertViewed(ordinary, 'folded field name', await stockParse(ordinary));
    assert.equal((await boundedMime(ordinary)).parsed.to?.length, 1);

    const atLimit = shortAddressEntries(HEADER_LIMITS.entriesPerAddressHeader, ',');
    await boundedMime(message(atLimit));
    await assert.rejects(() => boundedMime(message(`${atLimit},\r\n reader@example.test`)),
      (error: unknown) => error instanceof MailParseRefused && error.reason === 'headers');
  }
});

test('large recipient lists and inline Exchange forwards parse within the CPU budget', async t => {
  const root = `From: Sender <sender@example.test>\r\nSubject: Forwarded mail\r\n${largeRecipientHeader()}\r\n`;
  const parts = Array.from({ length: EXCHANGE_FORWARD_COUNT }, (_, i) => exchangeForwardPart(i));
  const multipart = mixed('exchange', parts);
  const recipients = bytesOf(`${root}Content-Type: text/plain; charset=utf-8\r\n\r\nHello.\r\n`);
  const combined = bytesOf(root + multipart);
  const forwards = bytesOf(head + multipart);
  for (const [label, raw] of [['1,700 recipients', recipients], ['20 inline forwards', forwards],
    ['recipients and forwards together', combined]] as const) {
    const run = await cpu(() => boundedMime(raw));
    assert.equal(run.error, null, label);
    assert.ok(run.ms < 2000, `${label}: ${run.ms} ms of CPU`);
    t.diagnostic(`${label}: ${Math.round(run.ms)} ms of CPU`);
    await assertDefault(raw, label);
  }
  await assertViewed(combined, 'recipients and forwards together', await stockParse(combined));
  const { parsed, text: forwarded } = await boundedMime(combined);
  assert.equal(parsed.to?.length, LARGE_RECIPIENT_COUNT);
  const text = forwarded.whole ?? join(forwarded.chunks());
  for (let i = 0; i < EXCHANGE_FORWARD_COUNT; i++) {
    assert.ok(text.includes(`Forwarded body ${i}.`), `missing forward ${i}`);
  }
  // Count only physical header line bytes, including both header blocks of
  // each forward. Fill the remaining byte allowance using a non-address field.
  const headerBytes = (value: string) => Buffer.byteLength(value.replaceAll('\r\n', ''));
  const totalBytes = headerBytes(root + multipart.split('\r\n\r\n', 1)[0]) + parts.reduce((bytes, part) => {
    const [wrapper, message] = part.split('\r\n\r\n', 2);
    return bytes + headerBytes(wrapper + message);
  }, 0);
  const field = 'X-Trace-Note: ';
  const padding = 'x'.repeat(HEADER_LIMITS.bytes - totalBytes - field.length);
  const padded = (suffix: string) => bytesOf(`${root}${field}${padding}${suffix}\r\n${multipart}`);
  await boundedMime(padded(''));
  const over = await cpu(() => boundedMime(padded('x')));
  assert.ok(over.error instanceof MailParseRefused && over.error.reason === 'headers', String(over.error));
  assert.ok(over.ms < 2000, `over the aggregate header limit: ${over.ms} ms of CPU`);
});

test('an HTML part dense with <<b>hr> is charged for the <hr> matches htmlToText makes of it', async () => {
  // htmlToText's inline-tag step turns '<<b>hr>' into '<hr>'. Sized at 18 B per
  // decoded byte, as if no <hr> were charged (computed here, not with the
  // fixtures' rule), the part is decoded whole only if the charge misses them.
  // A 65-byte line decodes to 64 bytes: 18 x 64 per line beside the raw message's 65 fit 45 MiB.
  const lines = Math.floor((45 * MiB - 4096) / (18 * 64 + 65));
  const raw = bytesOf(head + mixed('mix', ['Content-Type: text/plain\r\n\r\nA plain part.', `Content-Type: text/html\r\n\r\n${`${'<<b>hr>'.repeat(9)}\r\n`.repeat(lines)}`]));
  assert.ok(18 * 64 * lines <= 45 * MiB - raw.byteLength, 'fits at 18 B per decoded byte');
  const refused = await failure(() => boundedMime(raw));
  assert.ok(refused instanceof MailParseRefused && refused.reason === 'html_to_text', String(refused));
});

test('the viewer pool covers a sub-MiB <hr>-dense message the index accepts', async () => {
  // The review's 450 KiB message: refused by a (WHOLE_TEXT_COST + 6) x raw viewer pool, accepted by the index.
  const raw = bytesOf(head + mixed('mix', ['Content-Type: text/plain\r\n\r\nA plain part.', `Content-Type: text/html\r\n\r\n${`${'<hr>'.repeat(15)}\r\n`.repeat(Math.floor(450 * 1024 / 62))}`]));
  assert.ok(raw.byteLength > 440 * 1024 && raw.byteLength < 460 * 1024);
  await boundedMime(raw);
  await viewMime(raw, { textPool: viewTextPool(raw.byteLength) });
  const old = await failure(() => viewMime(raw, { textPool: (INDEX_OPTIONS.wholeTextCost + 6) * raw.byteLength }));
  assert.ok(old instanceof MailParseRefused && old.reason === 'html_to_text');
});

// PostalMime's QPDecoder, from a MimeNode set up for quoted-printable.
type QP = { chunks: Array<ArrayBuffer | Uint8Array | string>; decodeChunks(str: string): void };
function qpDecoder(): QP {
  const root = (new PostalMime() as unknown as { root: { contentType: unknown; setupContentDecoder(encoding: string): void; contentDecoder: QP } }).root;
  root.contentType = { parsed: { params: {} } };
  root.setupContentDecoder('quoted-printable');
  return root.contentDecoder;
}
const qpBytes = (decoder: QP) => new Uint8Array(Buffer.concat(decoder.chunks.map(chunk => typeof chunk === 'string' ? Buffer.from(enc.encode(chunk))
  : Buffer.from(chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk))));

test('quoted-printable windows cut by safeCut decode to the bytes of the whole', () => {
  // Soft breaks that join an '=' to hex digits ('==\n41', '=4=\n1'), escapes, CR, surrogate pairs.
  const atoms = ['=', '=', '4', '1', 'a', 'Z', 'x', '\n', '\r', '=\n', '=\r\n', '==\n', '=4=\n', '=41', '\u00e9', '\ud83d\ude00', ' '];
  const r = rng(77);
  let cuts = 0;
  for (let n = 0; n < 4000; n++) {
    let text = '';
    const length = 1 + int(r, 40);
    for (let i = 0; i < length; i++) text += pick(r, atoms);
    text += '\n';
    const whole = qpDecoder();
    whole.decodeChunks(text);
    const windows = qpDecoder();
    for (let rest = text, from = 1 + int(r, 4); ;) {
      const cut = safeCut(rest, from);
      if (cut < 0) { windows.decodeChunks(rest); break; }
      cuts++;
      windows.decodeChunks(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    assert.deepEqual(qpBytes(windows), qpBytes(whole), JSON.stringify(text));
  }
  assert.ok(cuts > 10_000, `${cuts} cuts`);
});

test('a long quoted-printable line after soft-broken lines decodes as a whole at every 64 KiB cut', async () => {
  // A soft-broken line ending in '=' or '=4' just before the window size, then
  // a long line: the break removal joins an escape across the cut point.
  for (const ending of ['=', '=4=', '==', '=\r']) {
    for (let width = 65_520; width <= 65_540; width++) {
      const lines = `${'x'.repeat(width)}${ending}\r\n41${'y'.repeat(150_000)}=\r\n${'z'.repeat(70_000)}`;
      const raw = latin1(`${head}${mixed('qp', [`Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=q.bin\r\n` +
        `Content-Transfer-Encoding: quoted-printable\r\n\r\n${lines}`])}`);
      const { stock } = await stockParse(raw);
      const expected = bytesOfContent(stock!.attachments[0].content);
      const [content] = (await boundedMime(raw)).contents;
      const bytes = content instanceof Uint8Array ? content : sourceBytes(content);
      assert.equal(bytes.byteLength, expected.byteLength, `${JSON.stringify(ending)} at ${width}: size`);
      assert.equal(await sha256(bytes), await sha256(expected), `${JSON.stringify(ending)} at ${width}: digest`);
    }
  }
});

test('a calendar block of line breaks before one character is re-encoded in linear time', async () => {
  // Runs of 200,000 LFs, each followed by one other character inside the same
  // 256 KiB text block: a backtracking /\n+$/ takes tens of seconds per block.
  const body = `BEGIN:VCALENDAR\r\n${('\n'.repeat(200_000) + 'x').repeat(3)}\r\nEND:VCALENDAR\r\n`;
  const raw = bytesOf(head + mixed('cal', ['Content-Type: text/plain\r\n\r\nInvite.', `Content-Type: text/calendar\r\nContent-Disposition: attachment; filename=i.ics\r\n\r\n${body}`]));
  const started = performance.now();
  const { contents: [calendar] } = await boundedMime(raw, streamed(raw));
  assert.ok(!(calendar instanceof Uint8Array) && calendar.calendar, 'streamed calendar source');
  const bytes = sourceBytes(calendar);
  assert.ok(performance.now() - started < 10_000, `took ${Math.round(performance.now() - started)} ms`);
  // PostalMime's own rewrite backtracks too, so the expected bytes come from the
  // same body as an opaque part: its text, CRLF to LF, trailing LFs to one.
  const { stock } = await stockParse(bytesOf(head + mixed('cal', ['Content-Type: text/plain\r\n\r\nInvite.',
    `Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=i.bin\r\n\r\n${body}`])));
  let text = new TextDecoder().decode(bytesOfContent(stock!.attachments[0].content)).replace(/\r?\n/g, '\n');
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 10) end--;
  text = `${text.slice(0, end)}\n`;
  assert.deepEqual(bytes, bytesOf(text));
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

test('an encoded inline message/rfc822 parses while the raw message and twice its decoded size fit the working set, and is refused above', async () => {
  const encoded = (decoded: number) => bytesOf(head + mixed('top', [`Content-Type: message/rfc822\r\nContent-Transfer-Encoding: base64\r\n\r\n${
    b64(bytesOf(`Subject: big\r\n\r\n${'line of the inner message\r\n'.repeat(Math.ceil(decoded / 27))}`))}`]));
  // 6 MiB decoded in an 8.2 MiB message: 8.2 + 2 x 6 MiB fits 45 MiB.
  await assertDefault(encoded(6 * MiB), 'encoded 6 MiB');
  // 16 MiB decoded in a 21.7 MiB message: 21.7 + 2 x 16 MiB does not.
  const raw = encoded(16 * MiB);
  assert.ok(raw.byteLength + 2 * 16 * MiB > 45 * MiB && raw.byteLength < MAX_RAW_BYTES);
  await assert.rejects(boundedMime(raw), (error: unknown) => error instanceof MailParseRefused && error.reason === 'rfc822_encoded');
  // What text parts decoded whole already took counts: 1.5 MiB of plain text
  // (18 x 1.5 MiB) leaves less than twice a 6 MiB forward.
  const inner = b64(bytesOf(`Subject: big\r\n\r\n${'line of the inner message\r\n'.repeat(Math.ceil(6 * MiB / 27))}`));
  const afterText = bytesOf(head + mixed('top', [`Content-Type: text/plain\r\n\r\n${'plain text before the forward\r\n'.repeat(Math.ceil(1.5 * MiB / 31))}`,
    `Content-Type: message/rfc822\r\nContent-Transfer-Encoding: base64\r\n\r\n${inner}`]));
  assert.ok(afterText.byteLength + 2 * 6 * MiB < 45 * MiB);
  await assert.rejects(boundedMime(afterText), (error: unknown) => error instanceof MailParseRefused && error.reason === 'rfc822_encoded');
});

test('the viewing parse reads a large body without refusing it, and refuses only what indexing refuses, with one fixed log line', async () => {
  // 10 MiB of plain text: read in blocks, never refused.
  const text = bytesOf(`${head}Content-Type: text/plain\r\n\r\n${'a viewed line of text\r\n'.repeat(Math.ceil(10 * MiB / 23))}`);
  const mime = await viewMime(text);
  assert.equal(mime.text.whole, undefined);
  let size = 0;
  for (const chunk of mime.text.chunks()) size += chunk.length;
  assert.equal(size, Math.ceil(10 * MiB / 23) * 22);
  // An HTML part over 3 MiB that would need htmlToText.
  const raw = bytesOf(head + mixed('mix', ['Content-Type: text/plain\r\n\r\nPlain part.', `Content-Type: text/html\r\n\r\n<p>${'html '.repeat(650_000)}</p>`]));
  const logged: unknown[] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => { logged.push(...args); };
  try {
    await assert.rejects(viewMime(raw), (error: unknown) => error instanceof MailParseRefused && error.reason === 'html_to_text');
  } finally { console.error = log; }
  assert.deepEqual(logged, [JSON.stringify({ code: 'mail_view_refused', reason: 'html_to_text' })]);
  assert.ok(raw.byteLength < MAX_RAW_BYTES);
});

test('streamed text matches the unbounded parse on 80 seeded messages', async t => {
  const counts = tally();
  for (let seed = 1; seed <= 80; seed++) await assertAll(corpusMessage(seed), `seed ${seed}`, counts, seed % 3 === 0);
  t.diagnostic(JSON.stringify(counts));
  assert.ok(counts.texts >= 25 && counts.htmls >= 6 && counts.calendars >= 12, JSON.stringify(counts));
});
