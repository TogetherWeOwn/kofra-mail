// The Rust half of tokens.ts (crates/riaklo-mail-content/src/tokens.rs), used only while
// MAIL_RUST_CONTENT is 'on'. The signing key never enters the module: HMAC stays here, through
// crypto.subtle, on the non-extractable keys of keys.ts. Rust owns the token structure and limits,
// strict base64url, JSON claim parsing and rules, the canonical payload, the signing input bytes and
// the time rule. Every function returns undefined when the flag is off or the module cannot be
// used, and the caller then runs the TypeScript it has always run.
//
// This file imports only types from tokens.ts (which imports it), and it logs nothing.
import type { ContentUrlKeys } from './keys.ts';
import { putUnits, RUST_MAX_UNITS, packFields, unpackFields, withRust, rustContentEnabled, type Exports } from './rust-content.ts';

const PURPOSE_CODES: Readonly<Record<string, number>> = { __proto__: null as never, body: 0, cid: 1, att: 2, img: 3 };

const CHUNK = 8192;

/** `checkTokenRust` could not finish with the module; the caller runs the TypeScript. */
export const RUST_UNAVAILABLE = Symbol('rust tokens unavailable');
/** `mintRust` refused the claims: the caller throws ContentClaimsError. */
export const RUST_REFUSED = Symbol('rust tokens refused');

// What the module made of a token. Only its kid and payload text are used, and only as a cross-check: the HMAC
// input and MAC are rebuilt here from the token's own text and this file's purpose, so a fault in the module
// cannot change which bytes are signed or checked (see finishCheck and tokens.ts `sign`).
interface Parsed { kid: string; payload: string }
/** The pieces of tokens.ts that decide what is signed and checked. */
export interface TokenBytes {
  signed(purpose: string, payload: string): Uint8Array;
  decode(text: string): Uint8Array | undefined;
}
const NOT_VALID = Symbol('not a valid token');
/** How many checks the module began and the TypeScript had to finish; zero in any healthy run (tests assert it). */
export const rustTokenStats = { fallbacks: 0 };
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Copies the published token result out of module memory, then zeroes and drops it in the module. */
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

/** Runs `call` with `text` copied into module memory, and zeroes that copy before freeing it. */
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

/**
 * Verification steps 1-3 of `checkToken` with the Rust module, or undefined to run the TypeScript
 * (synchronously, before any other work, when the flag is off or the module is unusable). The
 * promise resolves to the claims (the JSON.parse of the payload, as the TypeScript returns), to
 * undefined for a refusal, or to RUST_UNAVAILABLE if the module failed after the MAC check.
 */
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
  // The module must have parsed this token's own segments: its kid is the token's kid, and its payload text
  // (the module sends the decoded JSON) is what the token's own base64url payload segment decodes to. The MAC is
  // decoded and checked from the token's own segments here.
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

/**
 * The validation, serialisation and encoding half of `sign`, on the claims object it has already
 * assembled (so odd JavaScript values were handled by its own code). Returns undefined to run the
 * TypeScript, RUST_REFUSED for claims that must not be signed, or the payload and signing bytes.
 */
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
