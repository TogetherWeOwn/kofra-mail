import type { ContentUrlKeys } from './keys.ts';
import {
  checkToken, ContentClaimsError, isPurpose, signDerived,
  type BodyClaims, type ImageClaims, type PartClaims,
} from './tokens.ts';

export const EPOCH_CACHE_SECONDS = 60;

export interface MessageAttachment {
  part: number;
  objectKey: string | null;
}

export interface MessageRecord {
  rawKey: string;
  attachments: readonly MessageAttachment[];
  verdict: string;
  reportViewRefusal?(reason: string): Promise<boolean>;
}

export function attachmentFor(message: MessageRecord, part: number): MessageAttachment | undefined {
  const matches = message.attachments.filter((attachment) => attachment.part === part);
  return matches.length === 1 ? matches[0] : undefined;
}

export interface ContentPorts {
  credentialEpoch(sub: string): Promise<number | null>;
  mailboxOwner(ws: string, mb: string): Promise<string | null>;
  message(ws: string, mb: string, msg: string, sub: string): Promise<MessageRecord | null>;
}

export type Verified =
  | { readonly ok: true; readonly purpose: 'body'; readonly claims: BodyClaims; readonly message: MessageRecord }
  | { readonly ok: true; readonly purpose: 'cid' | 'att'; readonly claims: PartClaims; readonly message: MessageRecord }
  | { readonly ok: true; readonly purpose: 'img'; readonly claims: ImageClaims };
export type VerifiedBody = Extract<Verified, { purpose: 'body' }>;

export const REFUSED: { readonly ok: false } = Object.freeze({ ok: false as const });
export type Refused = typeof REFUSED;

const verifiedBodies = new WeakSet<object>();

export class EpochCache {
  readonly #entries = new Map<string, { ep: number; at: number }>();
  readonly #ttl: number;
  readonly #max: number;

  constructor(ttlSeconds = EPOCH_CACHE_SECONDS, maxEntries = 10_000) {
    if (!(ttlSeconds > 0 && ttlSeconds <= EPOCH_CACHE_SECONDS) || !(Number.isSafeInteger(maxEntries) && maxEntries > 0)) {
      throw new RangeError('epoch cache bounds are not valid');
    }
    this.#ttl = ttlSeconds;
    this.#max = maxEntries;
  }

  get size(): number { return this.#entries.size; }

  async epoch(sub: string, now: number, load: (sub: string) => Promise<number | null>): Promise<number | null> {
    const hit = this.#entries.get(sub);
    if (hit && hit.at <= now && now - hit.at < this.#ttl) return hit.ep;
    return this.refresh(sub, now, load);
  }

  async refresh(sub: string, now: number, load: (sub: string) => Promise<number | null>): Promise<number | null> {
    const before = this.#entries.get(sub);
    let ep: number | null;
    try {
      ep = await load(sub);
    } catch (error) {
      // The caller may hold proof that the cached epoch is stale, so drop it, but keep a newer one stored meanwhile.
      const current = this.#entries.get(sub);
      if (before && current && current.ep <= before.ep) this.#entries.delete(sub);
      throw error;
    }
    if (typeof ep !== 'number' || !Number.isSafeInteger(ep)) {
      this.#entries.delete(sub);
      return ep === null ? null : Number.NaN;
    }
    const known = this.#entries.get(sub);
    if (known && known.ep > ep && now - known.at < this.#ttl) return known.ep;
    this.#entries.delete(sub);
    this.#entries.set(sub, { ep, at: now });
    while (this.#entries.size > this.#max) this.#entries.delete(this.#entries.keys().next().value!);
    return ep;
  }
}

export function createVerifier({ keys, ports, epochs }: { keys: ContentUrlKeys; ports: ContentPorts; epochs: EpochCache }): {
  verify(purpose: string, token: string, now: number): Promise<Verified | Refused>;
} {
  const loadEpoch = (sub: string) => ports.credentialEpoch(sub);
  return {
    async verify(purpose, token, now) {
      try {
        if (!isPurpose(purpose)) return REFUSED;
        const claims = await checkToken(keys, purpose, token, now);
        if (!claims) return REFUSED;
        if (purpose === 'img') return Object.freeze({ ok: true, purpose, claims: Object.freeze(claims as ImageClaims) });
        let ep = await epochs.epoch(claims.sub, now, loadEpoch);
        // Epochs only rise, so a cached value below the token's is stale: ask again rather than refuse.
        if (typeof ep === 'number' && ep < claims.ep) ep = await epochs.refresh(claims.sub, now, loadEpoch);
        if (ep !== claims.ep) return REFUSED;
        if (await ports.mailboxOwner(claims.ws, claims.mb) !== claims.sub) return REFUSED;
        const message = await ports.message(claims.ws, claims.mb, claims.msg, claims.sub);
        if (typeof message !== 'object' || message === null) return REFUSED;
        const result = Object.freeze({ ok: true, purpose, claims: Object.freeze(claims), message }) as Verified;
        if (purpose === 'body') verifiedBodies.add(result);
        return result;
      } catch {
        return REFUSED;
      }
    },
  };
}

export type DerivedRef = { purpose: 'cid'; part: number } | { purpose: 'img'; u: string };

export async function mintFromBody(keys: ContentUrlKeys, body: VerifiedBody, ref: DerivedRef, now: number): Promise<string> {
  if (!verifiedBodies.has(body) || body.purpose !== 'body') throw new ContentClaimsError();
  const { ws, mb, msg, sub, ep, iat: bodyIat, exp, ri } = body.claims;
  const iat = Math.min(Math.max(Math.floor(now), bodyIat), exp - 1);
  if (ref?.purpose === 'cid') return signDerived(keys, 'cid', { ws, mb, msg, sub, ep, part: ref.part, iat, exp }, now);
  if (ref?.purpose === 'img' && ri === true) return signDerived(keys, 'img', { ws, mb, msg, sub, ep, u: ref.u, iat, exp }, now);
  throw new ContentClaimsError();
}
