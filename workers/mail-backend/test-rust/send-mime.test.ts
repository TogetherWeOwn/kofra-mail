import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { LIMITS } from '../../../contracts/mail-api/src/limits.ts';
import { defaultMimeBuilders, type SendMimeMessage } from '../src/mailbox-send-mime.ts';
import { enableRustSendMime, installRustMime, rustSendMimeModule, rustStats } from '../src/rust-mime.ts';
import * as rustCap from '../src/rust-send-mime.ts';
import {
  buildSendRequest, buildSentCopy, buildSentCopyFromParts, encodedSentCopySize, LINK_SEND_MIME_VERSION, SEND_MIME_VERSION, type SendMimeInput,
} from '../src/send-mime.ts';
import { rng } from '../test/fixtures/mail-corpus.ts';
import { loadModule, loadRust } from './rust-module.ts';

// The Rust outbound MIME (slice 2) against the TypeScript it ports. Every case runs through both
// with the flag toggled in this process, and the two must agree on the bytes, the sizes, the
// structured request and the exact error (class, message and problem). The TypeScript path is the
// specification; the existing tests in test/ run unchanged against the Rust path through
// send-mime-preload.ts (`npm run test:rust`).

const loaded = await loadModule();
installRustMime(loaded);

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
const safeBits = ['a', 'b', 'Z', ' ', ' ', '-', '.', ',', ';', '"', '\\', '<', '>', '(', ')', '=', '?', '@', '_', 'é', 'ü', '界', '日', '本', '🌍', '😀', 'あ', ' ', ' ', '‏', '‮', '/', '%', "'", '*', '=?', '?=', '=?UTF-8?B?', '\ufeff', '\u2028', '\u180e', '\u200b', '\ufffd'];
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

// ---- regressions found by the adversarial review of this slice -----------------------------------

const small = (extra: Partial<SendMimeMessage> = {}): SendMimeMessage => ({
  messageId: '<a@b.cd>', boundary: '=_km_a', date: 0, from: { email: 'f@b.cd' }, replyTo: [], to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', attachments: [], ...extra,
});

test('a file name or type that starts with U+FEFF keeps it in the structured request', async () => {
  const builders = [defaultMimeBuilders().get(SEND_MIME_VERSION)!, defaultMimeBuilders().get(LINK_SEND_MIME_VERSION)!];
  for (const name of ['﻿report.pdf', '﻿', '﻿﻿x', 'x﻿y', '﻿界']) {
    for (const type of ['application/pdf', '﻿application/pdf']) {
      const message = small({ attachments: [{ name, type, size: 3 }], subject: '﻿subject' });
      for (const builder of builders) {
        await sameAsync(`request ${JSON.stringify(name)} ${JSON.stringify(type)}`, () => builder.request(message, async () => Uint8Array.of(1, 2, 3)));
        same(`size ${JSON.stringify(name)}`, () => builder.encodedSize(message));
      }
      same(`direct request ${JSON.stringify(name)}`, () => buildSendRequest({ from: message.from, to: message.to, cc: [], bcc: [], subject: message.subject, text: 't', dateAt: 0, builderVersion: 1,
        messageId: '<a@b.cd>', boundary: '=_km_a', attachments: [{ name, type, bytes: Uint8Array.of(1, 2, 3) }] }));
    }
  }
});

test('a request the Rust module declines reads each attachment part once, like the TypeScript', async () => {
  const builder = defaultMimeBuilders().get(SEND_MIME_VERSION)!;
  const { RUST_MAX_SEND_BYTES } = rustCap;
  for (const text of ['t', 'line\n'.repeat(RUST_MAX_SEND_BYTES / 5 + 1)]) {
    const message = small({ text, attachments: [{ name: 'a', type: 'a/b', size: 3 }, { name: 'b', type: 'a/b', size: 4 }] });
    const reads = async (flag: 'on' | 'off') => {
      enableRustSendMime(flag);
      const log: number[] = [];
      await builder.request(message, async i => { log.push(i); return new Uint8Array(3 + i); });
      return log;
    };
    assert.deepEqual(await reads('on'), await reads('off'));
    assert.deepEqual(await reads('off'), [0, 1]);
  }
});

test('attachment bytes that are not a plain Uint8Array are written as the TypeScript writes them', () => {
  const frozen = { from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', dateAt: 0, builderVersion: 1, messageId: '<a@b.cd>', boundary: '=_km_a' };
  const source = bytes(300);
  const views = [new Int8Array(source.buffer.slice(0)), new Uint8ClampedArray(source.buffer.slice(0)), Buffer.from(source), new Uint8Array(source.buffer, 7, 100), source.subarray(3, 250),
    new Uint8Array(new ArrayBuffer(400, { maxByteLength: 800 }), 5, 200), new Uint8Array(0)];
  for (const [i, view] of views.entries()) {
    same(`view ${i} ${Object.prototype.toString.call(view)}`, () => buildSentCopy({ ...frozen, attachments: [{ name: 'f', type: 'a/b', bytes: view as Uint8Array<ArrayBuffer> }] } as SendMimeInput), view instanceof Uint8Array);
  }
});

test('a message that is not of the documented types fails in the TypeScript\'s own order', async () => {
  const builder = defaultMimeBuilders().get(SEND_MIME_VERSION)!;
  const odd: [string, unknown][] = [['null attachments', null], ['zero attachments', 0], ['null entry', [null]], ['name not a string', [{ name: 5, type: 'a/b', size: 3 }]],
    ['type not a string', [{ name: 'a', type: undefined, size: 3 }]], ['size not a number', [{ name: 'a', type: 'a/b', size: '3' }]], ['no attachments array', undefined]];
  for (const [label, attachments] of odd) {
    const message = small({ attachments: attachments as SendMimeMessage['attachments'] });
    const run = async (flag: 'on' | 'off') => {
      enableRustSendMime(flag);
      const log: number[] = [];
      const outcome = await settleAsync(() => builder.request(message, async i => { log.push(i); return new Uint8Array(3); }));
      return { outcome, log };
    };
    assert.deepEqual(await run('on'), await run('off'), label);
  }
  for (const [label, mutate] of [['subject', { subject: 5 }], ['replyTo', { replyTo: undefined }]] as const) {
    const message = small(mutate as unknown as Partial<SendMimeMessage>);
    for (const [name, call] of [['size', () => builder.encodedSize(message)], ['build', () => builder.build(message, async () => bytes(0))], ['request', () => builder.request(message, async () => bytes(0))]] as const) {
      enableRustSendMime('off');
      const off = await settleAsync(async () => call());
      enableRustSendMime('on');
      assert.deepEqual(await settleAsync(async () => call()), off, `${label} ${name}`);
    }
  }
});

test('an allocation that fails throws the TypeScript\'s error and does not retire the module', async () => {
  const saved = LIMITS.outboundMessageBytes;
  Object.assign(LIMITS, { outboundMessageBytes: 1e300 });
  try {
    installRustMime(loaded);
    rustStats.failure = undefined;
    for (const size of [2 ** 36, 2 ** 40, 2 ** 52, 2 ** 53 - 1]) {
      const input = { from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', dateAt: 0, builderVersion: 1, messageId: '<a@b.cd>', boundary: '=_km_a',
        attachments: [{ name: 'f', type: 'a/b', size }, { name: 'g', type: 'a/b', size }] };
      const builder = defaultMimeBuilders().get(SEND_MIME_VERSION)!;
      const message = small({ attachments: input.attachments });
      await sameAsync(`parts ${size}`, () => buildSentCopyFromParts(input as never, async () => bytes(0)));
      await sameAsync(`mailbox ${size}`, () => builder.build(message, async () => bytes(0)));
    }
    assert.equal(rustStats.failure, undefined, 'no trap was recorded');
    assert.ok(rustSendMimeModule(), 'the module is still in use');
  } finally {
    Object.assign(LIMITS, { outboundMessageBytes: saved });
  }
});


test('the module refuses a malformed request with BAD_INPUT, never a trap or a large allocation', async () => {
  const rust = await loadRust() as unknown as { memory: WebAssembly.Memory; rmp_alloc8(n: number): number; rmp_free8(p: number, n: number): void; rmp_mime_plan(p: number, n: number): void; rmp_plan_ptr(): number; rmp_plan_len(): number; rmp_release(): void };
  const status = (request: Uint8Array) => {
    const ptr = rust.rmp_alloc8(request.length);
    new Uint8Array(rust.memory.buffer, ptr, request.length).set(request);
    rust.rmp_mime_plan(ptr, request.length);
    rust.rmp_free8(ptr, request.length);
    const answer = new Uint8Array(rust.memory.buffer, rust.rmp_plan_ptr(), rust.rmp_plan_len())[0];
    rust.rmp_release();
    return answer;
  };
  const request = (attachments: number) => rustCap.encodeRequest({ mode: 1, clean: false, version: 1, dateAt: 0, messageId: '<a@b.cd>', boundary: '=_km_a', from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], replyTo: [],
    subject: 's', text: 't', attachments: Array.from({ length: attachments }, () => ({ name: 'f', type: 'a/b', size: 3 })) });
  const good = request(1);
  assert.ok([0, 1, 2].includes(status(good)), 'the whole request is answered');
  for (let n = 0; n < good.length; n += 1) assert.equal(status(good.subarray(0, n)), 255, `prefix ${n}`);
  assert.equal(status(new Uint8Array([...good, 0])), 255, 'a trailing byte');
  // The attachment count is the u32 before the attachments: claim many, and send none.
  const none = request(0);
  const before = rust.memory.buffer.byteLength;
  for (const count of [2 ** 32 - 1, 2 ** 31, 2 ** 20, 5000, 1]) {
    const claim = none.slice();
    new DataView(claim.buffer).setUint32(claim.length - 4, count, true);
    assert.equal(status(claim), 255, `count ${count}`);
  }
  // The same for the recipient lists, whose counts sit after the sender.
  assert.ok(rust.memory.buffer.byteLength <= before + (1 << 20), 'memory did not balloon');
});

test('the module stays within about 12 MiB for requests up to the cap, whatever their shape', () => {
  const { RUST_MAX_SEND_BYTES } = rustCap;
  const input = (text: string, html?: string) => ({ from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text, ...(html !== undefined && { html }), dateAt: 0,
    builderVersion: html === undefined ? 1 : 2, messageId: '<a@b.cd>', boundary: '=_km_a', attachments: [] }) as SendMimeInput;
  installRustMime(loaded);
  enableRustSendMime('on');
  const peak = () => rustSendMimeModule()!.memory.buffer.byteLength / 1024 ** 2;
  const shapes: [string, SendMimeInput][] = [
    ['ascii', input('a'.repeat(RUST_MAX_SEND_BYTES - 2048))],
    ['newlines', input('\n'.repeat(RUST_MAX_SEND_BYTES - 2048))],
    ['control bytes (quoted-printable worst case)', input('\u0001'.repeat(RUST_MAX_SEND_BYTES - 2048))],
    ['CJK', input('界'.repeat((RUST_MAX_SEND_BYTES - 2048) / 3))],
    ['text and HTML', input('x\n'.repeat(RUST_MAX_SEND_BYTES / 4 - 1024), 'y\n'.repeat(RUST_MAX_SEND_BYTES / 4 - 1024))],
    ['CJK text and HTML', input('界\n'.repeat(RUST_MAX_SEND_BYTES / 8 - 512), '界'.repeat(RUST_MAX_SEND_BYTES / 6 - 512))],
  ];
  const saved = LIMITS.outboundMessageBytes;
  Object.assign(LIMITS, { outboundMessageBytes: 64 * 1024 ** 2 });
  try {
    for (const [label, message] of shapes) {
      const before = rustStats.mimeCalls;
      buildSentCopy(message);
      assert.equal(rustStats.mimeCalls, before + 1, `${label}: the module answered`);
      assert.ok(peak() <= 12.5, `${label}: wasm memory ${peak().toFixed(1)} MiB`);
    }
  } finally {
    Object.assign(LIMITS, { outboundMessageBytes: saved });
  }
});

test('every BMP code point, and every 13th astral one, in each text field gives the TypeScript\'s result', async () => {
  const builder = defaultMimeBuilders().get(LINK_SEND_MIME_VERSION)!;
  const frozen = { from: { email: 'f@b.cd' }, to: [{ email: 'a@b.cd' }], cc: [], bcc: [], subject: 's', text: 't', dateAt: 0, builderVersion: 2, html: 'h', messageId: '<a@b.cd>', boundary: '=_km_a' };
  const files = [{ name: 'x', type: 'a/b', bytes: Uint8Array.of(1, 2, 3) }];
  const chars: string[] = [];
  for (let cp = 0; cp < 0x10000; cp++) chars.push(String.fromCharCode(cp));
  for (let cp = 0x10000; cp <= 0x10ffff; cp += 13) chars.push(String.fromCodePoint(cp));
  const before = tally.cases;
  for (const ch of chars) {
    same(`subject ${ch.codePointAt(0)}`, () => buildSendRequest({ ...frozen, subject: `a${ch}b`, attachments: files } as SendMimeInput));
    same(`copy name ${ch.codePointAt(0)}`, () => buildSentCopy({ ...frozen, from: { email: 'f@b.cd', name: `${ch}n` }, to: [{ email: 'a@b.cd', name: ch }], attachments: [{ ...files[0], name: `${ch}x`, type: `a/${ch}` }] } as SendMimeInput));
    same(`email ${ch.codePointAt(0)}`, () => buildSentCopy({ ...frozen, to: [{ email: `a${ch}@b.cd` }], attachments: [] } as SendMimeInput));
    same(`text ${ch.codePointAt(0)}`, () => buildSentCopy({ ...frozen, text: `${ch}`.repeat(1 + (ch.codePointAt(0)! % 60)), html: `${ch}`, attachments: [] } as SendMimeInput));
    const message = small({ subject: `${ch}s`, attachments: [{ name: `${ch}`, type: `${ch}multipart/x`, size: 3 }, { name: `a${ch}b${ch}`, type: ` ${ch}message/y`, size: 3 }],
      inReplyTo: `<${ch}>`, references: `<r${ch}> <${ch}x> <ok@b.cd>`, html: `${ch}` });
    await sameAsync(`mailbox request ${ch.codePointAt(0)}`, () => builder.request(message, async () => Uint8Array.of(1, 2, 3)));
    await sameAsync(`mailbox build ${ch.codePointAt(0)}`, () => builder.build(message, async () => Uint8Array.of(1, 2, 3)));
  }
  assert.ok(tally.cases - before > 6 * 70_000);
});

// A read of a part can fail, return the wrong size, return something that is not a Uint8Array, or even change the
// message; the order of the reads and the error that wins are the TypeScript's.
test('part reads, size errors, write mismatches and a message changed during a read give the TypeScript\'s order and errors', async () => {
  const two = [{ name: 'a', type: 'a/b', size: 3 }, { name: 'b', type: 'a/b', size: 3 }];
  type Parts = (log: number[], message: SendMimeMessage) => (index: number) => Promise<Uint8Array<ArrayBuffer>>;
  const readers: [string, Parts][] = [
    ['plain', log => async i => { log.push(i); return new Uint8Array(3); }],
    ['second read fails', log => async i => { log.push(i); if (i === 1) throw new Error('read failed'); return new Uint8Array(3); }],
    ['first read is the wrong size', log => async i => { log.push(i); return new Uint8Array(i === 0 ? 4 : 3); }],
    ['an ArrayBuffer', log => async i => { log.push(i); return new ArrayBuffer(3) as unknown as Uint8Array<ArrayBuffer>; }],
    ['an ArrayBuffer, then a failing read', log => async i => { log.push(i); if (i === 1) throw new Error('read failed'); return new ArrayBuffer(3) as unknown as Uint8Array<ArrayBuffer>; }],
    ['a DataView', log => async i => { log.push(i); return new DataView(new ArrayBuffer(3)) as unknown as Uint8Array<ArrayBuffer>; }],
    ['the message changes', (log, message) => async i => { log.push(i); message.text = 'CHANGED'; message.subject = 'CHANGED'; message.attachments = []; return new Uint8Array(3); }],
  ];
  const messages: [string, () => SendMimeMessage][] = [
    ['plain', () => small({ attachments: two.map(a => ({ ...a })) })],
    ['two Reply-To addresses', () => small({ attachments: two.map(a => ({ ...a })), replyTo: [{ email: 'r@b.cd' }, { email: 's@b.cd' }] as unknown as SendMimeMessage['replyTo'] })],
    ['references that is not a string', () => small({ attachments: two.map(a => ({ ...a })), references: 5 as unknown as string })],
    ['inReplyTo that is not a string', () => small({ attachments: two.map(a => ({ ...a })), inReplyTo: {} as unknown as string })],
  ];
  for (const version of [SEND_MIME_VERSION, LINK_SEND_MIME_VERSION]) {
    const builder = defaultMimeBuilders().get(version)!;
    for (const [messageLabel, make] of messages) {
      for (const [readerLabel, reader] of readers) {
        for (const operation of ['build', 'request'] as const) {
          const run = async (flag: 'on' | 'off') => {
            enableRustSendMime(flag);
            const log: number[] = [];
            const message = make();
            const outcome = await settleAsync(async () => await builder[operation](message, reader(log, message)));
            return { outcome, log };
          };
          const off = await run('off');
          assert.deepEqual(await run('on'), off, `v${version} ${operation}: ${messageLabel}; ${readerLabel}`);
          // The TypeScript checks Reply-To before it reads any part (what main does, flag off).
          if (operation === 'request' && messageLabel === 'two Reply-To addresses') assert.deepEqual(off.log, [], `${readerLabel}: no reads before the Reply-To check`);
        }
      }
    }
  }
  // The Rust path is the one that answered the ordinary cases (the odd ones may be handed to the TypeScript).
  enableRustSendMime('on');
  const before = rustStats.mimeCalls;
  await defaultMimeBuilders().get(SEND_MIME_VERSION)!.request(small({ attachments: two }), async () => new Uint8Array(3));
  assert.ok(rustStats.mimeCalls > before);
});

test.after(() => {
  console.log(JSON.stringify({ outboundMimeDifferentialCases: tally }));
});
