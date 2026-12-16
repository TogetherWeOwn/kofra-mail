// A Drive save's Idempotency-Key comes from the attachment and from the key of the save before it, so every page,
// tab and browser derives the same key for the same save and a retry after a lost reply replays it. Nothing is
// kept in the browser, so refused or cleared storage changes nothing. A page that sees a save answered moves the
// attachment on to the next key: its next click is a new save, and a late failure from another tab cannot bring
// the old save back. A page that saw no answer starts from the first key. Mail answers each key with its existing
// file, marked as a replay, while it keeps that save's record (`idempotencyRetentionSeconds`), and answers an
// expired key that leads to the attachment's latest save with that save, whose key the page follows.
export async function driveSaveKey(messageId: string, part: number, after?: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['drive-save', messageId, part, after ?? null])));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Mail settles a save with a final 4xx, such as 404 when Drive no longer holds the file. Without an answer, or with an
// access check, a save in progress, a rate limit or a server error, Drive may hold the file, so the key stays.
export const driveSaveSettled = (status: number) => status >= 400 && status < 500 && ![401, 403, 409, 429].includes(status);
