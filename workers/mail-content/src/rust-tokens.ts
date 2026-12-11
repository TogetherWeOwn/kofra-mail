import type { ContentUrlKeys } from './keys.ts';
import { putUnits, RUST_MAX_UNITS, packFields, unpackFields, withRust, rustContentEnabled, type Exports } from './rust-content.ts';

const PURPOSE_CODES: Readonly<Record<string, number>> = { __proto__: null as never, body: 0, cid: 1, att: 2, img: 3 };

const CHUNK = 8192;

export const RUST_UNAVAILABLE = Symbol('rust tokens unavailable');
export const RUST_REFUSED = Symbol('rust tokens refused');

interface Parsed { kid: string; payload: string }
export interface TokenBytes {
  signed(purpose: string, payload: string): Uint8Array;
  decode(text: string): Uint8Array | undefined;
}
const NOT_VALID = Symbol('not a valid token');
export const rustTokenStats = { fallbacks: 0 };
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function takeTokenResult(rust: Exports): string {
  try {
    const out = new Uint16Array(rust.memory.buffer, (rust.rmc_token_result_ptr as () => number)(), (rust.rmc_token_result_len as () => number)());
    let text = '';
    for (let i = 0; i < out.length; i += CHUNK) text += String.fromCharCode(...out.subarray(i, i + CHUNK));
    return text;
  } finally {
    (rust.rmc_token_release as () => void)();
  }
}

function withInput<T>(rust: Exports, text: string, call: (ptr: number, units: number) => T): T {
  const { ptr, units } = putUnits(rust, text);
  try {
    return call(ptr, units);
  } finally {
    new Uint16Array(rust.memory.buffer, ptr, units).fill(0);
    rust.rmc_free(ptr, units);
  }
}

function parseToken(rust: Exports, code: number, token: string): Parsed | typeof NOT_VALID {
  const ok = withInput(rust, token, (ptr, units) => (rust.rmc_token_parse as (ptr: number, units: number, purpose: number) => number)(ptr, units, code));
  const result = takeTokenResult(rust);
  if (ok !== 1) return NOT_VALID;
  const fields = unpackFields(result);
  if (fields?.length !== 4) return NOT_VALID;
  return { kid: fields[0], payload: fields[1] };
}

export function checkTokenRust(keys: ContentUrlKeys, purpose: unknown, token: unknown, now: unknown, bytes: TokenBytes): Promise<unknown> | undefined {
  if (!rustContentEnabled() || typeof purpose !== 'string' || typeof token !== 'string' || typeof now !== 'number') return undefined;
  const code = PURPOSE_CODES[purpose];
  if (code === undefined || token.length > RUST_MAX_UNITS) return undefined;
  const parsed = withRust((rust) => parseToken(rust, code, token));
  if (parsed === undefined) return undefined;
  return finishCheck(keys, purpose, token, parsed, now, bytes);
}

async function finishCheck(keys: ContentUrlKeys, purpose: string, token: string, parsed: Parsed | typeof NOT_VALID, now: number, bytes: TokenBytes): Promise<unknown> {
  if (parsed === NOT_VALID) return undefined;
  const [kid, segment, mac] = token.split('.');
  const macBytes = mac === undefined ? undefined : bytes.decode(mac);
  const payloadBytes = segment === undefined ? undefined : bytes.decode(segment);
  let text: string | undefined;
  try { text = payloadBytes && decoder.decode(payloadBytes); } catch { text = undefined; }
  if (kid !== parsed.kid || text === undefined || text !== parsed.payload || !macBytes) { rustTokenStats.fallbacks++; return RUST_UNAVAILABLE; }
  const key = keys.keys.get(parsed.kid);
  if (!key) return undefined;
  let claims: unknown;
  try { claims = JSON.parse(parsed.payload); } catch { return undefined; }
  if (typeof claims !== 'object' || claims === null) return undefined;
  const { iat, exp } = claims as { iat?: unknown; exp?: unknown };
  if (typeof iat !== 'number' || typeof exp !== 'number') return undefined;
  if (!await crypto.subtle.verify('HMAC', key, macBytes, bytes.signed(purpose, segment))) return undefined;
  const inTime = withRust((rust) => (rust.rmc_token_in_time as (iat: number, exp: number, now: number) => number)(iat, exp, now));
  if (inTime === undefined) { rustTokenStats.fallbacks++; return RUST_UNAVAILABLE; }
  return inTime === 1 ? claims : undefined;
}

export interface MintedRust { payload: string }

export function mintRust(
  purpose: string, full: Record<string, unknown>, extra: string, now: number, latestIat: number,
): MintedRust | typeof RUST_REFUSED | undefined {
  if (!rustContentEnabled()) return undefined;
  const code = PURPOSE_CODES[purpose];
  if (code === undefined) return undefined;
  const { ws, mb, msg, sub, ep, iat, exp } = full;
  const own = full[extra];
  if (typeof ws !== 'string' || typeof mb !== 'string' || typeof msg !== 'string' || typeof sub !== 'string'
    || typeof ep !== 'number' || typeof iat !== 'number' || typeof exp !== 'number') {
    return withRust(() => RUST_REFUSED);
  }
  let url = '';
  let ri = 0;
  let part = 0;
  if (extra === 'ri' && typeof own === 'boolean') ri = own ? 1 : 0;
  else if (extra === 'part' && typeof own === 'number') part = own;
  else if (extra === 'u' && typeof own === 'string') url = own;
  else return withRust(() => RUST_REFUSED);
  if (ws.length + mb.length + msg.length + sub.length + url.length > RUST_MAX_UNITS) return undefined;
  return withRust((rust) => withInput(rust, packFields([ws, mb, msg, sub, url]), (ptr, units) => {
    const ok = (rust.rmc_token_mint as (...args: number[]) => number)(ptr, units, code, ri, ep, iat, exp, part, now, latestIat);
    const result = takeTokenResult(rust);
    if (ok !== 1) return RUST_REFUSED;
    const fields = unpackFields(result);
    if (fields?.length !== 2) return RUST_REFUSED;
    return { payload: fields[0] };
  }));
}
