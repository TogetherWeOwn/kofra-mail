import { KID_PATTERN, type ContentUrlKeys } from './keys.ts';
import { checkTokenRust, mintRust, RUST_REFUSED, RUST_UNAVAILABLE, rustTokenStats } from './rust-tokens.ts';

export const CONTENT_URL_SECONDS = 300;
export const IAT_SKEW_SECONDS = 30;
export const MAX_PAYLOAD_BYTES = 4096;
export const MAX_IMAGE_URL_BYTES = 2048;
const MAX_ID_CHARS = 256;
const MAC_BYTES = 32;
const MAC_CHARS = 43;
const MAX_TOKEN_CHARS = 32 + 1 + MAX_PAYLOAD_BYTES + 1 + MAC_CHARS;
const DOMAIN = 'kofra-mail-content/v1';

export const PURPOSES = ['body', 'cid', 'att', 'img'] as const;
export type Purpose = typeof PURPOSES[number];

interface CommonClaims {
  v: 1; ws: string; mb: string; msg: string; sub: string; ep: number; iat: number; exp: number;
}
export interface BodyClaims extends CommonClaims { ri: boolean }
export interface PartClaims extends CommonClaims { part: number }
export interface ImageClaims extends CommonClaims { u: string }
export interface ClaimsByPurpose { body: BodyClaims; cid: PartClaims; att: PartClaims; img: ImageClaims }

export type MintClaims<P extends Purpose> =
  Omit<ClaimsByPurpose[P], 'v' | 'iat' | 'exp'> & { iat?: number; exp?: number };

export class ContentClaimsError extends TypeError {
  constructor() {
    super('content URL claims are not valid');
    this.name = 'ContentClaimsError';
  }
}

const EXTRA_CLAIM = { body: 'ri', cid: 'part', att: 'part', img: 'u' } as const satisfies Record<Purpose, string>;
const COMMON_CLAIMS = ['v', 'ws', 'mb', 'msg', 'sub', 'ep', 'iat', 'exp'];
const ID_PATTERN = /^[^\u0000-\u001f\u007f]+$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function isPurpose(value: unknown): value is Purpose {
  return typeof value === 'string' && (PURPOSES as readonly string[]).includes(value);
}

function encode(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(text: string): Uint8Array | undefined {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return undefined;
  let binary: string;
  try { binary = atob(text.replace(/-/g, '+').replace(/_/g, '/')); } catch { return undefined; }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return encode(bytes) === text ? bytes : undefined;
}

const signed = (purpose: Purpose, payload: string) => encoder.encode(`${DOMAIN}\n${purpose}\n${payload}`);
const isId = (value: unknown) => typeof value === 'string' && value.length <= MAX_ID_CHARS && ID_PATTERN.test(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function validClaims<P extends Purpose>(purpose: P, value: unknown): value is ClaimsByPurpose[P] {
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const claims = value as Record<string, unknown>;
  const extra = EXTRA_CLAIM[purpose];
  const names = Object.keys(claims);
  if (names.length !== COMMON_CLAIMS.length + 1 || !names.every((name) => name === extra || COMMON_CLAIMS.includes(name))) return false;
  if (claims.v !== 1 || !isId(claims.ws) || !isId(claims.mb) || !isId(claims.msg) || !isId(claims.sub)) return false;
  if (!isCount(claims.ep) || !isCount(claims.iat) || !isCount(claims.exp)) return false;
  switch (extra) {
    case 'ri': return typeof claims.ri === 'boolean';
    case 'part': return isCount(claims.part);
    case 'u': return typeof claims.u === 'string' && claims.u.length > 0 && encoder.encode(claims.u).length <= MAX_IMAGE_URL_BYTES;
  }
}

function inTime(claims: CommonClaims, now: number): boolean {
  return claims.iat - IAT_SKEW_SECONDS <= now && now < claims.exp
    && claims.exp > claims.iat && claims.exp - claims.iat <= CONTENT_URL_SECONDS;
}

async function sign(
  keys: ContentUrlKeys, purpose: Purpose, claims: unknown, now: number, latestIat: number,
): Promise<string> {
  if (!isPurpose(purpose) || typeof now !== 'number' || !Number.isFinite(now)) throw new ContentClaimsError();
  if (typeof claims !== 'object' || claims === null) throw new ContentClaimsError();
  const input = claims as Record<string, unknown>;
  const extra = EXTRA_CLAIM[purpose];
  const allowed = ['ws', 'mb', 'msg', 'sub', 'ep', extra, 'iat', 'exp'];
  if (!Object.keys(input).every((name) => allowed.includes(name))) throw new ContentClaimsError();
  const iat = input.iat === undefined ? Math.floor(now) : input.iat;
  const exp = input.exp === undefined ? (typeof iat === 'number' ? iat + CONTENT_URL_SECONDS : undefined) : input.exp;
  const full = {
    v: 1, ws: input.ws, mb: input.mb, msg: input.msg, [extra]: input[extra], sub: input.sub, ep: input.ep, iat, exp,
  };
  const viaRust = mintRust(purpose, full, extra, now, latestIat);
  if (viaRust === RUST_REFUSED) throw new ContentClaimsError();
  if (!viaRust && (!validClaims(purpose, full) || !inTime(full, now) || !(full.iat <= latestIat))) throw new ContentClaimsError();
  const expected = encode(encoder.encode(JSON.stringify(full)));
  if (viaRust && viaRust.payload !== expected) {
    rustTokenStats.fallbacks++;
    if (!validClaims(purpose, full) || !inTime(full, now) || !(full.iat <= latestIat)) throw new ContentClaimsError();
  }
  const payload = expected;
  const key = keys.keys.get(keys.current);
  if (payload.length > MAX_PAYLOAD_BYTES || !key) throw new ContentClaimsError();
  const mac = encode(new Uint8Array(await crypto.subtle.sign('HMAC', key, signed(purpose, payload))));
  return `${keys.current}.${payload}.${mac}`;
}

export function mint<P extends Purpose>(keys: ContentUrlKeys, purpose: P, claims: MintClaims<P>, now: number): Promise<string> {
  return sign(keys, purpose, claims, now, Math.floor(now));
}

export type WebPurpose = 'body' | 'att';

export function mintForWeb<P extends WebPurpose>(
  keys: ContentUrlKeys, purpose: P, claims: Omit<ClaimsByPurpose[P], 'v' | 'iat' | 'exp'>, now: number,
): Promise<string> {
  if ((purpose !== 'body' && purpose !== 'att') || typeof claims !== 'object' || claims === null
    || 'iat' in claims || 'exp' in claims) {
    return Promise.reject(new ContentClaimsError());
  }
  return sign(keys, purpose, claims, now, Math.floor(now));
}

export function signDerived(
  keys: ContentUrlKeys, purpose: 'cid' | 'img', claims: Omit<ClaimsByPurpose['cid'], 'v'> | Omit<ClaimsByPurpose['img'], 'v'>, now: number,
): Promise<string> {
  if (purpose !== 'cid' && purpose !== 'img') return Promise.reject(new ContentClaimsError());
  return sign(keys, purpose, claims, now, Number.POSITIVE_INFINITY);
}

export async function checkToken<P extends Purpose>(
  keys: ContentUrlKeys, purpose: P, token: string, now: number,
): Promise<ClaimsByPurpose[P] | undefined> {
  const viaRust = checkTokenRust(keys, purpose, token, now, { signed, decode });
  if (viaRust) {
    const outcome = await viaRust;
    if (outcome !== RUST_UNAVAILABLE) return outcome as ClaimsByPurpose[P] | undefined;
  }
  if (!isPurpose(purpose) || typeof token !== 'string' || token.length > MAX_TOKEN_CHARS) return undefined;
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  const [kid, payload, mac] = parts;
  const key = KID_PATTERN.test(kid) ? keys.keys.get(kid) : undefined;
  if (!key || payload.length > MAX_PAYLOAD_BYTES || mac.length !== MAC_CHARS) return undefined;
  const payloadBytes = decode(payload);
  const macBytes = decode(mac);
  if (!payloadBytes || macBytes?.length !== MAC_BYTES) return undefined;
  let claims: unknown;
  try { claims = JSON.parse(decoder.decode(payloadBytes)); } catch { return undefined; }
  if (!validClaims(purpose, claims)) return undefined;
  if (!await crypto.subtle.verify('HMAC', key, macBytes, signed(purpose, payload))) return undefined;
  if (!inTime(claims, now)) return undefined;
  return claims;
}
