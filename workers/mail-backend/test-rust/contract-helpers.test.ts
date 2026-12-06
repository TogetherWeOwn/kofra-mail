import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { authVerdict } from '../src/auth-verdict.ts';
import { MAX_PARSED_PART_BYTES, MAX_RAW_BYTES, readExact } from '../src/bytes.ts';
import { isLinkFileName, isLinkHost, isLinkUploadId } from '../src/link-values.ts';
import { mailboxName } from '../src/mailbox-name.ts';
import { isObjectDigest, parseObjectKey } from '../src/object-key.ts';
import { NOTICE_BACKOFF_MAX_MS, NOTICE_BACKOFF_MS, RESTORING_NOTICE_MS } from '../src/send-result-backoff.ts';
import { loadContract, type Contract } from './contract-module.ts';

// Differential tests of the slice 3 helpers: each case goes through the wasm module and the real
// TypeScript function (the flag is not enabled in this process, so the imports above are the
// TypeScript), and the results must be identical. Seeded, so a failure repeats.

let c: Contract;
before(async () => { c = await loadContract(); });

const counts: Record<string, number> = {};
const count = (suite: string, n = 1) => { counts[suite] = (counts[suite] ?? 0) + n; };
after(() => {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(`contract differential cases: ${total}\n${Object.entries(counts).map(([k, v]) => `  ${k}: ${v}`).join('\n')}`);
});

function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    chance: (p: number) => next() < p,
    pick<T>(items: readonly T[]): T { return items[Math.floor(next() * items.length)]; },
  };
}

// ---------------------------------------------------------------- authVerdict

const SPEC_CASES: Array<[string, string | null, string, string]> = [
  ['aligned pass', 'mx.example; dmarc=pass header.from=example.test', 'alice@example.test', 'pass'],
  ['unaligned pass', 'mx.example; dmarc=pass header.from=other.test', 'alice@example.test', 'unaligned'],
  ['fail', 'mx.example; dmarc=fail header.from=example.test', 'alice@example.test', 'fail'],
  ['explicit none', 'mx.example; dmarc=none', 'alice@example.test', 'none'],
  ['absent DMARC', 'mx.example; spf=pass', 'alice@example.test', 'none'],
  ['absent header', null, 'alice@example.test', 'none'],
  ['multiple From addresses', 'mx.example; dmarc=pass header.from=example.test', 'a@example.test, b@example.test', 'unaligned'],
  ['case-insensitive alignment', 'mx.example; DMARC=PASS HEADER.FROM=EXAMPLE.test', 'alice@example.TEST', 'pass'],
];

test('authVerdict: the cases of test/auth-verdict.test.ts', () => {
  for (const [name, header, from, expected] of SPEC_CASES) {
    assert.equal(c.authVerdict(header, from, true), expected, name);
    assert.equal(authVerdict(header, from), expected, name);
    count('authVerdict spec');
  }
});

const WS = [' ', ' ', '\t', '\n', '\r\n', '\v', '\f', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', '　', '﻿',
  // Not JavaScript whitespace.
  '\u0085', '᠎', '​', '⁠'];
const HOSTS = ['example.test', 'EXAMPLE.TEST', 'Example.Test', 'example.test:25', '(example.test)', 'example.test(comment)', 'example.test)', 'exämple.test',
  'EXÄMPLE.TEST', 'xn--exmple-cua.test', 'İstanbul.test', 'i̇stanbul.test', 'I', 'ı', 'İ', 'K', 'K', 'Ω', 'µ', 'ΑΣ', 'ας', 'ασ',
  'Σ', 'ς', 'ẞ', 'ß', 'SS', '𝐀.test', '𐐀.test', '𐐨.test', '\ud800.test', '\udc00', 'a\ud800Σ', 'aΣ\ud800', '\ud800Σ',
  'a.Σ', 'aΣ.b', 'aΣ́', 'aΣ́b', 'Σ́', 'a·Σ', '', 'a;b', 'a\tb', 'é.test', 'É.TEST'];
const LOCALS = ['alice', 'Alice', 'a.b', 'a b', '"a@b"', '', 'x@y', 'é'];
const RESULT_WORDS = ['pass', 'PASS', 'Pass', 'pAsS', 'fail', 'FAIL', 'none', 'NONE', 'unaligned', 'quarantine', 'reject', 'temperror', 'permerror', 'bestguesspass', 'internal',
  'INTERNAL', 'Internal', 'passx', 'pass1', 'pass-x', 'pa ss', 'passſ', 'passK', 'K', '', '1', 'abcdefghijklmnop', 'abcdefghijklmnopq', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'pass\n', 'pass '];
const NASTY = [';', ' ', '\t', '\n', '=', '(', ')', '\ud800', '\udc00', ' ', ' ', '﻿', 'd', 'h', '.', ','];

function authCase(r: ReturnType<typeof prng>): { results: string | null; from: string; single: boolean } {
  const ws = () => (r.chance(0.5) ? '' : r.pick(WS).repeat(1 + r.int(2)));
  const sep = () => r.pick([';', '; ', ';\n\t', ' ; ', ';;', '; ', ';﻿', ';', ';', '\n;', '']);
  let host = r.pick(HOSTS);
  const headerFrom = () => {
    host = r.chance(0.5) ? r.pick(HOSTS.slice(0, 5)) : r.pick(HOSTS);
    const field = r.chance(0.5) ? 'header.from=' : r.pick(['header.from=', 'header.from=', 'header.from=', 'HEADER.FROM=', 'Header.From=', 'header.from =', 'header.from= ', 'header_from=', 'xheader.from=', '(header.from=', ';header.from=']);
    return `${r.pick([' ', ' ', '\t', '\n', '', ' ', '  ', ' '])}${field}${host}${r.chance(0.2) ? ` header.d=${r.pick(HOSTS)}` : ''}`;
  };
  const token = () => {
    const kind = r.int(10);
    if (kind === 0) return `spf=${r.pick(['pass', 'fail', 'softfail'])} smtp.mailfrom=${r.pick(HOSTS)}`;
    if (kind === 1) return `dkim=${r.pick(['pass', 'fail'])}${ws()}header.d=${r.pick(HOSTS)} header.s=sel`;
    if (kind === 2) return r.pick(['mx.example.test', 'arc=none', 'auth=pass', '']);
    const name = r.pick(['dmarc', 'dmarc', 'dmarc', 'DMARC', 'DmArC', 'Dmarc', 'dmarcc', 'dmar', 'xdmarc', 'd marc', 'dmarc ', 'ıdmarc', 'dmärc']);
    const eq = r.pick(['=', '=', '=', '=', '==', ' =', '= ', '']);
    return `${name}${eq}${r.pick(RESULT_WORDS)}${r.chance(0.85) ? headerFrom() : ''}${r.chance(0.2) ? ` policy.applied-disposition=${r.pick(['none', 'reject'])}` : ''}`;
  };
  let results: string | null;
  const shape = r.next();
  if (shape < 0.03) results = null;
  else if (shape < 0.05) results = '';
  else {
    const parts: string[] = r.chance(0.6) ? ['mx.example.test'] : [];
    const dmarcFirst = r.chance(0.5);
    if (dmarcFirst) parts.push(`dmarc=${r.pick(['pass', 'pass', 'fail'])}${headerFrom()}`);
    for (let i = 1 + r.int(4); i > 0; i--) parts.push(token());
    results = parts.map((p, i) => (i ? sep() + ws() + p : ws() + p)).join('');
    if (r.chance(0.15)) {
      const at = r.int(results.length + 1);
      results = r.chance(0.5) ? results.slice(0, at) + r.pick(NASTY) + results.slice(at) : results.slice(0, at) + results.slice(at + 1 + r.int(3));
    }
  }
  const mangle = (s: string) => Array.from(s, ch => (r.chance(0.5) ? ch.toUpperCase() : ch.toLowerCase())).join('');
  let from: string;
  const form = r.next();
  if (form < 0.55) from = `${r.pick(LOCALS)}@${mangle(host.split(/[\s;()]/)[0])}`;
  else if (form < 0.7) from = `${ws()}${r.pick(LOCALS)}@${mangle(host.split(/[\s;()]/)[0])}${ws()}`;
  else if (form < 0.78) from = `${r.pick(['Alice <', '<', '"x" <'])}${r.pick(LOCALS)}@${mangle(host)}>`;
  else from = r.pick(['alice@example.test', 'a@b, c@d', 'a b@example.test', '', ' ', '@', 'noat', 'x@@example.test', 'a@b@example.test', 'ALICE@EXAMPLE.TEST', 'alice@example.test.', 'alice@', ' alice@example.test ', 'a@İstanbul.test', 'a@i̇stanbul.test', 'a@\ud800', 'a@AΣ']);
  return { results, from, single: r.chance(0.85) };
}

test('authVerdict: grammar fuzz, 200,000 cases', () => {
  const r = prng(0x5eed0001);
  const seen: Record<string, number> = {};
  let unsupported = 0;
  for (let i = 0; i < 200_000; i++) {
    const { results, from, single } = authCase(r);
    const expected = authVerdict(results, from, single);
    const got = c.authVerdict(results, from, single);
    if (got === 'unsupported') { unsupported++; continue; }
    assert.equal(got, expected, JSON.stringify({ results, from, single }));
    seen[expected === 'pass' || expected === 'unaligned' || expected === 'none' ? expected : 'other'] = (seen[expected === 'pass' || expected === 'unaligned' || expected === 'none' ? expected : 'other'] ?? 0) + 1;
    count('authVerdict fuzz');
  }
  console.log(`authVerdict fuzz outcomes ${JSON.stringify(seen)}, unsupported ${unsupported}`);
  for (const key of ['pass', 'unaligned', 'none', 'other']) assert.ok((seen[key] ?? 0) > 5000, `the fuzzer reaches ${key}`);
  assert.equal(unsupported, 0);
});

test('authVerdict: every code point lower-cases as V8 does, alone and in Final_Sigma contexts', () => {
  const codePoints: string[] = [];
  for (let cp = 0; cp <= 0xffff; cp++) codePoints.push(String.fromCharCode(cp));
  for (let cp = 0x10000; cp <= 0x10ffff; cp++) codePoints.push(String.fromCodePoint(cp));
  const unsupported = new Set<number>();
  const mismatches: string[] = [];
  const probe = (t: string, cp: number) => {
    const lower = t.toLowerCase();
    // The header.from side has to be one token; the From side is the domain after the last '@'.
    for (const [hf, domain] of [[t, t.toUpperCase()], [t, lower], [lower, t], [t.toUpperCase(), lower]] as const) {
      const results = `dmarc=pass header.from=${hf}`;
      const from = `u@${domain}`;
      const expected = authVerdict(results, from, true);
      const got = c.authVerdict(results, from, true);
      count('authVerdict code points');
      if (got === 'unsupported') unsupported.add(cp);
      else if (got !== expected && mismatches.length < 20) mismatches.push(`U+${cp.toString(16)} ${JSON.stringify(results)} ${JSON.stringify(from)}: rust ${got}, ts ${expected}`);
    }
  };
  for (const s of codePoints) {
    const cp = s.codePointAt(0)!;
    probe(s, cp);
    probe(`aΣ${s}`, cp); // a sigma before the character: final unless a cased letter follows
    probe(`${s}Σ`, cp); // a sigma after it: final only if a cased letter precedes
    probe(`${s}Σa`, cp);
  }
  console.log(`code points whose Rust lower-casing is reported unsupported: ${unsupported.size}`);
  assert.deepEqual(mismatches, []);
  // The set of auth_verdict.rs, where workerd's older Unicode data differs (see contract-workerd.test.ts), plus the
  // code points whose upper-case form is in it (the probes compare against t.toUpperCase()).
  const reported = [[0x295, 0x295], [0xa7ce, 0xa7cf], [0xa7d2, 0xa7d2], [0xa7d4, 0xa7d4], [0x16ea0, 0x16eb8], [0x16ebb, 0x16ed3]];
  const inSet = (cp: number) => reported.some(([lo, hi]) => cp >= lo && cp <= hi);
  const related = (cp: number) => inSet(cp) || [...String.fromCodePoint(cp).toUpperCase()].some(ch => inSet(ch.codePointAt(0)!));
  for (const [lo, hi] of reported) for (let cp = lo; cp <= hi; cp++) assert.ok(unsupported.has(cp), `U+${cp.toString(16)} is reported unsupported`);
  for (const cp of unsupported) assert.ok(related(cp), `U+${cp.toString(16)} is not expected to be unsupported`);
});

// ---------------------------------------------------------------- object keys

const HEX = '0123456789abcdef';
const ULID = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const randomOf = (r: ReturnType<typeof prng>, alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[r.int(alphabet.length)]).join('');
const DIGEST = '0123456789abcdef'.repeat(4);
const GEN = '01KBN8ZJ7G0000000000000000';

test('objectKey: near misses and valid keys', () => {
  const keys = [`raw/${DIGEST}/${GEN}`, `att/${DIGEST}/${GEN}`, `raw/${DIGEST}/7${GEN.slice(1)}`, `raw/${DIGEST}/${GEN}\n`, `raw/${DIGEST}\n/${GEN}`, `raw/${DIGEST}/${GEN}/x`,
    `raw/${DIGEST}/${GEN}/`, `raw/${DIGEST}`, `raw/${DIGEST}/`, `raw//${GEN}`, `raw///`, '//', '/', '', 'raw', `RAW/${DIGEST}/${GEN}`, `raw /${DIGEST}/${GEN}`, `${DIGEST}/${GEN}`,
    `raw/${DIGEST.toUpperCase()}/${GEN}`, `raw/${DIGEST.slice(1)}/${GEN}`, `raw/${DIGEST}0/${GEN}`, `raw/${DIGEST.slice(0, 63)}g/${GEN}`, `raw/${DIGEST}/8${GEN.slice(1)}`,
    `raw/${DIGEST}/${GEN.slice(1)}`, `raw/${DIGEST}/${GEN}0`, ...'ILOU'.split('').map(ch => `raw/${DIGEST}/0${ch}${GEN.slice(2)}`),
    `raw/${DIGEST}/${GEN.toLowerCase()}`, `raw/${DIGEST}/0a${GEN.slice(2)}`, `raw/${DIGEST}/\ud8000${GEN.slice(2)}`, `att/${DIGEST}/${GEN} `, `att\n/${DIGEST}/${GEN}`];
  for (const key of keys) {
    assert.equal(c.parseObjectKind(key), parseObjectKey(key)?.kind ?? null, JSON.stringify(key));
    count('objectKey cases');
  }
  assert.equal(c.parseObjectKind(keys[0]), 'raw');
  assert.equal(c.parseObjectKind(keys[1]), 'att');
  for (const digest of [DIGEST, `${DIGEST}\n`, DIGEST.toUpperCase(), '', DIGEST.slice(1), `${DIGEST}0`, `${DIGEST.slice(1)}١`, `${DIGEST.slice(0, 63)}\ud800`]) {
    assert.equal(c.isObjectDigest(digest), isObjectDigest(digest), JSON.stringify(digest));
    count('objectKey cases');
  }
});

test('objectKey: fuzz, 100,000 cases', () => {
  const r = prng(0x5eed0002);
  let valid = 0;
  const digest = () => {
    let d = randomOf(r, HEX, 64);
    if (r.chance(0.2)) {
      const at = r.int(d.length);
      d = r.pick([() => d.slice(0, at) + d[at].toUpperCase() + d.slice(at + 1), () => d.slice(1), () => `${d}0`, () => `${d}\n`, () => d.slice(0, at) + r.pick(['g', 'G', '١', '\ud800', '-', '/']) + d.slice(at + 1)])();
    }
    return d;
  };
  const gen = () => {
    let g = r.pick([...'01234567']) + randomOf(r, ULID, 25);
    if (r.chance(0.25)) {
      const at = r.int(g.length);
      g = r.pick([() => g.slice(0, at) + r.pick(['I', 'L', 'O', 'U', 'a', 'i', '8', '9', '_', '\ud800']) + g.slice(at + 1), () => g.slice(1), () => `${g}A`, () => `${g}\n`, () => `${r.pick([...'89ABZ'])}${g.slice(1)}`])();
    }
    return g;
  };
  for (let i = 0; i < 100_000; i++) {
    const kind = r.chance(0.9) ? r.pick(['raw', 'att']) : r.pick(['RAW', 'rawx', '', 'at', 'att ', 'raw\n']);
    let key = [kind, digest(), gen()].join('/');
    if (r.chance(0.08)) key += r.pick(['/', '/x', '//', '\n']);
    if (r.chance(0.04)) key = key.slice(0, r.int(key.length));
    const expected = parseObjectKey(key)?.kind ?? null;
    assert.equal(c.parseObjectKind(key), expected, JSON.stringify(key));
    if (expected) valid++;
    count('objectKey fuzz');
    for (const part of key.split('/').slice(0, 2).slice(1)) {
      assert.equal(c.isObjectDigest(part), isObjectDigest(part), JSON.stringify(part));
      count('objectKey fuzz');
    }
  }
  assert.ok(valid > 30_000 && valid < 95_000, `valid keys: ${valid}`);
});

// ---------------------------------------------------------------- mailboxName

test('mailboxName: fuzz over every JSON escape class, 100,000 cases', () => {
  const r = prng(0x5eed0003);
  const alphabet = ['a', 'Z', '0', '-', '_', '/', ':', '"', '\\', '\b', '\f', '\n', '\r', '\t', '\0', '\x01', '\x0b', '\x1f', ' ', '\x7f', '\x80', '\u009f', ' ', 'é', ' ', ' ',
    '﻿', '￿', '퟿', '', '\ud800', '\udbff', '\udc00', '\udfff', '😀', '𐀀', '􏿿', '\ud83d', '\ude00', ',', '[', ']', '\'', '<', '\u0000'];
  const word = () => Array.from({ length: r.int(r.chance(0.1) ? 40 : 8) }, () => r.pick(alphabet)).join('');
  for (let i = 0; i < 100_000; i++) {
    const [a, b] = [word(), word()];
    assert.equal(c.mailboxName(a, b), mailboxName(a, b), JSON.stringify([a, b]));
    count('mailboxName fuzz');
  }
  for (const [a, b] of [['', ''], ['w', 'm'], ['a"b', 'c,d'], ['\ud800', '\udc00'], ['\udc00\ud800', '😀']]) {
    assert.equal(c.mailboxName(a, b), mailboxName(a, b));
    count('mailboxName fuzz');
  }
});

// ---------------------------------------------------------------- link values

test('linkValues: boundaries', () => {
  const label = (n: number) => 'a'.repeat(n);
  const hosts = ['', 'a', 'a.b', 'a.b.c', 'a.', '.a', 'a..b', 'a.b.', `${label(63)}.a`, `${label(64)}.a`, `a.${label(63)}`, `a.${label(64)}`, `${label(1)}.${label(2)}`, 'a-b.c', '-a.b', 'a-.b', 'a--b.c', 'a.b-c',
    'A.b', 'a.B', 'a.1', 'a.12', 'a.1a', 'a.a1', '1.1', '1.2.3.4', 'a.b:80', 'a_b.c', 'a b.c', 'a.b\n', 'é.a', 'a.١', 'a.b\ud800', 'xn--a.b', '0.a', 'a.0'];
  const long253 = `${[label(63), label(63), label(63), label(61)].join('.')}`; // 63*3 + 61 + 3 dots = 253
  assert.equal(long253.length, 253);
  hosts.push(long253, `${long253}a`, long253.slice(0, -1), `${label(1)}.${label(1)}.`.repeat(60) + 'a.b', `${label(63)}.${label(63)}.${label(63)}.${label(62)}`, `${label(63)}.${label(63)}.${label(63)}.${label(63)}`);
  for (const host of hosts) {
    assert.equal(c.isLinkHost(host), isLinkHost(host), JSON.stringify(host));
    count('linkValues boundaries');
  }
  assert.ok(c.isLinkHost(long253) && !c.isLinkHost(`${long253}a`));

  const bytes = (unit: string, n: number) => unit.repeat(n);
  const names = ['', 'a', 'report.pdf', bytes('a', 255), bytes('a', 256), bytes('é', 127), `${bytes('é', 127)}a`, bytes('é', 128), bytes('€', 85), bytes('€', 86), `${bytes('€', 84)}éa`,
    bytes('\u{1f600}', 63), `${bytes('\u{1f600}', 63)}aaa`, `${bytes('\u{1f600}', 63)}aaaa`, bytes('\u{1f600}', 64), bytes('\ud800', 85), bytes('\ud800', 86), bytes('\udc00', 85), `${bytes('\ud800', 84)}aaa`,
    `${bytes('\ud800', 84)}aaaa`, `${bytes('a', 252)}\ud83d`, `${bytes('a', 253)}\ud83d`, `${bytes('a', 254)}😀`, `a\ud83d`, `\ud83da`, 'a😀b',
    '\0', '\x01', '\x1f', ' ', '\x7f', '\x80', '\x9f', '\xa0', '\xa1', 'a\0', '\0a', 'a\x1fb', 'a\x7fb', 'a\x80b', 'a\x9fb', 'a\xa0b', 'a/b', '/', 'a\\b', '\\', '..', '.', 'a\n', 'a\r', 'a ', 'a﻿', 'a\u0085b',
    '\u{1f600}', 'café.txt', '\ud800', '\udc00\ud800', 'a'.repeat(300)];
  for (const name of names) {
    assert.equal(c.isLinkFileName(name), isLinkFileName(name), JSON.stringify(name));
    count('linkValues boundaries');
  }
  const uuid = '0123abcd-4567-89ab-cdef-0123456789ab';
  const ids = ['', uuid, uuid.toUpperCase(), `${uuid}\n`, `${uuid}0`, uuid.slice(1), uuid.replace(/-/g, ''), uuid.replace('-', '_'), uuid.replace('a', 'g'), uuid.replace('a', 'A'), uuid.replace('b', '٢'),
    `\n${uuid}`, uuid.replace(/-/g, '--').slice(0, 36), '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff', 'fffffffg-ffff-ffff-ffff-ffffffffffff'];
  for (const id of ids) {
    assert.equal(c.isLinkUploadId(id), isLinkUploadId(id), JSON.stringify(id));
    count('linkValues boundaries');
  }
});

test('linkValues: fuzz, 100,000 cases each', () => {
  const r = prng(0x5eed0004);
  const LABEL_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const host = () => {
    const labels = Array.from({ length: 1 + r.int(5) }, () => {
      const len = r.pick([0, 1, 1, 2, 3, 5, 10, 30, 61, 62, 63, 63, 64, 65]);
      let l = randomOf(r, LABEL_CHARS, len);
      if (len > 2 && r.chance(0.2)) l = `${l.slice(0, 1)}${randomOf(r, '-', 1 + r.int(3))}${l.slice(2)}`;
      if (r.chance(0.1) && len) l = r.pick([`-${l}`, `${l}-`, l.toUpperCase(), `${l}_`, `${l}é`, `${l}\n`, `${l}\ud800`, `${l.slice(0, 1)}١${l.slice(2)}`, l.replace(/./, '1')]);
      return l;
    });
    let h = labels.join('.');
    if (r.chance(0.1)) h += r.pick(['.', '.1', '.123', ':80', '.a', '.9a']);
    if (r.chance(0.08)) h = `${h}.${randomOf(r, 'a', Math.max(0, 253 - h.length - 1 + r.int(4) - 1))}`;
    if (r.chance(0.04)) h = `${r.pick(['a', 'b'])}.${randomOf(r, '1', 1 + r.int(4))}`;
    return h;
  };
  const nameUnits = [['a', 1], ['b', 1], ['.', 1], [' ', 1], ['é', 2], ['߿', 2], ['ࠀ', 3], ['€', 3], ['￿', 3], ['\u{1f600}', 4], ['\ud800', 3], ['\udfff', 3], [' ', 3], ['﻿', 3], ['\xa0', 2], ['\x85', 2]] as const;
  const nasty = ['\0', '\x01', '\x1f', '\x7f', '\x80', '\x9f', '/', '\\', '\n', '\t', '\xa0'];
  const fileName = () => {
    if (r.chance(0.3)) return randomOf(r, 'abc.-_ ', r.int(300));
    const [unit, size] = r.pick(nameUnits);
    const prefix = randomOf(r, 'a', r.int(4));
    const n = Math.max(0, Math.floor((255 - prefix.length) / size) + r.int(5) - 2);
    let s = prefix + unit.repeat(n);
    if (r.chance(0.2)) s += r.pick(['a', 'aa', 'é', '\ud83d', '\ude00']);
    if (r.chance(0.2)) { const at = r.int(s.length + 1); s = s.slice(0, at) + r.pick(nasty) + s.slice(at); }
    return s;
  };
  const upload = () => {
    let id = [8, 4, 4, 4, 12].map(n => randomOf(r, HEX, n)).join('-');
    if (r.chance(0.35)) {
      const at = r.int(id.length);
      id = r.pick([() => id.slice(0, at) + r.pick(['g', 'A', 'F', '١', '_', '\n', '-', '\ud800']) + id.slice(at + 1), () => id.slice(1), () => `${id}0`, () => `${id}\n`, () => id.replace(/-/g, ''), () => id.toUpperCase()])();
    }
    return id;
  };
  const tally = { host: 0, name: 0, id: 0 };
  for (let i = 0; i < 100_000; i++) {
    const h = host();
    const expectedHost = isLinkHost(h);
    assert.equal(c.isLinkHost(h), expectedHost, JSON.stringify(h));
    if (expectedHost) tally.host++;
    const n = fileName();
    const expectedName = isLinkFileName(n);
    assert.equal(c.isLinkFileName(n), expectedName, JSON.stringify(n));
    if (expectedName) tally.name++;
    const id = upload();
    const expectedId = isLinkUploadId(id);
    assert.equal(c.isLinkUploadId(id), expectedId, JSON.stringify(id));
    if (expectedId) tally.id++;
    count('linkValues fuzz', 3);
  }
  console.log(`linkValues fuzz accepted ${JSON.stringify(tally)} of 100000 each`);
  for (const [k, v] of Object.entries(tally)) assert.ok(v > 5000 && v < 95_000, `${k} accepted ${v}`);
});

// ---------------------------------------------------------------- bytes

// readExact's size check, as written there.
const tsValid = (size: number, limit: number) => !(!Number.isSafeInteger(size) || size <= 0 || size > limit);

test('bytes: the size check over special doubles', () => {
  const sizes = [NaN, Infinity, -Infinity, -0, 0, 1, -1, 2, 1.5, 0.5, 2 ** 31, 2 ** 32, 2 ** 52, 2 ** 53 - 2, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, 1e300, -1e300, Number.MIN_VALUE, Number.MAX_VALUE, MAX_RAW_BYTES, MAX_PARSED_PART_BYTES, 25 * 1024 * 1024 + 1];
  const limits = [NaN, Infinity, -Infinity, -0, 0, 1, 2, 1.5, 2 ** 53 - 1, 2 ** 53, MAX_RAW_BYTES, MAX_RAW_BYTES - 1, MAX_PARSED_PART_BYTES, ...sizes];
  for (const size of sizes) for (const limit of limits) {
    assert.equal(c.validObjectSize(size, limit), tsValid(size, limit), `${size} ${limit}`);
    count('bytes size check');
  }
  const r = prng(0x5eed0005);
  for (let i = 0; i < 5000; i++) {
    const size = r.pick([r.int(100) - 10, r.next() * 100, 2 ** r.int(60), 2 ** r.int(60) + r.int(3) - 1]);
    const limit = r.pick([size, size - 1, size + 1, r.int(100), Infinity, 2 ** r.int(60)]);
    assert.equal(c.validObjectSize(size, limit), tsValid(size, limit), `${size} ${limit}`);
    count('bytes size check');
  }
});

const MESSAGES: Record<number, string> = { 1: 'Invalid object size', 2: 'Object size exceeded declared size', 3: 'Object did not reach declared size' };

test('bytes: ExactReader against the real readExact over 8,000 seeded chunk sequences', async () => {
  const r = prng(0x5eed0006);
  const outcomes: Record<string, number> = {};
  for (let i = 0; i < 8000; i++) {
    const size = r.pick([0, 1, 2, 3, 5, 8, 16, 17, 40, 64, 100, -1, 1.5, NaN, Infinity, 2 ** 53, r.int(60), r.int(60)]);
    const limit = r.pick([Infinity, 2 ** 30, size, size - 1, size + 1, 10, 64, NaN, 1000]);
    const scenario = r.int(6);
    const lens: number[] = [];
    const total = Number.isFinite(size) && size > 0 && size < 1000 ? Math.floor(size) : r.int(20);
    let left = scenario === 1 ? total + 1 + r.int(4) : scenario === 2 ? Math.max(0, total - 1 - r.int(4)) : total;
    while (left > 0) { const n = Math.min(left, 1 + r.int(8)); lens.push(n); left -= n; if (r.chance(0.2)) lens.push(0); }
    if (scenario === 3) lens.push(0, 0);
    if (scenario === 4) lens.push(1 + r.int(3));
    if (scenario === 5) lens.unshift(0);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { for (const n of lens) controller.enqueue(new Uint8Array(n)); controller.close(); },
    });
    let expected = 'ok';
    try { await readExact(stream, size, limit); } catch (error) { expected = (error as Error).message; }
    let got = 'ok';
    const begin = c.exactBegin(size, limit);
    if (begin !== 0) got = MESSAGES[begin];
    else {
      let failed = 0;
      for (const n of lens) { failed = c.exactPush(n); if (failed) break; }
      if (failed) got = MESSAGES[failed];
      else { const done = c.exactFinish(); if (done) got = MESSAGES[done]; }
    }
    assert.equal(got, expected, JSON.stringify({ size, limit, lens }));
    outcomes[expected] = (outcomes[expected] ?? 0) + 1;
    count('bytes ExactReader sequences');
  }
  console.log(`ExactReader outcomes ${JSON.stringify(outcomes)}`);
  for (const message of ['ok', ...Object.values(MESSAGES)]) assert.ok((outcomes[message] ?? 0) > 300, `${message}: ${outcomes[message]}`);
  // With no accounting open, push and finish say so instead of guessing.
  assert.equal(c.exactPush(1), 4);
  assert.equal(c.exactFinish(), 4);
});

// ---------------------------------------------------------------- constants

test('constants equal the TypeScript exports, and an unknown id is NaN', () => {
  assert.equal(c.constant(0), MAX_RAW_BYTES);
  assert.equal(c.constant(1), MAX_PARSED_PART_BYTES);
  assert.equal(c.constant(2), RESTORING_NOTICE_MS);
  assert.equal(c.constant(3), NOTICE_BACKOFF_MS);
  assert.equal(c.constant(4), NOTICE_BACKOFF_MAX_MS);
  for (const id of [5, 6, 100, 0xffffffff]) assert.ok(Number.isNaN(c.constant(id)), String(id));
  count('constants', 10);
});

// ---------------------------------------------------------------- memory

test('memory: 50,000 calls leave the module bounded and the result slot empty', () => {
  const r = prng(0x5eed0007);
  const run = () => {
    const { results, from, single } = authCase(r);
    c.authVerdict(results, from, single);
    c.parseObjectKind(`raw/${DIGEST}/${GEN}`);
    c.isLinkHost('files.example.test');
    c.isLinkFileName('report.pdf');
    c.isLinkUploadId('0123abcd-4567-89ab-cdef-0123456789ab');
    c.isObjectDigest(DIGEST);
    c.mailboxName('workspace', 'mailbox');
  };
  for (let i = 0; i < 2000; i++) run();
  const before = c.rust.memory.buffer.byteLength;
  for (let i = 0; i < 50_000; i++) run();
  assert.equal(c.rust.rmp_result_len(), 0);
  const growth = c.rust.memory.buffer.byteLength - before;
  assert.ok(growth <= 65536, `memory grew by ${growth} bytes over 50,000 calls`);
  count('memory loop calls', 50_000 * 7);
});
