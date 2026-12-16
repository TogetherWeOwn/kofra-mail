// A Drive save's Idempotency-Key names the attachment and the save's number, one more than the save before it, so every
// page, tab and browser derives the same key for the same save and a retry after a lost reply replays it. Nothing is
// kept in the browser, so refused or cleared storage changes nothing. A page that sees a save answered moves the
// attachment on to the next key: its next click is a new save, and a late failure from another tab cannot bring the
// old save back. A page that saw no answer starts from save 1, and so does a page past the last number, so every key
// the page sends is one Mail accepts. Mail answers each key with its existing file, marked as a replay, while it keeps
// that save's record (`idempotencyRetentionSeconds`). It answers a page's key whose record has gone with the
// attachment's latest page save, when that save has a higher number, its record lasts and the page's key after it is
// higher still and unused, and the page follows that save's key.
export async function driveSaveKey(messageId: string, part: number, after?: string): Promise<string> {
  const number = after && await driveSaveNumber(messageId, part, after) || 0;
  return `${await stem(messageId, part)}-${number < LAST ? number + 1 : 1}`;
}

// The largest number that keeps a page's key within Mail's 64 characters.
const LAST = 999_999_999_999_999;

// The save number in a page's key for this attachment. Any other key, such as one a client chose, has none.
export async function driveSaveNumber(messageId: string, part: number, key: string): Promise<number | undefined> {
  const match = /^([0-9a-f]{48})-([1-9][0-9]{0,14})$/.exec(key);
  return match?.[1] === await stem(messageId, part) ? Number(match[2]) : undefined;
}

async function stem(messageId: string, part: number): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['drive-save', messageId, part])));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 48);
}

// Mail settles a save with a final 4xx, such as 404 when Drive no longer holds the file. Without an answer, or with an
// access check, a save in progress, a rate limit or a server error, Drive may hold the file, so the key stays.
export const driveSaveSettled = (status: number) => status >= 400 && status < 500 && ![401, 403, 409, 429].includes(status);
