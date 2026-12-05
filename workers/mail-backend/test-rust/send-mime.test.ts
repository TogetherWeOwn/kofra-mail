import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { LIMITS } from '../../../contracts/mail-api/src/limits.ts';
import { defaultMimeBuilders, type SendMimeMessage } from '../src/mailbox-send-mime.ts';
import { enableRustSendMime, installRustMime, rustStats } from '../src/rust-mime.ts';
import * as rustCap from '../src/rust-send-mime.ts';
import {
  buildSendRequest, buildSentCopy, buildSentCopyFromParts, encodedSentCopySize, LINK_SEND_MIME_VERSION, SEND_MIME_VERSION, type SendMimeInput,
} from '../src/send-mime.ts';
import { rng } from '../test/fixtures/mail-corpus.ts';
import { loadModule } from './rust-module.ts';

// The Rust outbound MIME (slice 2) against the TypeScript it ports. Every case runs through both
// with the flag toggled in this process, and the two must agree on the bytes, the sizes, the
// structured request and the exact error (class, message and problem). The TypeScript path is the
// specification; the existing tests in test/ run unchanged against the Rust path through
// send-mime-preload.ts (`npm run test:rust`).

installRustMime(await loadModule());

type Settled = { ok: unknown } | { error: { name: string; message: string; problem?: unknown } };
const asError = (error: unknown): Settled => {
  const e = error as Error & { problem?: unknown };
  return { error: { name: e.constructor.name, message: e.message, ...(e.problem !== undefined && { problem: e.problem }) } };
};
function settle(fn: () => unknown): Settled {
  try { return { ok: fn() }; } catch (error) { return asError(error); }
}
async function settleAsync(fn: () => Promise<unknown>): Promise<Settled> {
  try { return { ok: await fn() }; } catch (error) { return asError(error); }
}

const tally = { cases: 0, accepted: 0, rejected: 0, rustCalls: 0 };

// Runs `fn` with the flag off, then on, and requires the same outcome. `viaRust` is false only for
// inputs the Rust path hands back to the TypeScript (it must still agree, and says so).
function same(label: string, fn: () => unknown, expectRust = true) {
  enableRustSendMime('off');
  const off = settle(fn);
  enableRustSendMime('on');
  const before = rustStats.mimeCalls;
  const on = settle(fn);
  const used = rustStats.mimeCalls - before;
  tally.cases++;
  tally.rustCalls += used;
  if ('ok' in off) tally.accepted++; else tally.rejected++;
  assert.deepEqual(on, off, label);
  if (expectRust) assert.ok(used > 0, `the Rust module answered: ${label}`);
}
async function sameAsync(label: string, fn: () => Promise<unknown>) {
  enableRustSendMime('off');
  const off = await settleAsync(fn);
  enableRustSendMime('on');
  const before = rustStats.mimeCalls;
  const on = await settleAsync(fn);
  tally.cases++;
  tally.rustCalls += rustStats.mimeCalls - before;
  if ('ok' in off) tally.accepted++; else tally.rejected++;
  assert.deepEqual(on, off, label);
}

// ---- generators --------------------------------------------------------------------------------

let r = rng(0x5eed);
const int = (n: number) => Math.floor(r() * n);
const pick = <T,>(xs: readonly T[]): T => xs[int(xs.length)];
const chance = (p: number) => r() < p;

const lower = 'abcdefghijklmnopqrstuvwxyz0123456789';
const atext = [...lower, ...'!#$%&\'*+/=?^_`{|}~-', 'A', 'Z'];
// Mostly header-safe text, now and then a control, a quote, a lone surrogate or an astral character.
const safeBits = ['a', 'b', 'Z', ' ', ' ', '-', '.', ',', ';', '"', '\\', '<', '>', '(', ')', '=', '?', '@', '_', 'é', 'ü', '界', '日', '本', '🌍', '😀', 'あ', ' ', ' ', '‏', '‮', '/', '%', "'", '*', '=?', '?=', '=?UTF-8?B?'];
const badBits = ['\r', '\n', '\0', '\x01', '\x08', '\x1f', '\x7f', '\x85', '\x9f', '\ud800', '\udc00', '\ud83d', '\ude00', '\t'];
function text(max: number, bad = 0.02): string {
  let out = '';
  for (let i = 0, n = int(max + 1); i < n; i++) out += chance(bad) ? pick(badBits) : pick(safeBits);
  return out;
}
const asciiWord = (max: number) => Array.from({ length: 1 + int(max) }, () => pick([...lower])).join('');
function email(): string {
  if (chance(0.06)) return pick(['', '@', 'a@', '@b.c', 'a@b', 'a@@b.c', 'a@b@c.d', 'a b@c.d', 'a..b@c.de', '.a@b.cd', 'a.@b.cd', 'a@-b.cd', 'a@b-.cd', 'a@b_c.de',
    'é@x.test', 'a@é.test', '=?utf-8?q?a?=@b.cd', 'a=?@b.cd', `${'a'.repeat(65)}@b.cd`, `a@${'b'.repeat(64)}.cd`, `a@${'b'.repeat(63)}.cd`, `${'a'.repeat(64)}@b.cd`,
    `${'a'.repeat(100)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}`, 'a@b.c.d', 'A@B.CD', 'a@b.c', 'x\n@y.zz', 'x@y\r.zz']);
  const local = Array.from({ length: 1 + int(3) }, () => Array.from({ length: 1 + int(8) }, () => pick(atext)).join('')).join('.');
  const domain = Array.from({ length: 2 + int(2) }, () => asciiWord(chance(0.1) ? 20 : 8)).join('.');
  return `${local}@${domain}`;
}
function address(): { email: string; name?: string } {
  const e = email();
  if (chance(0.35)) return { email: e };
  const roll = r();
  const name = roll < 0.5 ? text(20) : roll < 0.7 ? text(80) : roll < 0.8 ? `${'界🌍'.repeat(int(100))}` : roll < 0.9 ? ' ' + asciiWord(30) + ' ' : '';
  return chance(0.05) ? { email: e, name: pick(['', ' ', '"', '\\', '界'.repeat(86), 'x'.repeat(256), 'x'.repeat(257)]) } : { email: e, name };
}
const addresses = (max: number) => Array.from({ length: int(max + 1) }, address);

const messageIds = ['<a@b.cd>', '<parent@example.test>', '<x>', '<>', '<a b@c>', '<a<b>', '<é@x>', `<${'p'.repeat(983)}>`, `<${'p'.repeat(984)}>`, `<${'p'.repeat(2060)}>`, '<bad\n@id>', ''];
function threadId(i: number): string {
  return chance(0.85) ? `<${String(i).padStart(3, '0')}.${'x'.repeat(int(chance(0.2) ? 300 : 60))}@example.net>` : pick(messageIds);
}
function threading() {
  if (chance(0.4)) return undefined;
  const chain = Array.from({ length: int(14) }, (_, i) => threadId(i));
  const roll = r();
  const references = roll < 0.1 ? undefined : roll < 0.15 ? '' : chain.join(chance(0.05) ? '  ' : ' ');
  const inReplyTo = chance(0.15) ? undefined : chance(0.15) ? pick(messageIds) : chain.at(-1);
  return { inReplyTo, references };
}

const bodyBits = ['a', 'b', 'Z', '0', ' ', ' ', '\t', '=', '\n', '\r', '\r\n', '.', '!', '~', '"', 'é', 'ü', '界', '🌍', '😀', '\ud800', '\x00', '\x7f', ' ', ' ', '=3D', '-- ', '..'];
function body(): string {
  const roll = r();
  const unit = roll < 0.25 ? pick(bodyBits) : roll < 0.5 ? 'x'.repeat(1 + int(90)) : roll < 0.7 ? '界🌍' : null;
  const parts: string[] = [];
  const n = int(chance(0.1) ? 400 : 40);
  for (let i = 0; i < n; i++) parts.push(unit === null || chance(0.3) ? pick(bodyBits) : unit);
  return parts.join(chance(0.2) ? '\n' : '');
}

const types = ['application/octet-stream', 'text/plain', 'text/calendar', 'application/ics', 'Message/RFC822', 'multipart/mixed', 'application/pdf', 'IMAGE/PNG', 'a/b', 'application/vnd.ms-excel',
  'x/y+z', 'bad', '', '/', 'a/', '/b', 'a/b/c', 'a b/c', 'é/x', 'application/x-' + 'z'.repeat(110), 'application/x-' + 'z'.repeat(114), ' multipart/mixed', '\tmessage/rfc822', ' message/x', '﻿multipart/y', 'text/\ntype', 'a/b\r'];
function fileName(): string {
  const roll = r();
  if (roll < 0.3) return `${asciiWord(12)}.${pick(['txt', 'bin', 'pdf'])}`;
  if (roll < 0.5) return text(30, 0.01) || 'x';
  if (roll < 0.6) return `${'日本'.repeat(int(60))}${pick(['', ';', '"'])}x.txt`;
  if (roll < 0.7) return pick(['a b.txt', 'résumé.pdf', 'a;b', 'a"b', "it's", 'a\\b', 'a/b', '', ' ', '.', '-', 'x'.repeat(255), 'x'.repeat(256), 'é'.repeat(127), 'é'.repeat(128), '‮evil.exe', 'a\tb', 'a\x7fb', '\ud800.txt', '🌍'.repeat(63), '🌍'.repeat(64)]);
  return text(80, 0.03) || 'f';
}

function bytes(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = int(256);
  return out;
}
const sizes = [0, 1, 2, 3, 56, 57, 58, 113, 114, 115, 116, 170, 171, 172, 1000, 4000];
function size(): number {
  return chance(0.8) ? pick(sizes) : int(chance(0.05) ? 400_000 : 30_000);
}

function dateAt(): number {
  const roll = r();
  if (roll < 0.85) return Date.UTC(2020, 0, 1) + int(2 ** 31) * 1000 + int(1000);
  return pick([0, -1, Date.UTC(1900, 0, 1), Date.UTC(1900, 0, 1) - 1, Date.UTC(9999, 11, 31, 23, 59, 59, 999), Date.UTC(9999, 11, 31, 23, 59, 59, 999) + 1, 8.64e15, 8.64e15 + 1, -8.64e15, 1.5,
    Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 2 ** 53 - 1, Date.UTC(2024, 1, 29), Date.UTC(2100, 1, 28, 23, 59, 59), Date.UTC(2000, 1, 29, 12), Date.UTC(1999, 11, 31, 23, 59, 59, 999)]);
}

function wire(sendId: string | undefined) {
  const roll = r();
  if (sendId === undefined || roll < 0.3) {
    const id = chance(0.9) ? asciiWord(20) : 'x';
    const messageId = chance(0.92) ? `<${id}@example.test>` : pick(messageIds);
    const boundary = chance(0.9) ? `=_km_${id}` : pick(['=_km_', '=_', 'nope', '=_km_ ', '=_km_a b', `=_${'z'.repeat(68)}`, `=_${'z'.repeat(69)}`, '=_km_\n', '=_é', '=_km_a"b', '=_ka_x', '=_x', '']);
    return { messageId, boundary };
  }
  return roll < 0.5 ? { messageId: `<${sendId}@example.org>` } : roll < 0.6 ? { boundary: `=_km_${sendId}` } : {};
}

// A direct builder input with generated fields, and the byte sources of its attachments.
function direct(): { input: SendMimeInput; label: string } {
  const sendIds = [asciiWord(30), `send_${asciiWord(10)}`, 'a'.repeat(64), 'a'.repeat(65), '', 'a b', 'a.b', 'é'];
  const sendId = chance(0.5) ? (chance(0.9) ? pick(sendIds.slice(0, 3)) : pick(sendIds)) : undefined;
  const count = chance(0.5) ? 0 : chance(0.9) ? 1 + int(4) : 30 + int(5);
  const attachments = Array.from({ length: count }, () => ({ name: fileName(), type: pick(types), bytes: bytes(size()) }));
  const html = chance(0.4) ? body() : undefined;
  const version = chance(0.4) ? LINK_SEND_MIME_VERSION : chance(0.96) ? SEND_MIME_VERSION : pick([0, 3, 99, 1.5, Number.NaN]);
  const from = chance(0.1) ? { email: email(), ...(chance(0.5) && { name: text(20) }) } : { email: 'sender@example.com', ...(chance(0.7) && { name: pick(['Café', 'Sender', '界🌍', 'A "quoted" name', 'x'.repeat(120)]) }) };
  const input: SendMimeInput = {
    from, to: addresses(chance(0.1) ? 40 : 3), cc: addresses(chance(0.1) ? 20 : 2), bcc: addresses(2),
    subject: chance(0.9) ? text(chance(0.1) ? 400 : 60, 0.01) : pick(['', ' ', 'x'.repeat(69), 'x'.repeat(70), 'x'.repeat(998), 'x'.repeat(999), '界'.repeat(332), '界'.repeat(333), 'a=?b', ' lead', 'trail ']),
    text: body(), ...(html !== undefined && { html }),
    ...(chance(0.3) && { frozenReplyTo: address() }),
    ...(() => { const t = threading(); return t ? { threading: t } : {}; })(),
    dateAt: dateAt(), builderVersion: version, attachments,
    ...(sendId !== undefined && { sendId }), ...wire(sendId),
  } as SendMimeInput;
  return { input, label: JSON.stringify({ ...input, attachments: attachments.map(a => [a.name, a.type, a.bytes.length]), text: input.text.length }, (_k, v) => v === undefined ? '«undefined»' : typeof v === 'number' && !Number.isFinite(v) ? String(v) : v).slice(0, 1500) };
}

// ---- tests -------------------------------------------------------------------------------------

test('the Rust module reports its ABI version and ignores the flag when it is off', () => {
  enableRustSendMime(undefined);
  const before = rustStats.mimeCalls;
  buildSentCopy({ ...direct().input, to: [{ email: 'a@b.cd' }], from: { email: 'f@b.cd' }, cc: [], bcc: [], subject: 's', text: 't', attachments: [], messageId: '<a@b.cd>', boundary: '=_km_a', dateAt: 0, builderVersion: 1, sendId: undefined, frozenReplyTo: undefined, threading: undefined });
  assert.equal(rustStats.mimeCalls, before);
  for (const flag of ['off', 'ON', 'true', '1', '']) {
    enableRustSendMime(flag);
    buildSentCopy({ from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', attachments: [], messageId: '<a@b.cd>', boundary: '=_km_a', dateAt: 0, builderVersion: 1 });
    assert.equal(rustStats.mimeCalls, before, `flag ${JSON.stringify(flag)} must not reach the module`);
  }
  enableRustSendMime('on');
  buildSentCopy({ from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', attachments: [], messageId: '<a@b.cd>', boundary: '=_km_a', dateAt: 0, builderVersion: 1 });
  assert.equal(rustStats.mimeCalls, before + 1);
});

test('buildSentCopy, buildSentCopyFromParts, encodedSentCopySize and buildSendRequest agree with the TypeScript on 40,000 generated inputs', async () => {
  r = rng(0xb017);
  for (let n = 0; n < 40_000; n++) {
    const { input, label } = direct();
    const text = `case ${n}: ${label}`;
    same(`copy ${text}`, () => buildSentCopy(input));
    same(`size ${text}`, () => encodedSentCopySize({ ...input, attachments: input.attachments.map(a => ({ name: a.name, type: a.type, size: a.bytes.length })) }));
    same(`request ${text}`, () => buildSendRequest(input));
    if (n % 4 === 0) {
      await sameAsync(`parts ${text}`, () => buildSentCopyFromParts({ ...input, attachments: input.attachments.map(a => ({ name: a.name, type: a.type, size: a.bytes.length })) },
        async i => input.attachments[i].bytes as Uint8Array<ArrayBuffer>));
    }
  }
  assert.ok(tally.accepted > 8_000 && tally.rejected > 8_000, `both outcomes are well covered: ${JSON.stringify(tally)}`);
});

test('the sizes the TypeScript sizes with are the same for sizes that are not integers, negative or huge', () => {
  r = rng(0x51ee);
  const base = direct().input;
  const clean = { ...base, from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', dateAt: 0, builderVersion: 1, sendId: 'abc', messageId: undefined, boundary: undefined, frozenReplyTo: undefined, threading: undefined, html: undefined };
  for (const size of [0, 1, 56, 57, 58, 2 ** 31, 2 ** 40 + 5, 2 ** 52 + 1, 2 ** 53 - 1, 2 ** 53, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, -0]) {
    for (const count of [1, 2, 3]) {
      same(`size ${size} x ${count}`, () => encodedSentCopySize({ ...clean, attachments: Array.from({ length: count }, (_, i) => ({ name: `f${i}`, type: 'a/b', size })) }));
    }
  }
});

test('the header folding, encoded-word and filename boundaries agree with the TypeScript', () => {
  const frozen = { from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', dateAt: 0, builderVersion: 1, messageId: '<a@b.cd>', boundary: '=_km_a', attachments: [] } as SendMimeInput;
  for (let length = 0; length <= 1010; length += length < 140 ? 1 : 7) {
    for (const [label, fill] of [['ascii', 'x'], ['bmp', '界'], ['astral', '🌍'], ['mixed', 'aé'], ['sp', ' x']] as const) {
      const value = fill.repeat(length);
      same(`subject ${label} ${length}`, () => buildSentCopy({ ...frozen, subject: value }));
      same(`name ${label} ${length}`, () => buildSentCopy({ ...frozen, to: [{ email: 'a@b.cd', name: value }, { email: 'c@d.ef', name: value.slice(0, 20) }] }));
      same(`file ${label} ${length}`, () => buildSentCopy({ ...frozen, attachments: [{ name: value || 'f', type: 'a/b', bytes: Uint8Array.of(1) }] }));
    }
  }
  for (let count = 0; count <= 50; count++) {
    const to = Array.from({ length: count }, (_, i) => ({ email: `${'u'.repeat(1 + i % 60)}${i}@${'d'.repeat(1 + i % 50)}.example`, name: i % 3 ? undefined : `Name ${i}` }));
    same(`recipients ${count}`, () => buildSentCopy({ ...frozen, to, cc: to.slice(0, 3), bcc: [] }));
  }
});

test('the text part chooses quoted-printable or base64 as the TypeScript does, near the break-even point', () => {
  r = rng(0x7e47);
  const frozen = { from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', dateAt: 0, builderVersion: 1, messageId: '<a@b.cd>', boundary: '=_km_a', attachments: [] };
  const alphabets = [['a', 'é'], ['a', ' ', '\n'], ['x', '='], ['界'], ['a', '\t', ' ', '\r\n'], ['é', 'a', 'a', 'a'], ['a', '🌍'], [' ', '\r'], ['\n'], ['=']];
  for (const alphabet of alphabets) {
    for (let length = 0; length <= 260; length++) {
      for (const tail of ['', ' ', '\n', ' \n', '\r\n', '\t', '=']) {
        const text = Array.from({ length }, () => pick(alphabet)).join('') + tail;
        for (const extra of [{}, { attachments: [{ name: 'f', type: 'a/b', bytes: Uint8Array.of(1) }] }, { builderVersion: LINK_SEND_MIME_VERSION, html: 'h' + text }]) {
          same(`text ${JSON.stringify(text)} ${Object.keys(extra)}`, () => buildSentCopy({ ...frozen, ...extra, text } as SendMimeInput), true);
        }
      }
    }
  }
});

test('attachments around the 114 KiB encoding chunk give the TypeScript\'s bytes', async () => {
  r = rng(0xc4a2);
  const { CHUNK_BYTES } = rustCap;
  const saved = LIMITS.outboundMessageBytes;
  Object.assign(LIMITS, { outboundMessageBytes: 64 * 1024 ** 2 });
  try {
    const frozen = { from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', dateAt: 0, builderVersion: 1, messageId: '<a@b.cd>', boundary: '=_km_a' };
    for (const k of [1, 2, 3, 5]) {
      for (const delta of [-58, -57, -56, -1, 0, 1, 2, 56, 57, 58]) {
        const sizes = [k * CHUNK_BYTES + delta, delta < 0 ? 0 : 1, k * CHUNK_BYTES + delta + 3];
        const attachments = sizes.map((size, i) => ({ name: `f${i}`, type: 'application/octet-stream', bytes: bytes(size) }));
        same(`chunk ${k} ${delta}`, () => buildSentCopy({ ...frozen, attachments } as SendMimeInput));
        await sameAsync(`chunk parts ${k} ${delta}`, () => buildSentCopyFromParts({ ...frozen, attachments: attachments.map(a => ({ name: a.name, type: a.type, size: a.bytes.length })) } as never,
          async i => attachments[i].bytes));
      }
    }
  } finally {
    Object.assign(LIMITS, { outboundMessageBytes: saved });
  }
});

test('the frozen v1 corpus digest is the same through the Rust path', async () => {
  // The same 64 seeded messages as test/send-mime-v1-equivalence.test.ts, hashed through Rust. The
  // digest is pinned there against the v1 builder at a0fd496; this checks the Rust bytes against
  // the TypeScript bytes for the same stream.
  enableRustSendMime('on');
  const make = () => {
    r = rng(0x7c31a548);
    const hash = createHash('sha256');
    for (let i = 0; i < 64; i++) {
      const size = pick([0, 57, 114, 1000, 60_000]);
      const input: SendMimeInput = { from: { email: 'from@example.test', name: 'Résumé 界🌍' }, to: [{ email: 'to@example.test' }], cc: [], bcc: [], subject: '界🌍'.repeat(i), text: `body ${i}\r\n`.repeat(i), dateAt: Date.UTC(2026, 0, 1) + i * 1000,
        builderVersion: 1, messageId: `<seed-${i}@example.test>`, boundary: `=_km_seed_${i}`, attachments: i % 2 ? [{ name: `f${i}.bin`, type: 'text/calendar', bytes: bytes(size) }] : [] };
      const copy = buildSentCopy(input);
      hash.update(`${copy.encodedSize}:`).update(copy.bytes);
    }
    return hash.digest('hex');
  };
  enableRustSendMime('off');
  const expected = make();
  enableRustSendMime('on');
  const before = rustStats.mimeCalls;
  assert.equal(make(), expected);
  assert.equal(rustStats.mimeCalls - before, 64);
});

// ---- the mailbox adapter -----------------------------------------------------------------------

function mailbox(): { message: SendMimeMessage; parts: Uint8Array<ArrayBuffer>[]; label: string } {
  const attachments = Array.from({ length: chance(0.5) ? 0 : 1 + int(chance(0.05) ? 34 : 3) }, () => ({ name: fileName(), type: pick(types), bytes: bytes(size()) }));
  const t = threading();
  const wireValues = wire(undefined) as { messageId: string; boundary: string };
  const message: SendMimeMessage = {
    ...wireValues, date: dateAt(), from: chance(0.1) ? { email: email(), name: text(10) } : { email: 'sender@example.com', name: pick(['Café', 'Sender', undefined, '界🌍']) as string },
    replyTo: (chance(0.1) ? [address(), address()] : chance(0.4) ? [address()] : []) as SendMimeMessage['replyTo'],
    to: addresses(chance(0.1) ? 40 : 3), cc: addresses(2), bcc: addresses(2),
    subject: chance(0.8) ? text(60, 0.01) : pick(['', 'Legacy \ud800', 'x'.repeat(999), '𐀀', '\udc00']), text: body(),
    ...(chance(0.5) && { html: body() }),
    attachments: attachments.map(({ name, type, bytes }) => ({ name, type, size: bytes.length })),
    ...(t && { inReplyTo: t.inReplyTo, references: t.references }),
  };
  return { message, parts: attachments.map(a => a.bytes), label: JSON.stringify({ ...message, text: message.text.length, html: message.html?.length }, (_k, v) => v === undefined ? '«undefined»' : v).slice(0, 1500) };
}

test('the mailbox builders (cleaning, size, build and request) agree with the TypeScript on 20,000 generated messages', async () => {
  r = rng(0x3a11);
  const builders = [defaultMimeBuilders().get(SEND_MIME_VERSION)!, defaultMimeBuilders().get(LINK_SEND_MIME_VERSION)!];
  for (let n = 0; n < 20_000; n++) {
    const { message, parts, label } = mailbox();
    const builder = builders[n % 2];
    const text = `case ${n} v${builder.version}: ${label}`;
    same(`size ${text}`, () => builder.encodedSize(message));
    await sameAsync(`build ${text}`, () => builder.build(message, async i => parts[i]));
    await sameAsync(`request ${text}`, () => builder.request(message, async i => parts[i]));
  }
  // A part whose length changed since the size was recorded.
  const { message, parts } = mailbox();
  const withParts = { ...message, attachments: [{ name: 'f', type: 'a/b', size: 3 }], replyTo: [] as [], to: [{ email: 'a@b.cd' }], from: { email: 'f@b.cd' }, cc: [], bcc: [], messageId: '<a@b.cd>', boundary: '=_km_a', date: 0 };
  for (const builder of builders) {
    for (const length of [2, 3, 4]) {
      await sameAsync(`changed part ${length}`, () => builder.build(withParts, async () => bytes(length)));
      await sameAsync(`changed part (request) ${length}`, () => builder.request(withParts, async () => bytes(length)));
    }
  }
  void parts;
});

test('a trap in the module hands the message to the TypeScript, and the module is not used again', async () => {
  const { retireRust } = await import('../src/rust-mime.ts');
  const input = { from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', attachments: [{ name: 'f', type: 'a/b', bytes: bytes(100) }], messageId: '<a@b.cd>', boundary: '=_km_a', dateAt: 0, builderVersion: 1 } as SendMimeInput;
  enableRustSendMime('off');
  const expected = buildSentCopy(input);
  enableRustSendMime('on');
  const before = rustStats.mimeCalls;
  assert.deepEqual(buildSentCopy(input), expected);
  assert.equal(rustStats.mimeCalls, before + 1);
  retireRust();
  assert.deepEqual(buildSentCopy(input), expected);
  assert.equal(rustStats.mimeCalls, before + 1, 'a retired module is not called');
  installRustMime(await loadModule());
  enableRustSendMime('on');
  assert.deepEqual(buildSentCopy(input), expected);
  assert.equal(rustStats.mimeCalls, before + 2, 'a fresh instance answers again');
});

test('a request above the Rust size cap, in bytes or in code units, is built by the TypeScript with the same bytes', () => {
  const { RUST_MAX_SEND_BYTES } = rustCap;
  const text = 'line\n'.repeat(RUST_MAX_SEND_BYTES / 5 + 1);
  const input = { from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text, attachments: [], messageId: '<a@b.cd>', boundary: '=_km_a', dateAt: 0, builderVersion: 1 } as SendMimeInput;
  const saved = LIMITS.outboundMessageBytes;
  Object.assign(LIMITS, { outboundMessageBytes: 64 * 1024 ** 2 });
  try {
    same('over the cap', () => encodedSentCopySize({ ...input, attachments: [] }), false);
    enableRustSendMime('on');
    const before = rustStats.mimeCalls;
    buildSentCopy(input);
    assert.equal(rustStats.mimeCalls, before, 'the module did not see it');
    // Under the unit count but over the byte count: 3 UTF-8 bytes a unit.
    const wide = { ...input, text: '界'.repeat(RUST_MAX_SEND_BYTES / 3 + 1) };
    same('over the cap in bytes', () => buildSentCopy(wide), false);
    buildSentCopy(wide);
    assert.equal(rustStats.mimeCalls, before, 'the module did not see the wide one either');
    // Just under it, both ways, the module answers.
    const under = { ...input, text: 'x'.repeat(RUST_MAX_SEND_BYTES - 4096) };
    same('just under the cap', () => buildSentCopy(under));
  } finally {
    Object.assign(LIMITS, { outboundMessageBytes: saved });
  }
});

test.after(() => {
  console.log(JSON.stringify({ outboundMimeDifferentialCases: tally }));
});
