import { LIMITS } from '@riaklo/mail-contract';

// A Drive save keeps its Idempotency-Key until its outcome is settled, so a retry after a lost reply replays
// that save instead of making a second file. The page that sent it holds the key in memory and retries with it.
// The browser's local storage holds it too, for a reload or another Mail tab, in an item of its own named by a
// hash of the member, mailbox and attachment and by the key: the browser names none of them, another member's
// lookup never finds it, and no two saves ever write or remove the same item, so one tab's cleanup or settled
// save never drops another save's key. A key leaves when its own answer settles it or when Mail's record of the
// save expires: at that moment while a Mail page runs, and on the next page load or return to a Mail tab when
// no page ran at that moment. Mail with Drive off never saves, so it writes nothing here.
const PREFIX = 'mail.drive-save.';
const RETENTION_MS = LIMITS.idempotencyRetentionSeconds * 1000;
type Entry = { key: string; at: number };
// This page's saves whose outcome it has not seen settled, by attachment name.
const sent = new Map<string, Entry>();
let expiry: ReturnType<typeof setTimeout> | undefined;

const live = (entry: Entry | undefined) => (entry && entry.at + RETENTION_MS > Date.now() ? entry : undefined);
const itemOf = (name: string, key: string) => `${PREFIX}${name}.${key}`;
function parse(item: string, value: string | null): Entry | undefined {
  try {
    const entry: unknown = JSON.parse(value ?? 'null');
    if (entry && typeof entry === 'object' && 'key' in entry && 'at' in entry && typeof entry.key === 'string' && typeof entry.at === 'number' && item.endsWith(`.${entry.key}`)) return { key: entry.key, at: entry.at };
  } catch { /* not a save key */ }
  return undefined;
}
// A browser that denies storage throws on access, one that is full throws on writes. Keys then stay in this page.
function stored(): [string, Entry | undefined][] {
  const found: [string, Entry | undefined][] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const item = localStorage.key(i);
      if (item?.startsWith(PREFIX)) found.push([item, parse(item, localStorage.getItem(item))]);
    }
  } catch { /* storage denied */ }
  return found;
}
function file(name: string, entry: Entry): boolean {
  try { localStorage.setItem(itemOf(name, entry.key), JSON.stringify(entry)); return true; } catch { return false; }
}
function remove(item: string) {
  try { localStorage.removeItem(item); } catch { /* storage denied */ }
}
// Removes expired keys and wakes again when the next one expires.
function sweep() {
  let next = Infinity;
  for (const [name, entry] of sent) if (live(entry)) next = Math.min(next, entry.at + RETENTION_MS); else sent.delete(name);
  for (const [item, entry] of stored()) if (live(entry)) next = Math.min(next, entry!.at + RETENTION_MS); else remove(item);
  clearTimeout(expiry);
  if (Number.isFinite(next)) expiry = setTimeout(sweep, next - Date.now());
}
async function nameOf(owner: string, attachment: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${owner}\n${attachment}`));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// This page retries its own open save first, even after another tab settled it: the replay returns that save's file.
// Otherwise it replays the oldest open save of this attachment that the browser holds, and only then starts a new one.
export async function driveSaveKey(owner: string, attachment: string): Promise<string> {
  const name = await nameOf(owner, attachment);
  const open = stored().filter(([item, entry]) => item.startsWith(`${PREFIX}${name}.`) && live(entry)).map(([, entry]) => entry!);
  const entry = live(sent.get(name)) ?? open.sort((a, b) => a.at - b.at)[0] ?? { key: crypto.randomUUID(), at: Date.now() };
  sent.set(name, entry);
  file(name, entry);
  sweep();
  return entry.key;
}

// Mail settles a save with 2xx, or with a final 4xx such as 404 when Drive no longer holds the file.
// Without an answer, or with an access check, a save in progress, a rate limit or a server error,
// Drive may hold the file, so the key stays for the retry.
const settled = (status: number) => (status >= 200 && status < 300) || (status >= 400 && status < 500 && ![401, 403, 409, 429].includes(status));
// An answer settles only its own key. Returns false when the save stays open but the browser could not keep
// its key, so only this page can replay it.
export async function driveSaveAnswered(owner: string, attachment: string, key: string, status: number): Promise<boolean> {
  const name = await nameOf(owner, attachment);
  const entry = sent.get(name)?.key === key ? sent.get(name) : undefined;
  if (!settled(status)) return entry ? file(name, entry) : true;
  if (entry) sent.delete(name);
  remove(itemOf(name, key));
  return true;
}

sweep();
globalThis.addEventListener?.('pageshow', sweep);
globalThis.document?.addEventListener('visibilitychange', sweep);
