import { LIMITS } from '@riaklo/mail-contract';

// A Drive save keeps its Idempotency-Key until its outcome is settled, so a retry after a lost reply replays
// that save instead of making a second file. The page that sent it holds the key in memory and retries with it.
// The browser's local storage holds it too, for a reload or another Mail tab, under its own item named by a
// hash of the member, mailbox and attachment: the browser names none of them, another member's lookup never
// finds it, and tabs saving different attachments never write the same item. A key leaves when Mail's record
// of the save expires: at that moment while a Mail page runs, and on the next page load or return to a Mail
// tab when no page ran at that moment. Mail with Drive off never saves, so it writes nothing here.
const PREFIX = 'mail.drive-save.';
const RETENTION_MS = LIMITS.idempotencyRetentionSeconds * 1000;
type Entry = { key: string; at: number };
// This page's saves whose outcome it has not seen settled, by item name.
const sent = new Map<string, Entry>();
let expiry: ReturnType<typeof setTimeout> | undefined;

const live = (entry: Entry | undefined) => (entry && entry.at + RETENTION_MS > Date.now() ? entry : undefined);
// A browser that denies storage throws on access, one that is full throws on writes. Keys then stay in this page.
function stored(name: string): Entry | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PREFIX + name) ?? 'null');
    if (value && typeof value === 'object' && 'key' in value && 'at' in value && typeof value.key === 'string' && typeof value.at === 'number') return { key: value.key, at: value.at };
  } catch { /* storage denied */ }
  return undefined;
}
function file(name: string, entry: Entry): boolean {
  try { localStorage.setItem(PREFIX + name, JSON.stringify(entry)); return true; } catch { return false; }
}
// Removes expired keys and wakes again when the next one expires.
function sweep() {
  let next = Infinity;
  for (const [name, entry] of sent) if (live(entry)) next = Math.min(next, entry.at + RETENTION_MS); else sent.delete(name);
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const item = localStorage.key(i);
      if (!item?.startsWith(PREFIX)) continue;
      const entry = live(stored(item.slice(PREFIX.length)));
      if (entry) next = Math.min(next, entry.at + RETENTION_MS); else localStorage.removeItem(item);
    }
  } catch { /* storage denied */ }
  clearTimeout(expiry);
  if (Number.isFinite(next)) expiry = setTimeout(sweep, next - Date.now());
}
async function nameOf(owner: string, attachment: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${owner}\n${attachment}`));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// This page retries its own open save first, even after another tab settled it: the replay returns that save's file.
// Otherwise it replays a save the browser holds open, from a reload or another tab, and only then starts a new one.
export async function driveSaveKey(owner: string, attachment: string): Promise<string> {
  const name = await nameOf(owner, attachment);
  const held = live(stored(name));
  const entry = live(sent.get(name)) ?? held ?? { key: crypto.randomUUID(), at: Date.now() };
  sent.set(name, entry);
  if (!held) file(name, entry);
  sweep();
  return entry.key;
}

// Mail settles a save with 2xx, or with a final 4xx such as 404 when Drive no longer holds the file.
// Without an answer, or with an access check, a save in progress, a rate limit or a server error,
// Drive may hold the file, so the key stays for the retry.
const settled = (status: number) => (status >= 200 && status < 300) || (status >= 400 && status < 500 && ![401, 403, 409, 429].includes(status));
// Only the answer to a key settles it: another tab may have started a new save of the attachment since.
// Returns false when the save stays open but the browser could not keep its key, so only this page can replay it.
export async function driveSaveAnswered(owner: string, attachment: string, key: string, status: number): Promise<boolean> {
  const name = await nameOf(owner, attachment);
  const entry = sent.get(name);
  if (entry?.key !== key) return true;
  if (!settled(status)) return !!live(stored(name)) || file(name, entry);
  sent.delete(name);
  try { if (stored(name)?.key === key) localStorage.removeItem(PREFIX + name); } catch { /* storage denied */ }
  return true;
}

sweep();
globalThis.addEventListener?.('pageshow', sweep);
globalThis.document?.addEventListener('visibilitychange', sweep);
