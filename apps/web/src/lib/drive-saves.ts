// A Drive save's Idempotency-Key names the attachment and the save's number, one more than the save before it, so every
// page, tab and browser derives the same key for the same save and a retry after a lost reply replays it. Nothing is
// kept in the browser, so refused or cleared storage changes nothing. A page that sees a save answered moves the
// attachment on to the next key: its next click is a new save, and a late failure from another tab cannot bring the
// old save back. A page that saw no answer sends save 0, which Mail answers with the attachment's latest page save
// while that save's record lasts, so a reload recovers a save whose reply was lost, and the page follows that save's
// key. After the last number the page goes on from 1, so every key it sends is one Mail accepts. Mail answers every
// other key with its own save while it keeps that save's record (`idempotencyRetentionSeconds`).
export async function driveSaveKey(messageId: string, part: number, after?: string): Promise<string> {
  const number = after === undefined ? -1 : await driveSaveNumber(messageId, part, after) ?? 0;
  return `${await stem(messageId, part)}-${number < LAST ? number + 1 : 1}`;
}

// The largest number that keeps a page's key within Mail's 64 characters.
const LAST = 999_999_999_999_999;

// The save number in a page's key for this attachment. Any other key, such as one a client chose, has none.
export async function driveSaveNumber(messageId: string, part: number, key: string): Promise<number | undefined> {
  const match = /^([0-9a-f]{48})-(0|[1-9][0-9]{0,14})$/.exec(key);
  return match?.[1] === await stem(messageId, part) ? Number(match[2]) : undefined;
}

async function stem(messageId: string, part: number): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['drive-save', messageId, part])));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 48);
}

// Mail settles a save with a final 4xx, such as 404 when Drive no longer holds the file. Without an answer, or with an
// access check, a save in progress, a rate limit or a server error, Drive may hold the file, so the key stays.
export const driveSaveSettled = (status: number) => status >= 400 && status < 500 && ![401, 403, 409, 429].includes(status);
