// Seeded differential fuzzers for the content-token Rust port (slice 4), shared by the Node test
// (tokens.test.ts) and the workerd fixture worker (tokens-fixture-worker.ts), so this file imports
// nothing from Node. The TypeScript is the spec: with MAIL_RUST_CONTENT off the code in src/tokens.ts
// runs, with it on the Rust module runs, and the two must agree on every input. The keys, clock and
// input are the same for both runs of a case. Everything here is synthetic: keys are generated per
// run, ids are made-up words, and nothing is logged.
import { enableRustContent, RUST_MAX_UNITS, rustStats } from '../src/rust-content.ts';
import { rustTokenStats } from '../src/rust-tokens.ts';
import { loadContentUrlKeys, type ContentUrlKeys } from '../src/keys.ts';
import { checkToken, mint, mintForWeb, signDerived, type Purpose } from '../src/tokens.ts';

// ---- deterministic randomness ----------------------------------------------------------------

export class Rng {
  private a: number;
  constructor(seed: number) { this.a = seed >>> 0; }
  /** mulberry32 */
  next(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number { return Math.floor(this.next() * n); }
  range(lo: number, hi: number): number { return lo + this.int(hi - lo + 1); }
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(items: readonly T[]): T { return items[this.int(items.length)]; }
}
/** The generator of case `index` under `seed`, so a failure reproduces from the two numbers alone. */
const caseRng = (seed: number, index: number) => new Rng((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);

/** Escapes everything outside printable ASCII so a failing input can be read and pasted back. */
export function esc(text: unknown): string {
  if (typeof text !== 'string') return `<${typeof text}>`;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out += c >= 0x20 && c < 0x7f && c !== 0x5c ? text[i] : `\\u${c.toString(16).padStart(4, '0')}`;
  }
  return out.length > 1800 ? `${out.slice(0, 1800)}...(${text.length} units)` : out;
}

// ---- the world: keys, clock and encoders -----------------------------------------------------

const DOMAIN = 'kofra-mail-content/v1';
const enc = new TextEncoder();
const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
export const NOW = 1_800_000_000;

function b64url(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(text: string): Uint8Array {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

export interface World {
  keys: ContentUrlKeys;
  kids: string[];
  signers: Map<string, CryptoKey>;
}

export async function makeWorld(seed: number): Promise<World> {
  const rng = new Rng(seed ^ 0x5eed);
  const kids = ['k1', 'k2', 'Aa_-9', 'x'.repeat(32)];
  const raw: Record<string, string> = {};
  const signers = new Map<string, CryptoKey>();
  for (const kid of kids) {
    const bytes = new Uint8Array(32).map(() => rng.int(256));
    raw[kid] = btoa(String.fromCharCode(...bytes));
    signers.set(kid, await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  }
  const keys = await loadContentUrlKeys(JSON.stringify({ current: 'k1', keys: raw }));
  return { keys, kids, signers };
}

async function macOf(world: World, kid: string, purpose: string, payload: string): Promise<string> {
  const signer = world.signers.get(kid) ?? world.signers.get('k1')!;
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', signer, enc.encode(`${DOMAIN}\n${purpose}\n${payload}`))));
}
/** A token whose MAC is right for exactly this payload text, canonical or not. */
async function forgeText(world: World, kid: string, purpose: string, payload: string, macKid = kid): Promise<string> {
  return `${kid}.${payload}.${await macOf(world, macKid, purpose, payload)}`;
}
const forgeBytes = (world: World, kid: string, purpose: string, bytes: Uint8Array) => forgeText(world, kid, purpose, b64url(bytes));

// ---- case results ----------------------------------------------------------------------------

type Outcome = { value: unknown } | { threw: string };
const describeError = (error: unknown) => `${(error as Error)?.name}: ${(error as Error)?.message}`;

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((key, i) => key === kb[i] && same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}
const sameOutcome = (a: Outcome, b: Outcome) => ('threw' in a || 'threw' in b ? 'threw' in a && 'threw' in b && a.threw === b.threw : same(a.value, b.value));
function show(outcome: Outcome): string {
  if ('threw' in outcome) return `threw ${outcome.threw}`;
  if (outcome.value === undefined) return 'undefined';
  try { return esc(JSON.stringify(outcome.value) ?? String(outcome.value)); } catch { return '<unprintable>'; }
}

export class Mismatch extends Error {}

export interface FuzzStats { name: string; cases: number; accepted: number; refused: number; threw: number; rustCalls: number }

// ---- id, number and JSON text generators ------------------------------------------------------

const ID_CHARS = [
  ...'abcdefghijklmnopqrstuvwxyz0123456789', '-', '_', '.', '/', ' ', '"', '\\', '{', '}', '~', '\u0080', '\u009f', '\u00a0', '\u00e9', '\u0131', '\u0130', '\u2028',
  '\u2029', '\ufeff', '\ufffd', '\uffff', '\u6f22', '\u{1f600}', '\ud800', '\udbff', '\udc00', '\udfff', '\ud83d', '\u200b', '\u0085',
];
const BAD_ID_CHARS = ['\u0000', '\u0001', '\u0009', '\u000a', '\u000d', '\u001b', '\u001f', '\u007f'];

function genId(rng: Rng, valid = true): string {
  const lengths = [1, 1, 2, 3, 8, 16, 100, 255, 256, 256, 257, 300, 0];
  const length = rng.chance(0.6) ? rng.range(1, 24) : rng.pick(lengths);
  const wanted = valid ? Math.min(256, Math.max(1, length)) : length;
  let out = '';
  while (out.length < wanted) out += rng.chance(0.55) ? String.fromCharCode(97 + rng.int(26)) : rng.pick(ID_CHARS);
  // Units, not code points: cut to the exact unit length (always when valid, half the time otherwise).
  if ((valid || rng.chance(0.5)) && wanted > 0) out = out.slice(0, wanted);
  if (!valid) {
    const at = rng.int(out.length + 1);
    out = out.slice(0, at) + rng.pick(BAD_ID_CHARS) + out.slice(at);
  }
  return out;
}
/** What the TypeScript allows as an id (the only filter is the length and the control-character class). */
const idOk = (text: string) => text.length >= 1 && text.length <= 256 && !/[\u0000-\u001f\u007f]/.test(text);

const SAFE = Number.MAX_SAFE_INTEGER;
const COUNT_EDGES = [0, 1, 2, 3, 255, 65535, 2 ** 31, 2 ** 32, 2 ** 52, SAFE - 1, SAFE, SAFE + 1, 2 ** 53 + 2, 2 ** 60, 1e21, 1e300, -1, -0, 0.5, 1.5, NaN, Infinity, -Infinity];

/** Spellings of the number `n`, some of them the same number in other notation, some close but different. */
function numberTexts(rng: Rng, n: number): string {
  if (!Number.isFinite(n)) return rng.pick(['1e400', '-1e400', '1E999', 'null', 'NaN', 'Infinity', '-Infinity', '"1"']);
  const plain = Object.is(n, -0) ? '-0' : String(n);
  const trimmed = /^\d+$/.test(plain) ? plain.replace(/0+$/, '') : '';
  const zeros = trimmed ? plain.length - trimmed.length : 0;
  const options = [
    plain, plain, plain, `${plain}.0`, `${plain}e0`, `${plain}E+0`, `${plain}.00e-0`, `${plain}.000000000000000000000000001`,
    `${plain}.5`, `${plain}.4999999999999999`, `${plain}.9999999999999999999`, `-${plain}`, `+${plain}`, `0${plain}`, `${plain}.`, ` ${plain}`, `${plain} `,
    trimmed && zeros > 0 ? `${trimmed}e${zeros}` : plain, trimmed && zeros > 1 ? `${trimmed}.0e${zeros}` : plain, `${plain}0e-1`,
    n > 0 ? `0.${plain}e${plain.length}` : plain, `${n + 1}`, `${n - 1}`, `${plain}e`, `${plain}e+`, `0x${Math.abs(n).toString(16)}`, `1_0`,
    '9007199254740991', '9007199254740992', '9007199254740993', '9007199254740991.5', '9007199254740992.5', '9007199254740990.9999999999',
    '90071992547409910e-1', '1.8e9', '18e8', '1800000000.0', '1.7976931348623157e308', '1.7976931348623159e308', '5e-324', '1e-400', '0e999', '-0.0', '0',
    '4503599627370496.5', '4503599627370497.5', '123456789012345678901234567890', `${'9'.repeat(40)}e-39`, `0.${'0'.repeat(300)}1e301`,
    '\u0661', '1,0', '1.0.0', '--1', '',
  ];
  return rng.pick(options);
}

const JSON_WS = [' ', '\t', '\n', '\r'];
const OTHER_WS = ['\v', '\f', '\u00a0', '\u1680', '\u2000', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff', '\u0085', '\u200b', '\u0000'];
function ws(rng: Rng, clean = false): string {
  if (rng.chance(0.75)) return '';
  let out = '';
  for (let i = rng.range(1, 3); i > 0; i--) out += clean || rng.chance(0.93) ? rng.pick(JSON_WS) : rng.pick(OTHER_WS);
  return out;
}

/** A JSON string literal for `value`, spelled in one of several equivalent (or nearly equivalent) ways. */
function stringText(rng: Rng, value: string, benign = false): string {
  const mode = rng.int(benign ? 8 : 10);
  if (mode < 5) return JSON.stringify(value);
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    const hex4 = c.toString(16).padStart(4, '0');
    if (mode === 5 || (mode === 6 && rng.chance(0.3))) out += `\\u${rng.chance(0.5) ? hex4 : hex4.toUpperCase()}`;
    else if (mode === 7 && value[i] === '/') out += '\\/';
    else if (mode === 8 && c < 0x20 && c !== 0x0a) out += String.fromCharCode(c); // a raw control character: a syntax error
    else if (mode === 9 && (value[i] === '"' || value[i] === '\\')) out += value[i]; // an unescaped quote or backslash
    else out += value[i] === '"' ? '\\"' : value[i] === '\\' ? '\\\\' : c < 0x20 ? `\\u${hex4}` : value[i];
  }
  return `${out}"`;
}

const ODD_STRING_VALUES = [
  '""', 'null', '1', 'true', 'false', '[]', '{}', '["a"]', '{"a":"b"}', '"\\u0000"', '"\\ud800"', '"\\udc00"', '"\\ud800\\udc00"', '"\\udc00\\ud800"', '"a\\ud800b"',
  '"\\u007f"', '"\\u0080"', '"\\n"', '"\\x41"', '"\\u12"', '"\\u12G4"', '"\\/"', '"\\u00e9"', '"\\U0041"', '"\\a"', '"abc', 'abc', '"a"b"', "'a'", '"\u0001"',
  '"\u007f"', '"\u2028"', '"\ufeff"', '"\\uD800"', '"\\uDBFF\\uDFFF"', '"\\uDBFF\\uE000"', '"\\ud83d\\ude00"', '"\\ud83d"', '"\\ude00"', '"\t"', '"\\t"',
];
const ODD_V_VALUES = ['1', '1.0', '1e0', '10e-1', '0.1e1', '2', '0', '-1', '"1"', 'true', 'null', '[1]', '1.0000000000000001', '0.99999999999999999', '01', '1.', '+1', '1e', '1'];

function nestedText(rng: Rng): string {
  const depth = rng.pick([1, 2, 3, 10, 60, 200, 1000, 1400, 1530, 1600, 3000]);
  if (rng.chance(0.4)) return `${'['.repeat(depth)}${']'.repeat(rng.chance(0.85) ? depth : Math.max(0, depth - 1))}`;
  if (rng.chance(0.5)) return `${'{"a":'.repeat(Math.min(depth, 500))}null${'}'.repeat(Math.min(depth, 500))}`;
  const items = ['1', '"s"', 'null', 'true', '[]', '{}', '{"v":1}', '[[[1,2],[3]],{"a":[null]}]'];
  return `[${Array.from({ length: rng.range(0, 12) }, () => rng.pick(items)).join(',')}]`;
}

interface Spec { purpose: Purpose; extraKey: string; entries: Array<[string, unknown]> }
const EXTRA_KEY: Record<Purpose, string> = { body: 'ri', cid: 'part', att: 'part', img: 'u' };
const PURPOSES: Purpose[] = ['body', 'cid', 'att', 'img'];

function genUrl(rng: Rng, valid = true, edge = true): string {
  const pieces = ['https://', 'sender.example', '/a', '.png', '?q=1', '&x=', '#f', '\u00e9', '\u6f22', '\u{1f600}', '%41', ' ', '\ud800', '\udc00', '\u0080', '\u07ff', '\u0800', '\uffff'];
  const mode = rng.int(6);
  let out = 'https://sender.example/';
  if (mode === 0) { while (out.length < 40) out += rng.pick(pieces); } else if (mode === 1) out = 'x'.repeat(rng.range(2040, 2056));
  else if (mode === 2) out = '\u00e9'.repeat(rng.range(1020, 1028)) + (rng.chance(0.5) ? 'a' : '');
  else if (mode === 3) out = '\u6f22'.repeat(rng.range(680, 686)) + 'a'.repeat(rng.int(4));
  else if (mode === 4) out = '\u{1f600}'.repeat(rng.range(510, 514)) + 'a'.repeat(rng.int(4));
  else out = rng.pick(['a', 'https://a.example/', '\ud800', 'x'.repeat(2048), 'x'.repeat(2049), '\u00e9'.repeat(1024), '\u00e9'.repeat(1025)]);
  if (!valid) out = rng.pick(['', out, `${out}\u0000`]);
  else if (!edge) out = fitUrl(out);
  return out;
}
/** Trims `text` to at most 2048 UTF-8 bytes (a lone surrogate counts 3, as the TypeScript's encoder does) and at least one unit. */
function fitUrl(text: string): string {
  let bytes = 0;
  let out = '';
  for (const char of text) {
    const cost = char.length === 2 ? 4 : (char.codePointAt(0) as number) < 0x80 ? 1 : (char.codePointAt(0) as number) < 0x800 ? 2 : 3;
    if (bytes + cost > 2048) break;
    bytes += cost;
    out += char;
  }
  return out || 'a';
}

function genSpec(rng: Rng, clean = false, nowBase = NOW): Spec {
  const purpose = rng.pick(PURPOSES);
  const extraKey = EXTRA_KEY[purpose];
  const iat = nowBase + (clean ? rng.pick([-250, -100, -30, -1, 0, 1, 29, 30]) : rng.pick([-400, -301, -300, -299, -100, -30, -1, 0, 1, 29, 30, 31, 100]));
  const span = clean ? rng.pick([1, 2, 60, 299, 300, 300, 300, 150]) : rng.pick([1, 2, 60, 299, 300, 300, 300, 301, 5, 150]);
  const extra: unknown = extraKey === 'ri' ? rng.chance(0.5) : extraKey === 'part' ? rng.pick([0, 1, 2, 7, 1000, SAFE]) : genUrl(rng, true, !clean);
  const entries: Array<[string, unknown]> = [
    ['v', 1], ['ws', genId(rng, !(!clean && rng.chance(0.03)))], ['mb', genId(rng)], ['msg', genId(rng)], [extraKey, extra], ['sub', genId(rng)],
    ['ep', rng.pick([0, 1, 2, 5, 1000, 2 ** 40, SAFE])], ['iat', iat], ['exp', iat + span],
  ];
  return { purpose, extraKey, entries };
}

/** An equivalent spelling of the safe integer `n`. */
function benignNumber(rng: Rng, n: number): string {
  const plain = String(n);
  const trimmed = plain.replace(/0+$/, '');
  const zeros = plain.length - trimmed.length;
  return rng.pick([plain, plain, plain, plain, `${plain}.0`, `${plain}e0`, `${plain}E+0`, `${plain}.00e-0`, `${plain}.000000000000000000000000001`,
    trimmed && zeros > 0 ? `${trimmed}e${zeros}` : plain, zeros > 1 ? `${trimmed}.0e${zeros}` : plain, `${plain}0e-1`, `0.${plain}e${plain.length}`]);
}

/** One spelling of the value `value` of claim `key`; with `noise` it may be wrong in the way the generator chooses, otherwise only spelled differently. */
function valueText(rng: Rng, key: string, value: unknown, noise = true): string {
  if (!noise) {
    if (typeof value === 'string') return stringText(rng, value, true);
    if (typeof value === 'number') return rng.chance(0.2) && Number.isSafeInteger(value) ? benignNumber(rng, value) : String(value);
    return JSON.stringify(value);
  }
  if (rng.chance(0.07)) return rng.pick(ODD_STRING_VALUES);
  if (rng.chance(0.015)) return nestedText(rng);
  if (key === 'v') return rng.chance(0.15) ? rng.pick(ODD_V_VALUES) : '1';
  if (typeof value === 'string') return rng.chance(0.04) ? stringText(rng, genId(rng, false)) : stringText(rng, value);
  if (typeof value === 'boolean') return rng.chance(0.15) ? rng.pick(['1', '0', '"true"', 'null', 'True', 'TRUE', 'tru', 'truee', '[true]']) : String(value);
  if (typeof value === 'number') return rng.chance(0.2) ? numberTexts(rng, rng.chance(0.5) ? value : rng.pick(COUNT_EDGES)) : String(value);
  return JSON.stringify(value);
}

const EXTRA_KEYS = ['x', 'a', 'lnk', 'part', 'ri', 'u', 'V', 'ws ', 'ws\u0000', 'constructor', 'toString', '__proto__', 'hasOwnProperty', '\u0000', '', 'v\ud800', 'iat2'];

function keyText(rng: Rng, key: string): string {
  if (rng.chance(0.08)) return `"${[...key].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}"`;
  if (rng.chance(0.02)) return rng.pick([`${key}`, `'${key}'`, `"${key}`, `${key}"`]);
  return JSON.stringify(key);
}

/** A JSON text for the spec, with zero or more of the mutations the fuzzer knows. Returns the text and the entries it was built from. */
function genPayloadText(rng: Rng, spec: Spec, clean: boolean): string {
  let entries: Array<[string, string]> = spec.entries.map(([key, value]) => [key, valueText(rng, key, value, !clean)]);
  for (let m = clean ? (rng.chance(0.5) ? 0 : 1) : rng.chance(0.4) ? 0 : rng.range(1, 3); m > 0; m--) {
    const at = rng.int(entries.length);
    switch (rng.int(9)) {
      case 0: entries.splice(at, 1); break;
      case 1: entries.push([rng.pick(EXTRA_KEYS), rng.pick(['1', '"x"', 'null', 'true', '[]', '{}', nestedText(rng)])]); break;
      case 2: entries.splice(rng.int(entries.length + 1), 0, [entries[at][0], rng.chance(0.5) ? entries[at][1] : valueText(rng, entries[at][0], spec.entries[at]?.[1], !clean)]); break;
      case 3: entries = entries.map((entry) => [entry[0], entry[1]] as [string, string]).sort(() => rng.next() - 0.5); break;
      case 4: entries[at] = [rng.pick(['V', 'WS', 'Mb', 'msg ', ' msg', 'msg', 'iat\u0000', 'exp', 'u\ud800']), entries[at][1]]; break;
      case 5: entries[at] = [entries[at][0], rng.pick(ODD_STRING_VALUES)]; break;
      case 6: entries.push(['__proto__', rng.pick(['{}', '1', 'null', '{"v":1}'])]); break;
      case 7: entries[at] = [entries[at][0], numberTexts(rng, rng.pick([...COUNT_EDGES, NOW, NOW + 300]))]; break;
      default: entries.splice(at, 0, [entries[at][0], nestedText(rng)]); break;
    }
    if (entries.length === 0) entries = [['v', '1']];
  }
  const w = () => ws(rng, clean);
  let text = `{${w()}${entries.map(([key, value]) => `${w()}${clean ? JSON.stringify(key) : keyText(rng, key)}${w()}:${w()}${value}${w()}`).join(',')}${w()}}`;
  if (clean) return text;
  if (rng.chance(0.02)) text = text.replace(/,/, rng.pick([',,', ',}', ',]']));
  if (rng.chance(0.015)) text = text.slice(0, text.length - 1) + rng.pick([',}', ',', '', '}}', '}x', '} x', '}\u0000', '}\n', '}\u2028', '}\ufeff', '};']);
  if (rng.chance(0.04)) text = rng.pick(['\ufeff', ' \ufeff', '\u00a0', '\u0000', '\u200b']) + text;
  if (rng.chance(0.01)) text = text.slice(0, rng.int(text.length + 1));
  if (rng.chance(0.01)) text = rng.pick(['', 'null', '[]', '{}', '"x"', '1', 'true', '{"v":1}', '[{}]', nestedText(rng), '{"a":1}{"b":2}', '{} {}', '{"v":1,}']);
  if (rng.chance(0.02)) {
    const at = rng.int(text.length);
    text = text.slice(0, at) + rng.pick(['"', '\\', ',', ':', '{', '}', '[', ']', '\u0000', '\u007f', '\u2028', '\ud800', 'e', '-', '.']) + text.slice(at + (rng.chance(0.5) ? 1 : 0));
  }
  return text;
}

/** The text as UTF-8 bytes, sometimes with a byte-level defect the strict decoder must refuse (or, for a BOM, keep). */
function genPayloadBytes(rng: Rng, text: string): Uint8Array {
  let bytes = enc.encode(text);
  if (!rng.chance(0.06)) return bytes;
  const at = rng.int(bytes.length + 1);
  const defect = rng.pick([
    [0xff], [0xc0, 0x80], [0xc0, 0xaf], [0x80], [0xed, 0xa0, 0x80], [0xed, 0xbf, 0xbf], [0xf4, 0x90, 0x80, 0x80], [0xf8, 0x88, 0x80, 0x80, 0x80], [0xe2, 0x82], [0xf0, 0x9f, 0x98],
    [0xef, 0xbb, 0xbf], [0xef, 0xbf, 0xbd], [0xe0, 0x80, 0x80], [0xf0, 0x80, 0x80, 0x80], [0xc2], [0x00], [0xf4, 0x8f, 0xbf, 0xbf], [0xed, 0x9f, 0xbf], [0xee, 0x80, 0x80],
  ]);
  if (rng.chance(0.3) && at === 0) { bytes = Uint8Array.from([...defect, ...bytes]); return bytes; }
  const replaced = rng.chance(0.3) ? 1 : 0;
  return Uint8Array.from([...bytes.subarray(0, at), ...defect, ...bytes.subarray(Math.min(bytes.length, at + replaced))]);
}

/** Flips low bits in the last character of a base64url segment (the bits that carry nothing) or appends a character. */
function nonCanonical(rng: Rng, segment: string): string {
  const mask = segment.length % 4 === 2 ? 0xf : segment.length % 4 === 3 ? 0x3 : 0;
  if (segment.length === 0 || mask === 0) return segment + rng.pick(ALPHA.split(''));
  const last = segment.at(-1) as string;
  const index = ALPHA.indexOf(last);
  if (index < 0) return segment;
  return segment.slice(0, -1) + ALPHA[index ^ rng.range(1, mask)];
}

// ---- checkToken ----------------------------------------------------------------------------------

interface PoolToken { purpose: Purpose; token: string; iat: number; exp: number }

async function buildPool(world: World, rng: Rng, perPurpose: number): Promise<PoolToken[]> {
  enableRustContent('off');
  const pool: PoolToken[] = [];
  for (const purpose of PURPOSES) {
    for (let i = 0; i < perPurpose; i++) {
      const spec = genSpec(rng);
      const claims = Object.fromEntries(spec.entries.filter(([key]) => key !== 'v').map(([key, value]) => [key, typeof value === 'string' && key !== 'u' && !idOk(value) ? 'fallback' : value]));
      const extraKey = EXTRA_KEY[purpose];
      claims[extraKey] = extraKey === 'ri' ? rng.chance(0.5) : extraKey === 'part' ? rng.range(0, 9) : genUrl(rng);
      const iat = NOW + rng.pick([-250, -100, -30, -1, 0]);
      const exp = iat + rng.pick([60, 299, 300]);
      Object.assign(claims, { iat, exp });
      for (const key of ['ws', 'mb', 'msg', 'sub']) if (typeof claims[key] === 'string' && !idOk(claims[key])) claims[key] = 'w';
      try {
        const token = await mint(world.keys, purpose, claims as never, iat + rng.int(5));
        pool.push({ purpose, token, iat, exp });
      } catch {
        // an id the TypeScript refuses (a long url, for instance); the pool just has one fewer
      }
    }
  }
  if (pool.length < 8) throw new Mismatch(`the token pool is too small (${pool.length})`);
  return pool;
}

function pickNow(rng: Rng, iat: number, exp: number): unknown {
  const near = [iat - 31, iat - 30.5, iat - 30, iat - 29.5, iat - 29, iat - 1, iat, iat + 0.5, (iat + exp) / 2, exp - 1.5, exp - 1, exp - 0.5, exp - 0.000001, exp, exp + 0.5, exp + 1, NOW];
  if (rng.chance(0.02)) return rng.pick([NaN, Infinity, -Infinity, -0, 0, 2 ** 53, 1e300, -1e300, Number.MIN_VALUE, '1800000000', '0', undefined, null, 10n ** 10n, true, [], {}]);
  return rng.chance(0.9) ? rng.pick(near) : NOW + rng.range(-1000, 1000) + rng.pick([0, 0.25, 0.5, 0.75]);
}

function mutateToken(rng: Rng, token: string, pool: PoolToken[]): string {
  let out = token;
  for (let m = rng.range(1, 3); m > 0; m--) {
    const parts = out.split('.');
    const seg = rng.int(parts.length);
    const text = parts[seg] ?? '';
    const at = rng.int(text.length + 1);
    const noise = rng.pick([...ALPHA.split(''), '.', '+', '/', '=', ' ', '\n', '\t', '\r', '\u0000', '\u00e9', '\ud800', '\u2028', '\ufeff', '\u00a0', '\u200b', '\uff21', '\u0131', '\u212a', '%', '%2e', '\\', '"']);
    switch (rng.int(16)) {
      case 0: parts[seg] = text.slice(0, at) + noise + text.slice(at + 1); break;
      case 1: parts[seg] = text.slice(0, at) + noise + text.slice(at); break;
      case 2: parts[seg] = text.slice(0, at) + text.slice(at + 1); break;
      case 3: out = parts.join('.').slice(0, rng.int(out.length + 1)); continue;
      case 4: if (parts.length === 3) [parts[0], parts[1]] = [parts[1], parts[0]]; break;
      case 5: if (parts.length === 3) [parts[1], parts[2]] = [parts[2], parts[1]]; break;
      case 6: parts[seg] = rng.pick(pool).token.split('.')[seg] ?? ''; break;
      case 7: if (parts.length === 3) parts[2] = nonCanonical(rng, parts[2]); break;
      case 8: if (parts.length === 3) parts[1] = nonCanonical(rng, parts[1]); break;
      case 9: parts.splice(rng.int(parts.length + 1), 0, rng.pick(['', 'a', parts[1] ?? ''])); break;
      case 10: parts.splice(rng.int(parts.length), 1); break;
      case 11: parts[0] = rng.pick([parts[0].toUpperCase(), parts[0].toLowerCase(), `${parts[0]}${parts[0]}`, '', 'k3', 'x'.repeat(33), `${parts[0]}!`, 'K1', 'k\u0131', 'k\u212a']); break;
      case 12: parts[seg] = rng.pick([' ', '\n', '\u00a0', '\u2028', '\ufeff', '\u0000']) + text; break;
      case 13: parts[seg] = text + rng.pick(['=', '==', ' ', '\n', '\r\n', '.', '\u0000', '\u2029']); break;
      case 14: parts[seg] = text.replace(/-/g, '+').replace(/_/g, '/'); break;
      default: {
        // byte-level change inside the payload, re-encoded canonically (the MAC then fails, after the format checks)
        if (parts.length === 3 && parts[1].length > 0) {
          try {
            const bytes = unb64url(parts[1]);
            const j = rng.int(bytes.length);
            bytes[j] = rng.pick([0xff, 0xc0, 0x80, bytes[j] ^ 1, 0x00, 0xef]);
            parts[1] = b64url(bytes);
          } catch { /* keep the segment */ }
        }
      }
    }
    out = parts.join('.');
  }
  return out;
}

function randomSegment(rng: Rng, length: number): string {
  let out = '';
  while (out.length < length) out += ALPHA[rng.int(64)];
  return out;
}

async function genCheckCase(rng: Rng, world: World, pool: PoolToken[]): Promise<{ purpose: unknown; token: unknown; now: unknown; kind: string }> {
  const roll = rng.next();
  if (roll < 0.28) {
    const base = rng.pick(pool);
    const purpose = rng.chance(0.93) ? base.purpose : rng.pick([...PURPOSES, 'lnk', 'BODY', 'body ', '', '__proto__', 'toString', 'constructor', 'hasOwnProperty', 'body', 5, undefined, null]);
    const token = rng.chance(0.15) ? base.token : mutateToken(rng, base.token, pool);
    return { purpose, token, now: pickNow(rng, base.iat, base.exp), kind: 'mutated' };
  }
  if (roll < 0.86) {
    const clean = rng.chance(0.55);
    const spec = genSpec(rng, clean);
    const text = genPayloadText(rng, spec, clean);
    const bytes = clean ? enc.encode(text) : genPayloadBytes(rng, text);
    const kid = clean || rng.chance(0.9) ? rng.pick(world.kids) : rng.pick(['k1', 'K1', 'k3', '', 'x'.repeat(33)]);
    const signPurpose = clean || rng.chance(0.95) ? spec.purpose : rng.pick(PURPOSES);
    let payload = b64url(bytes);
    if (!clean && rng.chance(0.03)) payload = nonCanonical(rng, payload);
    else if (rng.chance(0.01)) payload = rng.pick([payload.replace(/-/g, '+'), `${payload}=`, ` ${payload}`, `${payload}\n`, payload.slice(0, -1)]);
    const token = await forgeText(world, kid, signPurpose, payload, world.signers.has(kid) ? kid : 'k1');
    const iatEntry = spec.entries.find(([key]) => key === 'iat')?.[1] as number;
    const expEntry = spec.entries.find(([key]) => key === 'exp')?.[1] as number;
    const now = clean && rng.chance(0.8) ? iatEntry - 30 + rng.int(expEntry - iatEntry + 30) + rng.pick([0, 0, 0.5]) : pickNow(rng, iatEntry, expEntry);
    return { purpose: spec.purpose, token: !clean && rng.chance(0.02) ? mutateToken(rng, token, pool) : token, now, kind: clean ? 'clean' : 'forged' };
  }
  if (roll < 0.92) {
    const kid = rng.pick([...world.kids, 'zz']);
    const shape = rng.int(5);
    const payload = randomSegment(rng, rng.pick([0, 1, 2, 3, 4, 5, 8, 40, 100, 4095, 4096, 4097]));
    const mac = randomSegment(rng, rng.pick([0, 42, 43, 43, 43, 44, 64]));
    const token = shape === 0 ? `${kid}.${payload}.${mac}` : shape === 1 ? `${kid}.${payload}` : shape === 2 ? `${kid}.${payload}.${mac}.x`
      : shape === 3 ? Array.from({ length: rng.range(0, 8) }, () => rng.pick(['.', 'a', '=', '..', '\n', '\u0000', ' '])).join('')
        : `${kid}..${mac}`;
    return { purpose: rng.pick(PURPOSES), token, now: NOW, kind: 'garbage' };
  }
  // Size boundaries: the payload is padded with JSON whitespace to land on a chosen decoded length.
  const spec = genSpec(rng);
  const text = JSON.stringify(Object.fromEntries(spec.entries));
  const target = rng.pick([3068, 3069, 3070, 3071, 3072, 3072, 3073, 3074, 3075, 3076, 3078]);
  const padded = text.length >= target ? text : rng.chance(0.5) ? text + ' '.repeat(target - text.length) : `{${' '.repeat(target - text.length)}${text.slice(1)}`;
  const kid = rng.chance(0.5) ? 'x'.repeat(32) : rng.pick(world.kids);
  let token = await forgeBytes(world, kid, spec.purpose, enc.encode(padded));
  if (rng.chance(0.02)) token = `${token}${'a'.repeat(rng.pick([1, 2000, RUST_MAX_UNITS + 5]))}`;
  const iat = spec.entries.find(([key]) => key === 'iat')?.[1] as number;
  return { purpose: spec.purpose, token, now: iat + 1, kind: 'size' };
}

async function runCheck(world: World, flag: 'on' | 'off', purpose: unknown, token: unknown, now: unknown): Promise<{ outcome: Outcome; calls: number }> {
  enableRustContent(flag);
  const before = rustStats.calls;
  let outcome: Outcome;
  try { outcome = { value: await checkToken(world.keys, purpose as Purpose, token as string, now as number) }; } catch (error) { outcome = { threw: describeError(error) }; }
  return { outcome, calls: rustStats.calls - before };
}

export async function fuzzCheck(seed: number, count: number, world?: World): Promise<FuzzStats> {
  const w = world ?? await makeWorld(seed);
  const pool = await buildPool(w, new Rng(seed ^ 0xabcdef), 40);
  const stats: FuzzStats = { name: 'checkToken', cases: 0, accepted: 0, refused: 0, threw: 0, rustCalls: 0 };
  const kinds: Record<string, number> = {};
  const acceptedKinds: Record<string, number> = {};
  for (let index = 0; index < count; index++) {
    const rng = caseRng(seed, index);
    const input = await genCheckCase(rng, w, pool);
    const off = await runCheck(w, 'off', input.purpose, input.token, input.now);
    const on = await runCheck(w, 'on', input.purpose, input.token, input.now);
    stats.cases++;
    kinds[input.kind] = (kinds[input.kind] ?? 0) + 1;
    if ('threw' in off.outcome) stats.threw++;
    else if (off.outcome.value === undefined) stats.refused++;
    else { stats.accepted++; acceptedKinds[input.kind] = (acceptedKinds[input.kind] ?? 0) + 1; }
    stats.rustCalls += on.calls;
    const eligible = typeof input.purpose === 'string' && (PURPOSES as string[]).includes(input.purpose) && typeof input.token === 'string' && typeof input.now === 'number'
      && (input.token as string).length <= RUST_MAX_UNITS;
    if (off.calls !== 0 || (eligible ? on.calls < 1 : on.calls !== 0) || !sameOutcome(off.outcome, on.outcome)) {
      throw new Mismatch(`checkToken seed=${seed} case=${index} kind=${input.kind} purpose=${esc(input.purpose)} now=${String(input.now)} token=${esc(input.token)}\n  off: ${show(off.outcome)} (rust calls ${off.calls})\n  on:  ${show(on.outcome)} (rust calls ${on.calls})`);
    }
  }
  if (rustStats.failure !== undefined) throw new Mismatch(`checkToken seed=${seed}: the Rust module failed (${rustStats.failure})`);
  if (rustTokenStats.fallbacks !== 0) throw new Mismatch(`checkToken seed=${seed}: the TypeScript had to finish ${rustTokenStats.fallbacks} checks or mints the module began`);
  if (stats.accepted < count * 0.15) throw new Mismatch(`checkToken seed=${seed}: only ${stats.accepted} of ${count} cases were accepted, the generator is too hostile to test acceptance (${JSON.stringify(acceptedKinds)})`);
  return stats;
}

// ---- mint, mintForWeb and signDerived ------------------------------------------------------------

type Desc =
  | { t: 'str'; v: string } | { t: 'num'; v: number } | { t: 'bool'; v: boolean } | { t: 'null' } | { t: 'undef' } | { t: 'bigint' } | { t: 'sym' }
  | { t: 'boxedStr'; v: string } | { t: 'boxedNum'; v: number } | { t: 'boxedBool'; v: boolean } | { t: 'obj' } | { t: 'arr' } | { t: 'fn' } | { t: 'toStr'; v: string };
type Style = 'data' | 'getter' | 'throwing' | 'nonenum' | 'inherited';
interface Field { key: string; desc: Desc; style: Style }
interface ClaimSpec { fields: Field[]; wrap: 'plain' | 'proxy' | 'nullproto' | 'frozen' | 'array' | 'string' | 'number' | 'null' | 'undefined' | 'function' | 'date'; symbolKey: boolean }

function realize(desc: Desc): unknown {
  switch (desc.t) {
    case 'str': case 'num': case 'bool': return desc.v;
    case 'null': return null;
    case 'undef': return undefined;
    case 'bigint': return 5n;
    case 'sym': return Symbol('s');
    case 'boxedStr': return new String(desc.v);
    case 'boxedNum': return new Number(desc.v);
    case 'boxedBool': return new Boolean(desc.v);
    case 'obj': return { a: 1 };
    case 'arr': return [1];
    case 'fn': return () => 1;
    case 'toStr': return { toString: () => desc.v, valueOf: () => desc.v };
  }
}

function instantiate(spec: ClaimSpec, log: string[]): unknown {
  if (spec.wrap === 'array') return [1, 2];
  if (spec.wrap === 'string') return 'claims';
  if (spec.wrap === 'number') return 5;
  if (spec.wrap === 'null') return null;
  if (spec.wrap === 'undefined') return undefined;
  if (spec.wrap === 'function') return () => 1;
  if (spec.wrap === 'date') return new Date(0);
  const target: Record<string, unknown> = spec.wrap === 'nullproto' ? Object.create(null) as Record<string, unknown> : {};
  const proto: Record<string, unknown> = {};
  for (const { key, desc, style } of spec.fields) {
    const value = realize(desc);
    if (style === 'data') Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    else if (style === 'nonenum') Object.defineProperty(target, key, { value, enumerable: false, writable: true, configurable: true });
    else if (style === 'inherited') Object.defineProperty(proto, key, { value, enumerable: true, writable: true, configurable: true });
    else if (style === 'getter') Object.defineProperty(target, key, { get() { log.push(`get:${key}`); return value; }, enumerable: true, configurable: true });
    else Object.defineProperty(target, key, { get() { log.push(`get:${key}`); throw new RangeError('getter failed'); }, enumerable: true, configurable: true });
  }
  if (spec.symbolKey) Object.defineProperty(target, Symbol.for('extra'), { value: 1, enumerable: true });
  if (Object.keys(proto).length > 0 && spec.wrap !== 'nullproto') Object.setPrototypeOf(target, proto);
  if (spec.wrap === 'frozen') Object.freeze(target);
  if (spec.wrap !== 'proxy') return target;
  return new Proxy(target, {
    get(t, key, receiver) { log.push(`proxyget:${String(key)}`); return Reflect.get(t, key, receiver); },
    has(t, key) { log.push(`proxyhas:${String(key)}`); return Reflect.has(t, key); },
    ownKeys(t) { log.push('proxyownkeys'); return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, key) { log.push(`proxygopd:${String(key)}`); return Reflect.getOwnPropertyDescriptor(t, key); },
    getPrototypeOf(t) { log.push('proxygetproto'); return Reflect.getPrototypeOf(t); },
  });
}

const ODD_DESCS: Desc[] = [
  { t: 'null' }, { t: 'undef' }, { t: 'bigint' }, { t: 'sym' }, { t: 'boxedStr', v: 'boxed' }, { t: 'boxedNum', v: 5 }, { t: 'boxedBool', v: true }, { t: 'obj' }, { t: 'arr' }, { t: 'fn' },
  { t: 'toStr', v: 'coerced' }, { t: 'num', v: NaN }, { t: 'num', v: Infinity }, { t: 'str', v: '' }, { t: 'bool', v: false }, { t: 'num', v: 1 }, { t: 'str', v: '5' },
];

function idDesc(rng: Rng): Desc {
  if (rng.chance(0.06)) return rng.pick(ODD_DESCS);
  return { t: 'str', v: genId(rng, !rng.chance(0.06)) };
}
function countDesc(rng: Rng): Desc {
  if (rng.chance(0.05)) return rng.pick(ODD_DESCS);
  return { t: 'num', v: rng.chance(0.5) ? rng.pick([0, 1, 2, 7, 1000, 2 ** 40, SAFE]) : rng.pick(COUNT_EDGES) };
}

const MINT_NOW = [NOW, NOW + 0.5, NOW + 0.999999, NOW - 0.25, 0, 0.5, 29.9, 30, 31, 299.5, 300, 301, 1e9, 2 ** 31, 2 ** 32, SAFE - 400, SAFE - 300, SAFE - 1, SAFE, 2 ** 53, 2 ** 53 + 2, 1e21, 1e300, -1, -0.5, -0, -30, -300, 1e-9];
type MintFn = 'mint' | 'mintForWeb' | 'signDerived';

interface MintCase { fn: MintFn; purpose: unknown; spec: ClaimSpec; now: unknown }

function genMintCase(rng: Rng): MintCase {
  const fn = rng.pick<MintFn>(['mint', 'mint', 'mintForWeb', 'signDerived']);
  let purpose: unknown = fn === 'mintForWeb' ? rng.pick(['body', 'att']) : fn === 'signDerived' ? rng.pick(['cid', 'img']) : rng.pick(PURPOSES);
  if (rng.chance(0.04)) purpose = rng.pick(['lnk', 'BODY', 'body ', '', '__proto__', 'toString', 'constructor', 'img\u0000', 5, undefined, null, {}, 'att', 'cid', 'img', 'body']);
  const effective = typeof purpose === 'string' && (PURPOSES as string[]).includes(purpose) ? purpose as Purpose : 'body';
  const extraKey = rng.chance(0.96) ? EXTRA_KEY[effective] : rng.pick(['ri', 'part', 'u', 'x']);
  const now = rng.chance(0.55) ? NOW + rng.pick([0, 0, 0.5, 0.999, 1, 2, 31, 30, -1]) : rng.pick(MINT_NOW);
  const nowValue: unknown = rng.chance(0.02) ? rng.pick([NaN, Infinity, -Infinity, '1800000000', undefined, null, 5n, true, {}, new Number(NOW)]) : now;
  const flooredNow = typeof nowValue === 'number' ? Math.floor(nowValue) : NOW;
  const fields: Field[] = [];
  const add = (key: string, desc: Desc) => {
    const style: Style = rng.chance(0.03) ? rng.pick<Style>(['getter', 'throwing', 'nonenum', 'inherited']) : rng.chance(0.03) ? 'getter' : 'data';
    fields.push({ key, desc, style });
  };
  for (const key of ['ws', 'mb', 'msg', 'sub']) if (!rng.chance(0.015)) add(key, idDesc(rng));
  if (!rng.chance(0.02)) add('ep', countDesc(rng));
  if (!rng.chance(0.02)) {
    if (extraKey === 'ri') add('ri', rng.chance(0.9) ? { t: 'bool', v: rng.chance(0.5) } : rng.pick(ODD_DESCS));
    else if (extraKey === 'part') add('part', rng.chance(0.85) ? { t: 'num', v: rng.pick([0, 1, 2, 9, 1000, SAFE, SAFE + 1, -1, 1.5, 2 ** 53]) } : rng.pick(ODD_DESCS));
    else if (extraKey === 'u') add('u', rng.chance(0.93) ? { t: 'str', v: genUrl(rng, !rng.chance(0.1)) } : rng.pick(ODD_DESCS));
    else add(extraKey, { t: 'num', v: 1 });
  }
  // iat and exp: usually omitted (the default applies); otherwise near the clock, on the skew and 300 s edges.
  if (rng.chance(0.4)) {
    const iat = flooredNow + rng.pick([0, 0, -1, -30, -300, -301, 1, 29, 30, 31, -1000, 0.5, 1e9]);
    add('iat', rng.chance(0.07) ? rng.pick(ODD_DESCS) : { t: 'num', v: iat });
    if (rng.chance(0.7)) add('exp', rng.chance(0.07) ? rng.pick(ODD_DESCS) : { t: 'num', v: iat + rng.pick([0, 1, 299, 300, 301, 5, 60, -1, 0.5, 1e9]) });
  } else if (rng.chance(0.2)) {
    add('exp', rng.chance(0.1) ? rng.pick(ODD_DESCS) : { t: 'num', v: flooredNow + rng.pick([-1, 0, 1, 299, 300, 301, 600]) });
  }
  if (rng.chance(0.06)) add(rng.pick(['x', 'v', 'lnk', 'constructor', '__proto__', 'toString', '\u0000', 'u', 'ri', 'part', 'iat', 'exp']), { t: 'num', v: 1 });
  if (fn === 'mintForWeb' && rng.chance(0.15)) add(rng.pick(['iat', 'exp']), { t: 'num', v: flooredNow });
  const wrapRoll = rng.next();
  const wrap: ClaimSpec['wrap'] = wrapRoll < 0.9 ? 'plain' : wrapRoll < 0.95 ? 'proxy' : wrapRoll < 0.96 ? 'nullproto' : wrapRoll < 0.97 ? 'frozen'
    : rng.pick(['array', 'string', 'number', 'null', 'undefined', 'function', 'date']);
  // A few cases must be solid, so the minted tokens (not just refusals) are exercised heavily.
  if (rng.chance(0.25)) {
    const solid: Field[] = [];
    for (const key of ['ws', 'mb', 'msg', 'sub']) solid.push({ key, desc: { t: 'str', v: genId(rng) }, style: 'data' });
    solid.push({ key: 'ep', desc: { t: 'num', v: rng.range(0, 9) }, style: 'data' });
    solid.push({ key: extraKey, desc: extraKey === 'ri' ? { t: 'bool', v: rng.chance(0.5) } : extraKey === 'part' ? { t: 'num', v: rng.range(0, 99) } : { t: 'str', v: genUrl(rng) }, style: 'data' });
    return { fn, purpose, spec: { fields: solid, wrap: 'plain', symbolKey: false }, now: nowValue };
  }
  return { fn, purpose, spec: { fields, wrap, symbolKey: rng.chance(0.01) }, now: nowValue };
}

async function runMint(world: World, flag: 'on' | 'off', c: MintCase): Promise<{ outcome: Outcome; log: string[]; calls: number }> {
  enableRustContent(flag);
  const before = rustStats.calls;
  const log: string[] = [];
  let outcome: Outcome;
  try {
    const claims = instantiate(c.spec, log);
    const run = c.fn === 'mint' ? mint(world.keys, c.purpose as never, claims as never, c.now as number)
      : c.fn === 'mintForWeb' ? mintForWeb(world.keys, c.purpose as never, claims as never, c.now as number)
        : signDerived(world.keys, c.purpose as never, claims as never, c.now as number);
    outcome = { value: await run };
  } catch (error) { outcome = { threw: describeError(error) }; }
  return { outcome, log, calls: rustStats.calls - before };
}

function describeMint(c: MintCase): string {
  const fields = c.spec.fields.map(({ key, desc, style }) => `${esc(key)}:${style}:${desc.t}${'v' in desc ? `=${esc(typeof desc.v === 'string' ? desc.v : String(desc.v))}` : ''}`).join(' ');
  return `${c.fn} purpose=${typeof c.purpose === 'string' ? esc(c.purpose) : typeof c.purpose} now=${typeof c.now === 'bigint' ? `${c.now}n` : typeof c.now === 'object' ? '<object>' : String(c.now)} wrap=${c.spec.wrap} fields=[${fields}]`;
}

export async function fuzzMint(seed: number, count: number, world?: World): Promise<FuzzStats> {
  const w = world ?? await makeWorld(seed);
  const stats: FuzzStats = { name: 'mint', cases: 0, accepted: 0, refused: 0, threw: 0, rustCalls: 0 };
  const minted: Record<string, number> = {};
  for (let index = 0; index < count; index++) {
    const rng = caseRng(seed ^ 0x6d696e74, index);
    const c = genMintCase(rng);
    const off = await runMint(w, 'off', c);
    const on = await runMint(w, 'on', c);
    stats.cases++;
    stats.rustCalls += on.calls;
    if ('threw' in off.outcome) stats.threw++;
    else { stats.accepted++; minted[c.fn] = (minted[c.fn] ?? 0) + 1; }
    const logsSame = off.log.length === on.log.length && off.log.every((entry, i) => entry === on.log[i]);
    if (off.calls !== 0 || !sameOutcome(off.outcome, on.outcome) || !logsSame) {
      throw new Mismatch(`mint seed=${seed} case=${index} ${describeMint(c)}\n  off: ${show(off.outcome)} log=${off.log.join(',')}\n  on:  ${show(on.outcome)} log=${on.log.join(',')} (rust calls ${on.calls})`);
    }
    // A token that minted must also verify the same way under both flags.
    if (!('threw' in off.outcome) && typeof off.outcome.value === 'string' && index % 7 === 0) {
      const purpose = c.purpose as Purpose;
      const checkNow = typeof c.now === 'number' ? c.now : NOW;
      const a = await runCheck(w, 'off', purpose, off.outcome.value, checkNow);
      const b = await runCheck(w, 'on', purpose, off.outcome.value, checkNow);
      if (!sameOutcome(a.outcome, b.outcome) || b.calls < 1) {
        throw new Mismatch(`mint+check seed=${seed} case=${index} ${describeMint(c)} token=${esc(off.outcome.value)}\n  off: ${show(a.outcome)}\n  on:  ${show(b.outcome)}`);
      }
    }
  }
  if (rustStats.failure !== undefined) throw new Mismatch(`mint seed=${seed}: the Rust module failed (${rustStats.failure})`);
  if (rustTokenStats.fallbacks !== 0) throw new Mismatch(`mint seed=${seed}: the TypeScript had to finish ${rustTokenStats.fallbacks} checks or mints the module began`);
  stats.refused = stats.threw;
  if (stats.accepted < count * 0.05) throw new Mismatch(`mint seed=${seed}: only ${stats.accepted} of ${count} cases minted a token (${JSON.stringify(minted)})`);
  return stats;
}

// ---- hand-written edge cases, with the answer the specification gives -----------------------------

const EDGE_BASE = (ws = '"w"', extra = '"ri":true', iat = String(NOW), exp = String(NOW + 300), ep = '1') =>
  `{"v":1,"ws":${ws},"mb":"m","msg":"g",${extra},"sub":"s","ep":${ep},"iat":${iat},"exp":${exp}}`;

/**
 * Tokens with a correct MAC over payloads chosen to sit on a rule's edge, each with the answer
 * section 2 of docs/content-origin.md and the TypeScript give. Both flag settings must give that answer.
 */
export async function fuzzEdges(seed: number, world?: World): Promise<FuzzStats> {
  const w = world ?? await makeWorld(seed);
  const stats: FuzzStats = { name: 'edges', cases: 0, accepted: 0, refused: 0, threw: 0, rustCalls: 0 };
  const emoji = '\u{1f600}';
  const bytesOfText = (text: string) => enc.encode(text);
  const withBytes = (head: number[], text: string) => Uint8Array.from([...head, ...enc.encode(text)]);
  const padded = (target: number) => { const base = EDGE_BASE(); return enc.encode(base + ' '.repeat(target - base.length)); };
  const idUnits = (units: number) => emoji.repeat(units / 2);
  const TAIL = `","mb":"m","msg":"g","ri":true,"sub":"s","ep":1,"iat":${NOW},"exp":${NOW + 300}}`;
  const cases: Array<[string, Uint8Array, boolean]> = [
    ['plain', bytesOfText(EDGE_BASE()), true],
    ['a byte order mark is a syntax error', withBytes([0xef, 0xbb, 0xbf], EDGE_BASE()), false],
    ['a lone high surrogate in an id', bytesOfText(EDGE_BASE('"\\ud800"')), true],
    ['a lone low surrogate then a high one', bytesOfText(EDGE_BASE('"\\udc00\\ud800"')), true],
    ['an escaped pair', bytesOfText(EDGE_BASE('"\\ud83d\\ude00"')), true],
    ['a raw line separator in an id', bytesOfText(EDGE_BASE(`"a${String.fromCharCode(0x2028)}b"`)), true],
    ['a 256-unit id', bytesOfText(EDGE_BASE(JSON.stringify(idUnits(256)))), true],
    ['a 258-unit id', bytesOfText(EDGE_BASE(JSON.stringify(idUnits(258)))), false],
    ['a 257-unit id', bytesOfText(EDGE_BASE(JSON.stringify(`${idUnits(256)}a`))), false],
    ['an escaped NUL in an id', bytesOfText(EDGE_BASE('"a\\u0000b"')), false],
    ['an escaped DEL in an id', bytesOfText(EDGE_BASE('"a\\u007fb"')), false],
    ['a C1 control in an id', bytesOfText(EDGE_BASE('"a\\u0080b"')), true],
    ['an empty id', bytesOfText(EDGE_BASE('""')), false],
    ['a raw tab inside a string', bytesOfText(EDGE_BASE('"a\tb"')), false],
    ['a duplicate key, the last one wins (valid last)', bytesOfText(EDGE_BASE().replace('"ws":"w"', '"ws":1,"ws":"w"')), true],
    ['a duplicate key, the last one wins (invalid last)', bytesOfText(EDGE_BASE().replace('"ws":"w"', '"ws":"w","ws":1')), false],
    ['a nested value replaced by a later duplicate', bytesOfText(EDGE_BASE().replace('"ws":"w"', `"ws":${'['.repeat(1400)}${']'.repeat(1400)},"ws":"w"`)), true],
    ['an extra claim', bytesOfText(EDGE_BASE().replace('"v":1', '"v":1,"x":1')), false],
    ['an extra __proto__ claim', bytesOfText(EDGE_BASE().replace('"v":1', '"v":1,"__proto__":{}')), false],
    ['a claim name spelled with an escape', bytesOfText(EDGE_BASE().replace('"ws"', '"w\\u0073"')), true],
    ['v as 1.0', bytesOfText(EDGE_BASE().replace('"v":1', '"v":1.0')), true],
    ['v as a string', bytesOfText(EDGE_BASE().replace('"v":1', '"v":"1"')), false],
    ['iat spelled 1.8e9', bytesOfText(EDGE_BASE('"w"', '"ri":true', '1.8e9', '1800000300')), true],
    ['iat with a fraction that rounds away', bytesOfText(EDGE_BASE('"w"', '"ri":true', `${NOW}.000000000000000000001`)), true],
    ['iat with a real fraction', bytesOfText(EDGE_BASE('"w"', '"ri":true', `${NOW}.5`)), false],
    ['ep at the largest safe integer', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 300), '9007199254740991')), true],
    ['ep one past it', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 300), '9007199254740992')), false],
    ['ep that rounds up to 2^53', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 300), '9007199254740991.5')), false],
    ['ep as negative zero', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 300), '-0')), true],
    ['ep as 1e400', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 300), '1e400')), false],
    ['ep negative', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 300), '-1')), false],
    ['a leading zero', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 300), '01')), false],
    ['a plus sign', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 300), '+1')), false],
    ['a trailing point', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 300), '1.')), false],
    ['a span of 300 s', bytesOfText(EDGE_BASE()), true],
    ['a span of 301 s', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW), String(NOW + 301))), false],
    ['exp equal to iat', bytesOfText(EDGE_BASE('"w"', '"ri":true', String(NOW + 1), String(NOW + 1))), false],
    ['ri as a number', bytesOfText(EDGE_BASE('"w"', '"ri":1')), false],
    ['trailing JSON whitespace', bytesOfText(`${EDGE_BASE()}\n\r\t `), true],
    ['trailing no-break space', bytesOfText(`${EDGE_BASE()}\u00a0`), false],
    ['trailing NUL', bytesOfText(`${EDGE_BASE()}\u0000`), false],
    ['trailing garbage', bytesOfText(`${EDGE_BASE()}x`), false],
    ['a vertical tab between tokens', bytesOfText(`{\v${EDGE_BASE().slice(1)}`), false],
    ['leading JSON whitespace', bytesOfText(`\n ${EDGE_BASE()}`), true],
    ['a top-level array', bytesOfText('[]'), false],
    ['a top-level null', bytesOfText('null'), false],
    ['an invalid UTF-8 byte', Uint8Array.from([...enc.encode('{"v":1,"ws":"'), 0xff, ...enc.encode(TAIL)]), false],
    ['a CESU-8 surrogate', Uint8Array.from([...enc.encode('{"v":1,"ws":"'), 0xed, 0xa0, 0x80, ...enc.encode(TAIL)]), false],
    ['a 4-byte sequence above U+10FFFF', Uint8Array.from([...enc.encode('{"v":1,"ws":"'), 0xf4, 0x90, 0x80, 0x80, ...enc.encode(TAIL)]), false],
    ['an overlong slash', Uint8Array.from([...enc.encode('{"v":1,"ws":"'), 0xc0, 0xaf, ...enc.encode(TAIL)]), false],
    ['a valid 4-byte sequence', Uint8Array.from([...enc.encode('{"v":1,"ws":"'), 0xf0, 0x9f, 0x98, 0x80, ...enc.encode(TAIL)]), true],
    ['a 3072-byte payload (4096 characters)', padded(3072), true],
    ['a 3073-byte payload (4098 characters)', padded(3073), false],
    ['a 3071-byte payload', padded(3071), true],
  ];
  for (const [name, bytes, expected] of cases) {
    for (const kid of ['k1', 'x'.repeat(32)]) {
      const token = await forgeBytes(w, kid, 'body', bytes);
      const off = await runCheck(w, 'off', 'body', token, NOW + 1);
      const on = await runCheck(w, 'on', 'body', token, NOW + 1);
      stats.cases++;
      stats.rustCalls += on.calls;
      const accepted = !('threw' in off.outcome) && off.outcome.value !== undefined;
      if (accepted) stats.accepted++; else stats.refused++;
      if (!sameOutcome(off.outcome, on.outcome) || off.calls !== 0 || on.calls < 1) {
        throw new Mismatch(`edge "${name}" (kid ${kid}) differs\n  off: ${show(off.outcome)}\n  on:  ${show(on.outcome)}\n  token=${esc(token)}`);
      }
      if (accepted !== expected) throw new Mismatch(`edge "${name}" (kid ${kid}): the TypeScript ${accepted ? 'accepts' : 'refuses'} it but the specification says ${expected ? 'accept' : 'refuse'}\n  token=${esc(token)}`);
    }
  }
  // The wrong purpose, the wrong key, a bad MAC and a MAC with a set unused bit.
  const good = await forgeBytes(w, 'k1', 'body', bytesOfText(EDGE_BASE()));
  const [kid, payload, mac] = good.split('.');
  const other = await forgeBytes(w, 'k2', 'body', bytesOfText(EDGE_BASE()));
  const variants: Array<[string, string, string]> = [
    ['the right token', good, 'body'], ['another path', good, 'att'], ['a token under another key', `${kid}.${payload}.${other.split('.')[2]}`, 'body'],
    ['a non-canonical MAC', `${kid}.${payload}.${nonCanonical(new Rng(1), mac)}`, 'body'], ['a padded MAC', `${kid}.${payload}.${mac}=`, 'body'],
    ['a short MAC', `${kid}.${payload}.${mac.slice(0, 42)}`, 'body'], ['an upper-case kid', `${kid.toUpperCase()}.${payload}.${mac}`, 'body'],
    ['a dot too many', `${good}.`, 'body'], ['a dot too few', `${kid}.${payload}${mac}`, 'body'],
  ];
  for (const [name, token, purpose] of variants) {
    const off = await runCheck(w, 'off', purpose, token, NOW + 1);
    const on = await runCheck(w, 'on', purpose, token, NOW + 1);
    stats.cases++;
    stats.rustCalls += on.calls;
    if (!sameOutcome(off.outcome, on.outcome)) throw new Mismatch(`edge "${name}" differs\n  off: ${show(off.outcome)}\n  on:  ${show(on.outcome)}`);
    if (('threw' in off.outcome || off.outcome.value === undefined) !== (name !== 'the right token')) throw new Mismatch(`edge "${name}": unexpected answer ${show(off.outcome)}`);
  }
  if (rustStats.failure !== undefined) throw new Mismatch(`edges: the Rust module failed (${rustStats.failure})`);
  if (rustTokenStats.fallbacks !== 0) throw new Mismatch(`edges: the TypeScript had to finish ${rustTokenStats.fallbacks} checks or mints the module began`);
  return stats;
}
