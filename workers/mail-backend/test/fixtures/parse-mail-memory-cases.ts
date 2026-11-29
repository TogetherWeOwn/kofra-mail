// The messages measured by parse-mail-memory.ts, also parsed at a smaller size
// by the equivalence tests.
import assert from 'node:assert/strict';
import { MAX_RAW_BYTES } from '../../src/bytes.ts';
import { TEXT_COSTS, WHOLE_TEXT_COST } from '../../src/bounded-mime.ts';

const MiB = 1024 ** 2;

// A deterministic, incompressible-looking byte stream.
function filler(size: number, seed: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < size; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; bytes[i] = x & 0xff; }
  return bytes;
}

function base64Lines(bytes: Uint8Array, width: number): string {
  const encoded = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < encoded.length; i += width) lines.push(encoded.slice(i, i + width));
  return lines.join('\r\n');
}

// Base64 with CRLF every 76 characters is 4/3 of the decoded size times 78/76.
const encodedSize = (decoded: number) => Math.ceil(decoded / 3) * 4 * 78 / 76;

export function attachmentsMessage(count: number, width = 76, room = 0, size = MAX_RAW_BYTES): string {
  const head = 'From: Sender <sender@example.test>\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\n' +
    'Message-ID: <memory@example.test>\r\nDate: Thu, 01 Jan 2026 00:00:00 +0000\r\nMIME-Version: 1.0\r\n' +
    'Content-Type: multipart/mixed; boundary="=_memory"\r\n\r\n--=_memory\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n' +
    'One body and large attachments.\r\n';
  // Leave room for the part headers and the closing boundary.
  const each = Math.floor((size - room - 4096 * count - head.length) / count * 76 / 78 / 4) * 3;
  const parts = Array.from({ length: count }, (_, i) => `--=_memory\r\nContent-Type: application/octet-stream; name="file-${i}.bin"\r\n` +
    `Content-Disposition: attachment; filename="file-${i}.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n` +
    `${base64Lines(filler(each, i + 1), width)}\r\n`);
  assert.ok(encodedSize(each) * count < size);
  return head + parts.join('') + '--=_memory--\r\n';
}

function qpMessage(): string {
  // 1 MiB of decoded UTF-8 text, all non-ASCII, in 76-character soft-broken lines.
  const sample = 'Grüße, café, 日本語のテキスト。';
  const full = new TextEncoder().encode(sample.repeat(Math.ceil(MiB / new TextEncoder().encode(sample).byteLength)));
  // Cut at a character boundary at or below 1 MiB: a UTF-8 continuation byte is 10xxxxxx.
  let cut = MiB;
  while ((full[cut] & 0xc0) === 0x80) cut--;
  const utf8 = full.subarray(0, cut);
  assert.ok(utf8.byteLength > MiB - 4 && utf8.byteLength <= MiB, `qp body ${utf8.byteLength}`);
  let encoded = '';
  let line = '';
  for (const byte of utf8) {
    const token = byte >= 0x80 || byte === 0x3d ? `=${byte.toString(16).toUpperCase().padStart(2, '0')}` : String.fromCharCode(byte);
    if (line.length + token.length > 75) { encoded += `${line}=\r\n`; line = ''; }
    line += token;
  }
  encoded += line;
  return 'From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: QP benchmark\r\nMessage-ID: <qp@example.test>\r\n' +
    'MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n' + encoded + '\r\n';
}

const head = 'From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n';
// Near-25 MiB shapes that M3-14 leaves unbounded (M3-14b): PostalMime holds
// text bodies, calendar parts and inline message/rfc822 parts whole.
const textBody = (size: number) => `${head}Content-Type: text/plain; charset=utf-8\r\n\r\n` +
  'Plain text line of an enormous body.\r\n'.repeat(Math.floor((size - 4096) / 38));
const calendar = (size: number) => `${head}Content-Type: multipart/mixed; boundary=cal\r\n\r\n--cal\r\nContent-Type: text/plain\r\n\r\nInvite.\r\n` +
  '--cal\r\nContent-Type: text/calendar; method=REQUEST\r\nContent-Disposition: attachment; filename=invite.ics\r\n\r\n' +
  `BEGIN:VCALENDAR\r\n${'DESCRIPTION:An ASCII calendar line\r\n'.repeat(Math.floor((size - 8192) / 36))}END:VCALENDAR\r\n--cal--\r\n`;
const inlineForward = (size: number) => `${head}Content-Type: multipart/mixed; boundary=fwd\r\n\r\n--fwd\r\nContent-Type: message/rfc822\r\n\r\n` +
  `${attachmentsMessage(1, 76, 4096, size)}\r\n--fwd--\r\n`;

// A 25 MiB message with a large plain text that gets textToHtml for its HTML,
// beside an alternative part, or with an HTML part that gets htmlToText for its
// text, just under the largest that is decoded whole beside a message of this
// size ((45 MiB - size) / WHOLE_TEXT_COST), beside a plain part; a base64 attachment fills
// the message.
const besideParts = (size: number, first: string, toHeader = 'To: rcpt@example.test') => {
  const head = `From: sender@example.test\r\n${toHeader}\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: multipart/mixed; boundary=v\r\n\r\n--v\r\n${first}\r\n`;
  const each = Math.floor((size - new TextEncoder().encode(head).byteLength - 8192) * 76 / 78 / 4) * 3;
  return `${head}--v\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=f.bin\r\n` +
    `Content-Transfer-Encoding: base64\r\n\r\n${base64Lines(filler(each, 9), 76)}\r\n--v--\r\n`;
};

export const LARGE_RECIPIENT_COUNT = 1700;
export const EXCHANGE_FORWARD_COUNT = 20;

export function largeRecipientHeader(): string {
  const recipients = Array.from({ length: LARGE_RECIPIENT_COUNT }, (_, i) =>
    `"Lastname, Firstname ${i}" <firstname.lastname.${i}@example-company.test>`);
  return `To: ${recipients.join(',\r\n ')}`;
}

export function exchangeForwardPart(index: number): string {
  // Synthetic Exchange/ARC-shaped headers, about 15 KiB per forwarded message.
  const trace = Array.from({ length: 72 }, (_, hop) =>
    `Received: from exchange-${hop}.example.test (exchange-${hop}.example.test [192.0.2.${hop + 1}])\r\n` +
    `\tby exchange-${hop + 1}.example.test with ESMTPS id synthetic-trace-${index}-${hop}\r\n` +
    '\tfor <recipient@example.test>; Thu, 01 Jan 2026 00:00:00 +0000\r\n').join('');
  const signature = `ARC-Message-Signature: i=1; a=rsa-sha256; d=example.test; s=arc;\r\n\tb=${'A'.repeat(76)}\r\n\t${'B'.repeat(76)}\r\n`;
  return `Content-Type: message/rfc822\r\n\r\n${trace}${signature}` +
    `From: Sender <sender@example.test>\r\nTo: recipient@example.test\r\nSubject: Forward ${index}\r\n` +
    `Date: Thu, 01 Jan 2026 00:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nForwarded body ${index}.`;
}

const headerHeavy = (size: number) => besideParts(size,
  Array.from({ length: EXCHANGE_FORWARD_COUNT }, (_, i) => exchangeForwardPart(i)).join('\r\n--v\r\n'), largeRecipientHeader());

const textBesideHtml = (size: number) => besideParts(size, `Content-Type: text/plain\r\n\r\n${'A line of plain text beside an HTML part.\r\n'.repeat(Math.floor(5 * MiB / 42))}\r\n` +
  '--v\r\nContent-Type: multipart/alternative; boundary=a\r\n\r\n--a\r\nContent-Type: text/plain\r\n\r\nshort\r\n' +
  '--a\r\nContent-Type: text/html\r\n\r\n<p>short</p>\r\n--a--');
const utf16le = (text: string) => { const bytes = new Uint8Array(text.length * 2); for (let i = 0; i < text.length; i++) { bytes[2 * i] = text.charCodeAt(i) & 0xff; bytes[2 * i + 1] = text.charCodeAt(i) >> 8; } return bytes; };
// What a part of `line` repeated costs per decoded byte when decoded whole
// (bounded-mime.ts's rule: per '<hr' match, the least common of '<', 'h' and
// 'r'), and its decoded and raw bytes per line.
function lineCost(line: string, html: boolean, utf16 = false): { perByte: number; decoded: number; raw: number } {
  const text = line.replaceAll('\r\n', '\n');
  const decoded = utf16 ? text.length * 2 : new TextEncoder().encode(text).byteLength;
  const count = (c: string) => [...text].filter(x => x === c).length;
  const extra = html ? TEXT_COSTS.hr * Math.min(count('<'), count('h'), count('r')) : 0;
  return { perByte: WHOLE_TEXT_COST + extra / decoded, decoded, raw: utf16 ? line.length * 2 : new TextEncoder().encode(line).byteLength };
}
// `line` is ASCII, or holds a character such as '€' that makes the string two
// bytes per character ('é' does not: V8 keeps Latin-1 text one byte). The HTML
// is at the largest size decoded whole beside a `size` message.
const htmlBesidePlain = (size: number, line = '<p class="x">A paragraph of <b>HTML</b> beside a plain part.</p>\r\n') => {
  const { perByte, decoded } = lineCost(line, true);
  return besideParts(size, 'Content-Type: text/plain\r\n\r\nA plain part.\r\n' +
    `--v\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${line.repeat(Math.floor(((45 * MiB - size) / perByte - 64 * 1024) / decoded))}`);
};
// The review's cases: a base64 HTML part of `line` repeated, then `tail`, in
// UTF-8 or UTF-16LE, beside a plain part, at the largest size decoded whole.
const base64HtmlBesidePlain = (size: number, line: string, tail = '', utf16 = false) => {
  const { perByte, decoded } = lineCost(line, true, utf16);
  const html = line.repeat(Math.floor(((45 * MiB - size) / perByte - 64 * 1024) / decoded)) + tail;
  const bytes = utf16 ? utf16le(html) : new TextEncoder().encode(html);
  return besideParts(size, 'Content-Type: text/plain\r\n\r\nA plain part.\r\n' +
    `--v\r\nContent-Type: text/html; charset=${utf16 ? 'utf-16le' : 'utf-8'}\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Lines(bytes, 76)}`);
};
// The review's plain parts: `count` base64 UTF-8 parts of about 64 KiB, each `unit` repeated then '€', after a small HTML part.
const plainParts = (count: number, unit: string) => {
  const part = new TextEncoder().encode(`${unit.repeat(Math.floor((64 * 1024 - 3) / unit.length))}€`);
  return `From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: multipart/mixed; boundary=v\r\n\r\n--v\r\nContent-Type: text/html\r\n\r\n<p>A small HTML part.</p>\r\n` +
    Array.from({ length: count }, () => `--v\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Lines(part, 76)}\r\n`).join('') + '--v--\r\n';
};
// The review's escape-heavy text: 4 MiB of characters textToHtml escapes to six
// characters each, beside an alternative part, in a message of about 4 MiB.
const ESCAPES = '<>&"\'?<>&"\'?<>&"\'?<>&"\'?<>&"\'?<>&"\'?<>&"\'?<>&"\'?\r\n';
const escapeHeavyText = (text = 4 * MiB, line = ESCAPES, start = '', end = '') => `From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n` +
  `Content-Type: multipart/mixed; boundary=v\r\n\r\n--v\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${start}${line.repeat(Math.floor(text / new TextEncoder().encode(line).byteLength))}${end}\r\n` +
  '--v\r\nContent-Type: multipart/alternative; boundary=a\r\n\r\n--a\r\nContent-Type: text/plain\r\n\r\nshort\r\n' +
  '--a\r\nContent-Type: text/html\r\n\r\n<p>short</p>\r\n--a--\r\n--v--\r\n';
// A base64-encoded inline message/rfc822 (not allowed by RFC 2046) at the
// largest decoded size that is still parsed: raw + 2 x decoded = 45 MiB.
const encodedForward = () => {
  const decoded = Math.floor((45 * MiB - 64 * 1024) / (2 + 4 / 3 * 78 / 76));
  const inner = attachmentsMessage(1, 76, 0, decoded);
  return `From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: multipart/mixed; boundary=fwd\r\n\r\n--fwd\r\nContent-Type: message/rfc822\r\nContent-Transfer-Encoding: base64\r\n\r\n` +
    `${base64Lines(new TextEncoder().encode(inner), 76)}\r\n--fwd--\r\n`;
};

// An 8-bit or quoted-printable attachment in lines of `width` bytes made of
// `unit`, which are fed whole.
function longLines(size: number, cte: string, unit = 'x', width = 1_000_000): string {
  // Scaled down, lines stay long: a quarter of the message.
  const line = unit.repeat(Math.floor((size === MAX_RAW_BYTES ? width : Math.min(width, size / 4)) / unit.length));
  const room = Math.min(1024 * 1024, size / 25);
  const body = Array.from({ length: Math.floor((size - room) / (line.length + 2)) }, () => line).join('\r\n');
  return `${head}Content-Type: multipart/mixed; boundary=o\r\n\r\n--o\r\nContent-Type: application/octet-stream\r\n` +
    `Content-Disposition: attachment; filename=o.bin\r\nContent-Transfer-Encoding: ${cte}\r\n\r\n${body}\r\n--o--\r\n`;
}

// An HTML-only body of about 25 MiB: `open`, `unit` repeated, then `close`; or,
// base64-encoded on one line, of about 18 MiB decoded.
function htmlFilled(open: string, unit: string, close: string, base64 = false): string {
  const room = base64 ? Math.floor((MAX_RAW_BYTES - 4096) * 3 / 4) : MAX_RAW_BYTES - 4096;
  const html = open + unit.repeat(Math.floor((room - open.length - close.length) / unit.length)) + close;
  return `From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\nContent-Type: text/html\r\n` +
    (base64 ? `Content-Transfer-Encoding: base64\r\n\r\n${Buffer.from(html).toString('base64')}\r\n` : `\r\n${html}\r\n`);
}
const imageData = '<p>before</p><img src="https://example.test/i.png"><p>after</p>';

// `size` scales a case down for equivalence tests; the memory cases use the default.
export const CASES: Record<string, (size?: number) => string> = {
  'one-attachment': (size = MAX_RAW_BYTES) => attachmentsMessage(1, 76, 0, size),
  'eight-attachments': (size = MAX_RAW_BYTES) => attachmentsMessage(8, 76, 0, size),
  'unwrapped-base64': (size = MAX_RAW_BYTES) => attachmentsMessage(1, Number.MAX_SAFE_INTEGER, 0, size),
  'qp-body': () => qpMessage(),
  '8bit-long-lines': (size = MAX_RAW_BYTES) => longLines(size, '8bit'),
  'qp-long-lines': (size = MAX_RAW_BYTES) => longLines(size, 'quoted-printable'),
  // Malformed under RFC 2045 (lines over 76 characters); M3-14b.
  'qp-escape-dense-lines': (size = MAX_RAW_BYTES) => longLines(size, 'quoted-printable', '=41x'),
  'qp-single-line': (size = MAX_RAW_BYTES) => longLines(size, 'quoted-printable', 'x', size === MAX_RAW_BYTES ? 23_000_000 : Math.floor(size * 0.9)),
  'plain-text-body': (size = MAX_RAW_BYTES) => textBody(size),
  calendar: (size = MAX_RAW_BYTES) => calendar(size),
  'inline-forward': (size = MAX_RAW_BYTES) => inlineForward(size),
  'header-heavy': (size = MAX_RAW_BYTES) => headerHeavy(size),
  'text-beside-html': (size = MAX_RAW_BYTES) => textBesideHtml(size),
  'html-beside-plain': (size = MAX_RAW_BYTES) => htmlBesidePlain(size),
  'html-beside-plain-non-ascii': (size = MAX_RAW_BYTES) => htmlBesidePlain(size, '<p class="x">A paragraph of <b>HTML</b> beside a plain part, cost €.</p>\r\n'),
  // Tag-dense HTML beside a plain part, at the largest size decoded whole for
  // htmlToText: each <hr> becomes 15 characters, each <> a space.
  ...Object.fromEntries([['hr', '<hr>'.repeat(15)], ['lt', '<>'.repeat(31)]].flatMap(([name, line]) => [
    [`html-${name}-dense`, (size = MAX_RAW_BYTES) => htmlBesidePlain(size, `${line}\r\n`)],
    [`html-${name}-dense-non-ascii`, (size = MAX_RAW_BYTES) => htmlBesidePlain(size, `${line}€\r\n`)],
    [`html-${name}-dense-3mib`, () => htmlBesidePlain(3 * MiB, `${line}\r\n`)],
    [`html-${name}-dense-non-ascii-3mib`, () => htmlBesidePlain(3 * MiB, `${line}€\r\n`)],
  ])),
  'escape-heavy-text': () => escapeHeavyText(),
  // Plain text that textToHtml expands (escapes to 6 characters, newlines to
  // '<br />'), at the largest size decoded whole; '€' makes the string two bytes per character.
  ...Object.fromEntries([['escape-heavy', ESCAPES, ''], ['newline-dense', 'a\r\n', ''], ['blank-lines', '\r\n', 'x']].flatMap(([name, line, end]) => {
    const { perByte, decoded, raw } = lineCost(line, false);
    // The raw message is about raw / decoded of the text, plus 1 KiB of headers.
    const text = Math.floor((45 * MiB - 128 * 1024) / (perByte + raw / decoded) * raw / decoded);
    return [[`${name}-text-whole`, () => escapeHeavyText(text, line, end, end)], [`${name}-text-whole-two-byte`, () => escapeHeavyText(text, line, `€${end}`, end)]];
  })),
  // An HTML-only body that is one 20 MiB comment, then text and a remote image.
  'html-comment': () => `From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: text/html\r\n\r\n<p>before</p><!--${'a comment line that the reader skips\r\n'.repeat(Math.floor((MAX_RAW_BYTES - 4096) / 38))}--><p>after</p><img src="https://example.test/i.png">\r\n`,
  // An HTML-only body that is one image with a 24 MiB data URL, then text.
  'html-data-url': () => `From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: text/html\r\n\r\n<p>before</p><img src="data:image/png;base64,${base64Lines(filler(Math.floor((MAX_RAW_BYTES - 4096) * 3 / 4 * 76 / 78), 5), 76)}"><p>after</p>\r\n`,
  'encoded-forward': () => encodedForward(),
  // HTML sections a reader in pieces does not read, or reads only the start of.
  'html-doctype': () => htmlFilled('<p>before</p><!DOCTYPE html ', 'a declaration line\r\n', `>${imageData}`),
  'html-cdata': () => htmlFilled('<p>before</p><![CDATA[', 'a CDATA line\r\n', `]]>${imageData}`),
  'html-svg-cdata': () => htmlFilled('<p>before</p><svg><![CDATA[', 'a CDATA line read as text\r\n', `]]></svg>${imageData}`),
  'html-tag-whitespace': () => htmlFilled('<p>before</p><img', ' ', ' src="https://example.test/i.png"><p>after</p>'),
  'html-numeric-reference': () => htmlFilled('<p>before &#', '0', `65;</p>${imageData}`),
  'html-img-srcset': () => htmlFilled('<p>before</p><img srcset="data:image/png;base64,', 'AAAA', ' 1x, https://example.test/i.png 2x"><p>after</p>'),
  'html-div-srcset': () => htmlFilled('<p>before</p><div srcset="data:image/png;base64,', 'AAAA', `">${imageData}`),
  'html-tag-name': () => htmlFilled('<p>before</p><x', 'y', `>${imageData}`, true),
  'html-attribute-name': () => htmlFilled('<p>before</p><img a', 'b', ` src="https://example.test/i.png"><p>after</p>`, true),
  'html-declaration-name': () => htmlFilled('<p>before</p><!DOCTYPE', 'x', `>${imageData}`, true),
  // Inline forwards three deep, each level a plain part beside the next, the
  // innermost an HTML part at the largest size decoded whole for htmlToText.
  'nested-forwards': () => {
    // '€' makes the string two bytes per character; the raw message is about raw / decoded of the HTML.
    const line = '<p class="x">A forwarded paragraph of <b>HTML</b>, €.</p>\r\n';
    const { perByte, decoded, raw } = lineCost(line, true);
    const html = Math.floor(45 * MiB / (perByte + raw / decoded)) - 16 * 1024;
    let message = `Subject: level 3\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=l3\r\n\r\n--l3\r\nContent-Type: text/plain\r\n\r\nLevel 3.\r\n` +
      `--l3\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${line.repeat(Math.floor(html / decoded))}\r\n--l3--\r\n`;
    for (const level of [2, 1]) {
      message = `Subject: level ${level}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=l${level}\r\n\r\n--l${level}\r\n` +
        `Content-Type: text/plain\r\n\r\nLevel ${level}.\r\n--l${level}\r\nContent-Type: message/rfc822\r\n\r\n${message}\r\n--l${level}--\r\n`;
    }
    return `From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n` +
      `Content-Type: multipart/mixed; boundary=top\r\n\r\n--top\r\nContent-Type: text/plain\r\n\r\nTop.\r\n--top\r\nContent-Type: message/rfc822\r\n\r\n${message}\r\n--top--\r\n`;
  },
  // Review round 5: the '<hr' charge (two-byte strings, '<<b>hr>', UTF-16LE), at 25 and 6 MiB, and many small plain parts.
  ...Object.fromEntries([['', 25 * MiB], ['-6mib', 6 * MiB]].flatMap(([suffix, size]) => [
    [`html-b64-hr${suffix}`, () => base64HtmlBesidePlain(size as number, `${'<hr>'.repeat(15)}\r\n`, '€')],
    [`html-b64-bold-hr${suffix}`, () => base64HtmlBesidePlain(size as number, `${'<<b>hr>'.repeat(9)}\r\n`)],
    [`html-b64-bold-hr-two-byte${suffix}`, () => base64HtmlBesidePlain(size as number, `${'<<b>hr>'.repeat(9)}\r\n`, '€')],
    [`html-utf16-hr${suffix}`, () => base64HtmlBesidePlain(size as number, `${'<hr>'.repeat(15)}\r\n`, '', true)],
    [`html-utf16-hr-two-byte${suffix}`, () => base64HtmlBesidePlain(size as number, `${'<hr>'.repeat(15)}\r\n`, '€', true)],
    [`html-b64-paragraph-two-byte${suffix}`, () => base64HtmlBesidePlain(size as number, '<p class="x">A paragraph of <b>HTML</b> beside a plain part.</p>\r\n', '€')],
  ])),
  'plain-parts-newlines': () => plainParts(36, 'a\n'),
  'plain-parts-escapes': () => plainParts(36, '<'),
  // Per-element state: attributes, tag names and the open-element stack.
  'html-short-attributes': () => `From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: text/html\r\n\r\n<p>before</p><img${Array.from({ length: 3_900_000 }, (_, i) => ` a${i.toString(36)}`).join('')} src="https://example.test/i.png"><p>after</p>\r\n`,
  'html-long-attributes': () => `From: sender@example.test\r\nTo: rcpt@example.test\r\nSubject: Memory benchmark\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: text/html\r\n\r\n<p>before</p><img${Array.from({ length: 436 }, (_, i) => ` n${i}${'n'.repeat(59_990)}`).join('')} src="https://example.test/i.png"><p>after</p>\r\n`,
  'html-unclosed-long-tags': () => htmlFilled('<p>before</p>', `<${'t'.repeat(59_998)}>`, imageData),
  'html-nested-tags': () => htmlFilled('<p>before</p>', '<b>', imageData),
};
