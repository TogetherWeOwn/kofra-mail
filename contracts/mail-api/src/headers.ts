import type { Limits } from './limits.ts';

// A precondition only. The server still resolves the mailbox from the authenticated user.
export function mailboxContext(userId: string, workspaceId: string, mailboxId: string): string {
  return encodeURIComponent(JSON.stringify([userId, workspaceId, mailboxId]));
}

const encoder = new TextEncoder();
const utf8Bytes = (text: string) => encoder.encode(text).length;

/**
 * Control characters (Unicode category Cc) other than horizontal tab. A
 * subject, display name or address containing one answers 422
 * `invalid_header` when a draft is saved, and again at send; it is never
 * stripped silently. CR and LF are the header-injection case.
 */
export function hasHeaderControl(text: string): boolean {
  return /[\x00-\x08\x0a-\x1f\x7f-\x9f]/.test(text);
}

/**
 * A `Message-ID` we will repeat in a header: `<`, printable ASCII without
 * space, `<` or `>`, then `>`, at most `MESSAGE_ID_MAX` bytes. Ids come from
 * third-party mail, so anything else (CR, NUL, space, non-ASCII, a missing
 * bracket, an id too long for one line) is dropped, never sent.
 */
export function isSafeMessageId(id: string): boolean {
  return id.length <= MESSAGE_ID_MAX && /^<[\x21-\x3b\x3d\x3f-\x7e]+>$/.test(id);
}

/**
 * The longest id we repeat: `In-Reply-To: <id>` must fit one RFC 5322 line
 * of 998 octets, since a single id cannot be folded.
 */
export const MESSAGE_ID_MAX = 998 - 'In-Reply-To: '.length;

/**
 * An attachment name taken from third-party mail or Drive, as the index
 * stores it: control characters, bidirectional controls, `/` and `\`
 * removed, at most 255 UTF-8
 * bytes. Outbound MIME then always encodes it (RFC 2231) unless it is a
 * plain token, so a name can never add a header or a parameter.
 */
export function indexedAttachmentName(name: string): string {
  let clean = '';
  let size = 0;
  // Bidirectional controls go too, so a name cannot display as `invoice<RLO>fdp.exe`.
  for (const character of name.replace(/[\p{Cc}\p{Bidi_Control}/\\]/gu, '')) {
    size += utf8Bytes(character);
    if (size > 255) break;
    clean += character;
  }
  return clean || 'attachment';
}

/**
 * A received attachment name that `indexedAttachmentName` would cut, shortened
 * before its extension instead, so the file still opens. Any other name is
 * returned as it is.
 */
export function shortenedAttachmentName(name: string): string {
  const clean = name.replace(/[\p{Cc}\p{Bidi_Control}/\\]/gu, '');
  const extension = /[^. ]\.[^. ]{1,16}$/u.exec(clean)?.[0].replace(/^[^.]+/u, '');
  if (!extension || utf8Bytes(clean) <= 255) return name;
  let stem = '';
  let size = utf8Bytes(extension);
  for (const character of clean.slice(0, -extension.length)) {
    size += utf8Bytes(character);
    if (size > 255) break;
    stem += character;
  }
  return stem + extension;
}

/** How many of the most recent ids `References` keeps after the first one. */
export const REFERENCES_RECENT = 10;

export interface ThreadingHeaders {
  inReplyTo?: string;
  /** Bracketed ids joined by one space (the unfolded value). */
  references?: string;
}

/**
 * The threading headers of a reply. `chain` is the parent's `References`
 * followed by the parent's own `Message-ID`, oldest first, each a bracketed
 * id such as `<id@host>`.
 * - `In-Reply-To` is the parent's id.
 * - `References` keeps the parent's id, then the first id, then the most
 *   recent ids newest first, at most `REFERENCES_RECENT` after the first,
 *   while the unfolded value fits `headerValueBytes`. The kept ids stay in
 *   chain order.
 * - An id that alone exceeds `headerValueBytes`, or that fails
 *   `isSafeMessageId`, is never sent; an unsafe parent id leaves out
 *   `In-Reply-To`.
 */
export function threadingHeaders(input: readonly string[], limits: Pick<Limits, 'headerValueBytes'>): ThreadingHeaders {
  const max = limits.headerValueBytes;
  const chain = input.filter(isSafeMessageId);
  if (!chain.length) return {};
  const parentSafe = isSafeMessageId(input[input.length - 1]);
  const parent = chain.length - 1;
  const recent: number[] = [];
  for (let i = parent; i >= 1 && recent.length < REFERENCES_RECENT; i--) recent.push(i);
  const order = parent === 0 ? [0] : [parent, 0, ...recent.slice(1)];
  const kept = new Set<number>();
  let total = -1;
  for (const i of order) {
    const size = utf8Bytes(chain[i]);
    if (size > max) continue;
    if (total + 1 + size > max) {
      if (i === 0) continue;
      break;
    }
    kept.add(i);
    total += 1 + size;
  }
  const references = chain.filter((_, i) => kept.has(i)).join(' ');
  return {
    ...(parentSafe && utf8Bytes(chain[parent]) <= max && { inReplyTo: chain[parent] }),
    ...(references && { references }),
  };
}
export function attachmentDisposition(filename: string): string {
  const name = indexedAttachmentName(filename.replace(/[\uD800-\uDFFF]/gu, '\uFFFD'));
  const fallback = name.replace(/[";\\]|[^\x20-\x7e]/gu, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
