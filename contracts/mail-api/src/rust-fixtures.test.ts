// Writes and checks the golden files the Rust crate replays (crates/riaklo-mail-contract/tests/golden.rs).
// Normal mode asserts the committed files equal what the TypeScript produces now. After a change:
//   REGENERATE_FIXTURES=1 node --test contracts/mail-api/src/rust-fixtures.test.ts
// then commit ../fixtures and update the Rust types until `cargo test -p riaklo-mail-contract` passes.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  attachmentBudget, attachmentDisposition, canonicalMailText, ERROR_CODES, ERROR_STATUS, hasHeaderControl, indexedAttachmentName,
  isLinkExpiry, isSafeMessageId, LIMITS, mailTextHtml, MESSAGE_ID_MAX, pathParams, problem, PROBLEM_TYPE_PREFIX, ROUTES,
  STORAGE_CHECK_REASONS, threadingHeaders, VIEWS,
} from './index.ts';
import type { Domain, FileLink, Identity, LinkLocation, LinkUpload, Message, MailErrorCode, Problem, Send, Session, View } from './index.ts';
import { contractFixture, rejectedFixtures, wireFixtures } from './rust-fixtures.ts';

const fixturesDir = new URL('../fixtures/', import.meta.url);
const regenerate = process.env.REGENERATE_FIXTURES === '1';

/** Plain JSON value with sorted object keys and no `undefined`, so the files are deterministic. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = canonical(item);
    }
    return out;
  }
  return value;
}
const pretty = (value: unknown) => `${JSON.stringify(canonical(value), null, 2)}\n`;

// ------------------------------------------------------------------ wire.json

function wireText(): string {
  return pretty({ valid: wireFixtures, rejected: rejectedFixtures, contract: contractFixture });
}

// ------------------------------------------------------------------ vectors.json

/** mulberry32: a small seeded generator, so the vectors are the same on every run. */
function prng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)];
  return { next, int, pick, chance: (p: number) => next() < p };
}

const code = (...points: number[]) => points.map((p) => String.fromCodePoint(p));
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i));
const alphabets = {
  ascii: [...'abcXYZ019 ._-+@!~*\'()[]{}<>&"=,:;?#%$^|`/\\'],
  word: [...'abcdefghijklmnopqrstuvwxyzABCDEFGH0123456789'],
  controls: [...range(0, 0x1f), ...range(0x7f, 0x9f)],
  breaks: ['\r', '\n', '\r\n', '\n\r', '\t', '\r\r', '\n\n'],
  combining: [...code(0x0300, 0x0301, 0x0308, 0x20d7, 0x3099), 'é', 'ä'],
  bmp: [...'éßüÅΩ日本語한ﬁ', ...code(0xfffd, 0xfeff, 0x2028, 0x2029, 0xa0, 0x200b, 0x200d, 0xfffe, 0xffff, 0xe000)],
  astral: code(0x10000, 0x1f600, 0x1d11e, 0x1f468, 0x10ffff, 0xe0001, 0x2a6d6),
  bidi: code(0x61c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069),
  nearBidi: code(0x61b, 0x61d, 0x2010, 0x202f, 0x2065, 0x206a, 0x200c, 0x180e),
};
type Profile = readonly (keyof typeof alphabets)[];
const profiles: Profile[] = [
  ['ascii', 'word'], ['word'], ['ascii', 'controls'], ['ascii', 'breaks'], ['word', 'bmp', 'combining'], ['word', 'astral', 'bmp'],
  ['ascii', 'bidi', 'nearBidi'], ['ascii', 'word', 'controls', 'breaks', 'combining', 'bmp', 'astral', 'bidi', 'nearBidi'],
];

function text(r: ReturnType<typeof prng>, maxLength: number, profile: Profile = r.pick(profiles)): string {
  const length = r.int(maxLength + 1);
  let out = '';
  for (let i = 0; i < length; i++) out += r.pick(alphabets[r.pick(profile)]);
  return out;
}

type Case = { in: unknown; out: unknown };
const vectors: Record<string, Case[]> = {};
const add = (fn: string, input: unknown, out: unknown) => (vectors[fn] ??= []).push({ in: input, out });

function generate(): Record<string, unknown> {
  for (const key of Object.keys(vectors)) delete vectors[key];
  const r = prng(0x4b6f6672);

  // hasHeaderControl: every code point below 0x100, the cases of headers.test.ts, then fuzz.
  for (let cp = 0; cp < 0x100; cp++) add('hasHeaderControl', String.fromCodePoint(cp), hasHeaderControl(String.fromCodePoint(cp)));
  for (const t of ['a\rb', 'a\nb', 'a\u0000b', 'a\u007fb', 'a\u0085b', 'plain', 'tab\tseparated', 'é and 日本', '', ' ', '\u0085', ' ']) add('hasHeaderControl', t, hasHeaderControl(t));
  for (let i = 0; i < 400; i++) { const t = text(r, 24); add('hasHeaderControl', t, hasHeaderControl(t)); }

  // isSafeMessageId
  const id = (n: number, bytes = 20) => { const tail = `.${n}@example.net>`; return `<${'x'.repeat(bytes - 1 - tail.length)}${tail}`; };
  const unsafe = ['<a@example.net>\rBcc: victim@example.org', '<a@example.net>\nX: 1', '<a\u0000@example.net>', '<a b@example.net>', '<é@example.net>', 'a@example.net', '<a<b@example.net>'];
  for (const v of [...unsafe, '<a.b+c@example.net>', id(1, MESSAGE_ID_MAX), id(1, MESSAGE_ID_MAX + 1), id(1, MESSAGE_ID_MAX - 1), id(1, MESSAGE_ID_MAX + 2), '', '<>', '<', '>', '<a>', '<a>\n', ' <a>', '<a> ', '<a>>', '<<a>', '<a\u007f>', '<a\u0080>', '<a=b>', '<a?b>', '<a;b>']) add('isSafeMessageId', v, isSafeMessageId(v));
  for (let i = 0; i < 500; i++) {
    const inner = text(r, 16, r.pick([['word'], ['ascii'], ['ascii', 'word'], ['ascii', 'controls'], ['word', 'bmp']] as Profile[]));
    const v = r.chance(0.8) ? `<${inner}>` : r.chance(0.5) ? `<${inner}` : `${inner}>`;
    add('isSafeMessageId', v, isSafeMessageId(v));
  }

  // indexedAttachmentName: headers.test.ts cases, byte-limit edges, fuzz.
  const names = ['a\r\nb/c\\d.txt', '\u0000', 'invoice‮fdp.exe', 'a⁦b⁩‏c', 'd؜e', '', 'plain.txt', '..', '/', '\\', 'é'.repeat(300), 'é'.repeat(127), 'é'.repeat(128), '日'.repeat(85), '日'.repeat(86), '😀'.repeat(63), '😀'.repeat(64), `${'x'.repeat(254)}é`, `${'x'.repeat(253)}é`, `${'x'.repeat(252)}😀`, `${'x'.repeat(251)}😀`, 'x'.repeat(255), 'x'.repeat(256), `${'x'.repeat(300)}\u0000`, `\u0000${'y'.repeat(300)}`];
  for (const n of names) add('indexedAttachmentName', n, indexedAttachmentName(n));
  for (let i = 0; i < 600; i++) { const n = text(r, 40); add('indexedAttachmentName', n, indexedAttachmentName(n)); }
  for (let i = 0; i < 40; i++) { const n = text(r, 140, ['word', 'bmp', 'astral', 'bidi']); add('indexedAttachmentName', n, indexedAttachmentName(n)); }

  // attachmentDisposition
  for (const n of ['a "b";c*(d)\'é.txt', '😀', '', 'report final.pdf', 'a;b', 'a"b', "it's", 'x*y', '(1)', 'é', '日本語.txt', 'a\\b', 'a/b', '~!._-', '%', '+ ', ...names.slice(0, 12)]) add('attachmentDisposition', n, attachmentDisposition(n));
  for (let i = 0; i < 500; i++) { const n = text(r, 30); add('attachmentDisposition', n, attachmentDisposition(n)); }

  // threadingHeaders
  const limitsList = [0, 1, 20, 50, 100, 150, 300, 600, 2048];
  const ids = (count: number) => Array.from({ length: count }, (_, i) => {
    const roll = r.next();
    if (roll < 0.1) return r.pick(unsafe);
    if (roll < 0.14) return text(r, 12);
    return id(i + 1, 24 + r.int(60));
  });
  const chain15 = Array.from({ length: 15 }, (_, i) => id(i + 1));
  const fixed: [string[], number][] = [
    [[], 2048], [[id(1)], 2048], [chain15, 2048], [Array.from({ length: 6 }, (_, i) => id(i + 1, 30)), 100],
    [[id(1), id(9, 60)], 50], [[id(9, 60), id(2)], 50], [[id(1, 30), id(2, 30)], 50],
    [[id(1), ...unsafe, id(2)], 2048], [[id(1), unsafe[0]], 2048], [[unsafe[0]], 2048], [[id(1, MESSAGE_ID_MAX)], 2048], [[id(1, MESSAGE_ID_MAX)], 100],
  ];
  for (const [chain, max] of fixed) add('threadingHeaders', { ids: chain, headerValueBytes: max }, threadingHeaders(chain, { headerValueBytes: max }));
  for (let i = 0; i < 600; i++) {
    const chain = ids(r.int(17));
    const max = r.pick(limitsList);
    add('threadingHeaders', { ids: chain, headerValueBytes: max }, threadingHeaders(chain, { headerValueBytes: max }));
  }

  // isLinkExpiry: values of any JSON type, with several maxima.
  const values: unknown[] = ['never', 'Never', 'NEVER', ' never', 'forever', '', '7', null, true, false, [], {}, [7], { days: 7 }, 0, 1, 2, 7, 30, 90, 365, 3649, 3650, 3651, 5000, -1, -0.5, 0.5, 1.5, 7.5, 30.000001, 1e6, 4294967295, 4294967296, 2 ** 53, 2 ** 53 - 1, 1e21, -1e21];
  for (const max of [3650, 90, 1, 10, 100000]) for (const v of values) add('isLinkExpiry', { value: v, maxDays: max }, isLinkExpiry(v, { linkExpiryMaxDays: max }));
  for (let i = 0; i < 120; i++) { const v = r.int(4200); const max = r.pick([3650, 365, 30, 4000]); add('isLinkExpiry', { value: v, maxDays: max }, isLinkExpiry(v, { linkExpiryMaxDays: max })); }

  // canonicalMailText and mailTextHtml
  const mail = ['', 'a\r\nb\rc\nd\r\r\n\n', '\r', '\n', '\r\n', '\n\r', 'a<&>"\'b', '<b>"x" & y</b>\r\n', 'é\r日\n😀'];
  for (const t of mail) { add('canonicalMailText', t, canonicalMailText(t)); add('mailTextHtml', t, mailTextHtml(t)); }
  const markup = ['ascii', 'breaks', 'word', 'bmp', 'astral'] as const;
  for (let i = 0; i < 300; i++) {
    const t = text(r, 30, r.pick([markup, ['breaks', 'ascii'], ['breaks'], ['ascii']] as Profile[]));
    add('canonicalMailText', t, canonicalMailText(t));
    add('mailTextHtml', t, mailTextHtml(t));
  }

  // attachmentBudget
  const outbound = [5 * 1024 * 1024, 24 * 1024 * 1024, 26214400, 64 * 1024 * 1024, 20000, 16384, 1000, 0, 2 ** 40, 2 ** 50];
  const bodies: (string | number)[] = ['', 'hello', 'a\nb\rc\r\nd', 'é'.repeat(500), '<&>"'.repeat(200), 'x'.repeat(5000), 0, 1, 76, 77, 1000, 100000, 5 * 1024 * 1024, 2 ** 20, 2 ** 31, 2 ** 40, 2 ** 52, 1e15, Number.MAX_SAFE_INTEGER];
  for (const limit of outbound) for (const body of bodies) {
    const links = r.pick([0, 0, 1, 3, 12, 32, 40]);
    add('attachmentBudget', { outboundMessageBytes: limit, body, fileLinks: links }, attachmentBudget({ outboundMessageBytes: limit }, body, links));
  }
  for (let i = 0; i < 400; i++) {
    const body = r.chance(0.5) ? text(r, 300) : r.int(r.pick([100, 10000, 6_000_000]));
    const limit = r.pick(outbound.slice(0, 7));
    const links = r.int(41);
    add('attachmentBudget', { outboundMessageBytes: limit, body, fileLinks: links }, attachmentBudget({ outboundMessageBytes: limit }, body, links));
  }

  // problem
  const prefixes = [PROBLEM_TYPE_PREFIX, 'https://docs.example.com/mail/errors/', 'x/', ''];
  for (const c of ERROR_CODES) {
    add('problem', { code: c, extra: {}, prefix: PROBLEM_TYPE_PREFIX }, problem(c, {}));
    add('problem', { code: c, extra: {}, prefix: 'https://docs.example.com/mail/errors/' }, problem(c, {}, 'https://docs.example.com/mail/errors/'));
  }
  for (let i = 0; i < 160; i++) {
    const c: MailErrorCode = r.pick(ERROR_CODES);
    const extra: Omit<Partial<Problem>, 'code' | 'status' | 'type'> = {};
    if (r.chance(0.3)) extra.title = text(r, 12);
    if (r.chance(0.5)) extra.detail = text(r, 30);
    if (r.chance(0.5)) extra.requestId = `req_${r.int(1e6)}`;
    if (r.chance(0.3)) extra.errors = [{ field: `/${text(r, 6, ['word'])}`, code: r.pick(['required', 'invalid', 'too_long', 'too_many', 'not_allowed'] as const) }];
    if (r.chance(0.3)) extra.limit = r.int(1e7);
    if (r.chance(0.3)) extra.retryAfterSeconds = r.int(3600);
    if (r.chance(0.3)) extra.maxAgeSeconds = r.int(3600);
    if (r.chance(0.3)) extra.reason = r.pick(STORAGE_CHECK_REASONS);
    const prefix = r.pick(prefixes);
    add('problem', { code: c, extra, prefix }, problem(c, extra, prefix));
  }

  // pathParams: every route, then fuzz over the characters that matter.
  for (const spec of Object.values(ROUTES)) add('pathParams', spec.path, pathParams(spec));
  for (const p of ['', '{', '}', '{}', '{a}', '{a}{b}', '{{a}', '{a}}', '{1}', '{a1}', '{aB}', '{é}', '/x/{y}/z', '{a-b}', '{a b}', '{ab', 'ab}']) add('pathParams', p, pathParams({ path: p }));
  const pathChars = [...'{}{}{}/abzAZ019-_ é'];
  for (let i = 0; i < 150; i++) {
    const length = r.int(24);
    let p = '';
    for (let j = 0; j < length; j++) p += r.pick(pathChars);
    add('pathParams', p, pathParams({ path: p }));
  }

  // The character sets behind the Rust predicates, over every code point except surrogates.
  const rangesOf = (test: (c: string) => boolean) => {
    const found: [number, number][] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      if (!test(String.fromCodePoint(cp))) continue;
      const last = found[found.length - 1];
      if (last && last[1] === cp - 1) last[1] = cp; else found.push([cp, cp]);
    }
    return found;
  };
  const charsets = {
    // The name loses the character (one character in, `attachment` out): \p{Cc}, \p{Bidi_Control}, `/`, `\`.
    removedFromAttachmentName: rangesOf((c) => indexedAttachmentName(c) === 'attachment'),
    headerControl: rangesOf(hasHeaderControl),
    safeMessageIdBodyChar: rangesOf((c) => isSafeMessageId(`<${c}>`)),
  };
  return { ...vectors, charsets };
}

/** One case per line, so the file stays small and a diff shows single cases. */
function vectorsText(): string {
  const all = generate();
  const lines: string[] = [];
  for (const [fn, cases] of Object.entries(all).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (fn === 'charsets') lines.push(`  ${JSON.stringify(fn)}: ${JSON.stringify(canonical(cases))}`);
    else lines.push(`  ${JSON.stringify(fn)}: [\n${(cases as Case[]).map((c) => `    ${JSON.stringify(canonical(c))}`).join(',\n')}\n  ]`);
  }
  return `{\n${lines.join(',\n')}\n}\n`;
}

function check(name: string, produced: string) {
  const file = new URL(name, fixturesDir);
  if (regenerate) {
    mkdirSync(fixturesDir, { recursive: true });
    writeFileSync(file, produced);
    return;
  }
  assert.ok(existsSync(file), `${name} is missing: run REGENERATE_FIXTURES=1 node --test contracts/mail-api/src/rust-fixtures.test.ts`);
  assert.ok(readFileSync(file, 'utf8') === produced, `${name} differs from what the TypeScript produces now: regenerate it (REGENERATE_FIXTURES=1), commit it and update the Rust types`);
}

// ------------------------------------------------------------------ tests

test('wire.json equals what the TypeScript fixtures produce', () => check('wire.json', wireText()));

test('vectors.json equals what the TypeScript functions produce', () => check('vectors.json', vectorsText()));

test('the vectors are plenty, well formed and cover every function', () => {
  const body = vectorsText();
  assert.doesNotMatch(body, /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/, 'a lone surrogate cannot be a Rust string');
  assert.ok(Buffer.byteLength(body) < 1_500_000, `vectors.json is ${Buffer.byteLength(body)} bytes`);
  const counts = Object.fromEntries(Object.entries(vectors).map(([fn, cases]) => [fn, cases.length]));
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  assert.ok(total >= 3000, `${total} vectors`);
  for (const fn of ['hasHeaderControl', 'isSafeMessageId', 'indexedAttachmentName', 'attachmentDisposition', 'threadingHeaders', 'isLinkExpiry', 'canonicalMailText', 'mailTextHtml', 'attachmentBudget', 'problem', 'pathParams']) {
    assert.ok(counts[fn] >= 40, fn);
  }
  console.log(`rust-fixtures: ${total} function vectors`, JSON.stringify(counts));
});

test('the golden covers every route, error code and limit', () => {
  const golden = JSON.parse(wireText()) as { valid: Record<string, unknown>; contract: typeof contractFixture };
  assert.deepEqual(golden.contract.routes.map((route) => route.operation), Object.keys(ROUTES));
  assert.deepEqual(golden.contract.errorCodes, ERROR_CODES);
  assert.deepEqual(Object.keys(golden.contract.errorStatus).sort(), [...ERROR_CODES].sort());
  assert.deepEqual(Object.keys(golden.contract.limits).sort(), Object.keys(LIMITS).sort());
  assert.deepEqual(golden.contract.limits, JSON.parse(JSON.stringify(LIMITS)));
  assert.deepEqual(golden.contract.errorStatus, JSON.parse(JSON.stringify(ERROR_STATUS)));
  assert.deepEqual(golden.contract.storageCheckReasons, [...STORAGE_CHECK_REASONS]);
  assert.deepEqual(golden.contract.views, [...VIEWS]);
  for (const c of ERROR_CODES) assert.ok(`Problem.code_${c}` in golden.valid, c);
  for (const reason of STORAGE_CHECK_REASONS) assert.ok(`Problem.storage_${reason}` in golden.valid, reason);
});

// Record types make each list exhaustive: tsc fails when a union gains a member.
const all = <T extends string>(record: Record<T, true>) => Object.keys(record);
const folders = all<Message['folder']>({ inbox: true, archive: true, spam: true, trash: true });
const enumCoverage: [type: string, path: string, values: readonly unknown[]][] = [
  ['Message', 'folder', folders],
  ['ThreadSummary', 'folders', folders],
  ['ThreadChange', 'folder', folders],
  ['ViewList', 'items.view', all<View>({ inbox: true, starred: true, sent: true, archive: true, spam: true, trash: true, all: true })],
  ['Verdict', 'level', ['none', 'spam', 'suspicious', 'phishing']],
  ['Verdict', 'reasons', ['own_domain_without_dmarc_pass', 'lookalike_domain', 'link_text_mismatch', 'dangerous_attachment', 'spam_score', 'user_reported']],
  ['Message', 'send.state', all<NonNullable<Message['send']>['state']>({ sending: true, sent: true, partial: true, failed: true, delayed: true })],
  ['Identity', 'kind', all<Identity['kind']>({ primary: true, alias: true, alias_domain: true, group: true })],
  ['Identity', 'sendAs', all<Identity['sendAs']>({ active: true, pending: true })],
  ['Send', 'state', all<Send['state']>({ pending: true, sending: true, sent: true, partial: true, failed: true, delayed: true, cancelled: true })],
  ['Send', 'recipients.state', ['pending', 'sent', 'failed', 'suppressed']],
  ['FileLink', 'state', all<FileLink['state']>({ pending: true, live: true, expired: true, revoked: true })],
  ['LinkLocation', 'state', all<LinkLocation['state']>({ active: true, deleting: true })],
  ['LinkUpload', 'state', all<LinkUpload['state']>({ uploading: true, complete: true, abandoned: true })],
  ['Domain', 'kind', all<Domain['kind']>({ primary: true, secondary: true, alias: true })],
  ['Domain', 'routing', all<Domain['routing']>({ off: true, pending: true, active: true })],
  ['Domain', 'sending', all<Domain['sending']>({ off: true, pending: true, active: true })],
  ['Alias', 'sendAs', ['off', 'pending', 'active']],
  ['Session', 'workspace.role', all<Session['workspace']['role']>({ member: true, admin: true })],
  ['Member', 'status', ['active', 'invited']],
  ['DriveImportInput', 'mode', ['copy', 'link']],
  ['DomainInput', 'kind', ['secondary', 'alias']],
  ['Settings', 'undoSeconds', [5, 10, 20, 30]],
  ['DraftAttachmentRef', 'kind', ['upload', 'message', 'link', 'file_link']],
  ['DraftAttachment', 'kind', ['upload', 'message', 'link', 'file_link']],
  ['DraftInput', 'attachments.kind', ['upload', 'message', 'link', 'file_link']],
  ['DraftAttachmentRef', 'expiry', ['never']],
  ['FieldError', 'code', ['required', 'invalid', 'too_long', 'too_many', 'not_allowed']],
  ['Problem', 'reason', [...STORAGE_CHECK_REASONS]],
];

function collect(value: unknown, path: string[]): unknown[] {
  if (Array.isArray(value)) return value.flatMap((item) => collect(item, path));
  if (path.length === 0) return [value];
  if (value === null || typeof value !== 'object') return [];
  return collect((value as Record<string, unknown>)[path[0]], path.slice(1));
}

test('the fixtures use every member of every union', () => {
  for (const [type, path, values] of enumCoverage) {
    const found = new Set(Object.entries(wireFixtures).filter(([name]) => name.split('.')[0] === type).flatMap(([, doc]) => collect(doc, path.split('.'))));
    for (const value of values) assert.ok(found.has(value), `${type}.${path} never has ${JSON.stringify(value)}`);
  }
  const linkExpiries = Object.entries(wireFixtures).filter(([name]) => name.startsWith('DraftAttachment')).flatMap(([, doc]) => collect(doc, ['expiry']));
  assert.ok(linkExpiries.some((expiry) => typeof expiry === 'number'));
  assert.ok(linkExpiries.includes('never'));
  assert.equal(wireFixtures['Page<FileLink>.last'].nextCursor, null);
  assert.equal(wireFixtures['LinkLocation.active'].rotatedAt, null);
  assert.equal(typeof wireFixtures['LinkLocation.rotated'].rotatedAt, 'string');
});

test('the rejected documents are not also valid fixtures', () => {
  const key = (name: string, doc: unknown) => `${name.split('.')[0]} ${JSON.stringify(canonical(doc))}`;
  const valid = new Set(Object.entries(wireFixtures).map(([name, doc]) => key(name, doc)));
  for (const [name, doc] of Object.entries(rejectedFixtures)) {
    assert.ok(!valid.has(key(name, doc)), name);
    assert.ok(name.split('.')[0] in typeNames(), `${name} names no known type`);
  }
});

function typeNames(): Record<string, true> {
  return Object.fromEntries(Object.keys(wireFixtures).map((name) => [name.split('.')[0], true]));
}
