import { LIMITS } from '@riaklo/mail-contract';

// A Drive save keeps its Idempotency-Key in the browser's local storage until its outcome is settled.
// A retry after a lost reply, from a reload or from another Mail tab, then replays that save instead of
// making a second file, even when another member used the browser in between. Each key is filed under a
// hash of its member, mailbox and attachment, so the browser names none of them and another member's
// lookup never finds it. A key leaves when Mail's record of the save expires: at that moment while a Mail
// page runs, and on the next page load or return to a Mail tab when no page ran at that moment.
const ITEM = 'mail.drive-saves';
const RETENTION_MS = LIMITS.idempotencyRetentionSeconds * 1000;
type Pending = Record<string, { key: string; at: number }>;
let memory: Pending = {};
let expiry: ReturnType<typeof setTimeout> | undefined;

function read(): Pending {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(ITEM) ?? 'null');
    if (!value || typeof value !== 'object') return {};
    return Object.fromEntries(Object.entries(value).filter(([, entry]) =>
      entry && typeof entry === 'object' && typeof entry.key === 'string' && typeof entry.at === 'number'));
  } catch { return memory; }
}
// Writes the keys that have not expired and wakes again when the next one does.
function write(pending: Pending) {
  const now = Date.now();
  const live = Object.fromEntries(Object.entries(pending).filter(([, entry]) => entry.at + RETENTION_MS > now));
  try { localStorage.setItem(ITEM, JSON.stringify(live)); } catch { memory = live; }
  clearTimeout(expiry);
  const next = Math.min(...Object.values(live).map(entry => entry.at + RETENTION_MS));
  if (Number.isFinite(next)) expiry = setTimeout(() => write(read()), next - now);
}
async function nameOf(owner: string, attachment: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${owner}\n${attachment}`));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function driveSaveKey(owner: string, attachment: string): Promise<string> {
  const name = await nameOf(owner, attachment);
  const pending = read();
  const entry = pending[name] && pending[name].at + RETENTION_MS > Date.now() ? pending[name] : { key: crypto.randomUUID(), at: Date.now() };
  write({ ...pending, [name]: entry });
  return entry.key;
}

// Mail settles a save with 2xx, or with a final 4xx such as 404 when Drive no longer holds the file.
// Without an answer, or with an access check, a save in progress, a rate limit or a server error,
// Drive may hold the file, so the key stays for the retry.
const uncertain = (status: number) => status === 401 || status === 403 || status === 409 || status === 429 || status >= 500;
// Only the answer to a key settles it: another tab may have started a new save of the attachment since.
export async function driveSaveAnswered(owner: string, attachment: string, key: string, status: number) {
  if (uncertain(status)) return;
  const name = await nameOf(owner, attachment);
  const pending = read();
  if (pending[name]?.key !== key) return;
  delete pending[name];
  write(pending);
}

// A browser that denies storage throws on access. Its keys then live in page memory only.
let stored = false;
try { stored = typeof localStorage !== 'undefined'; } catch { /* storage denied */ }
if (stored) {
  write(read());
  globalThis.addEventListener?.('pageshow', () => write(read()));
  globalThis.document?.addEventListener('visibilitychange', () => write(read()));
}
