import { LIMITS } from '@riaklo/mail-contract';

// A Drive save keeps its Idempotency-Key in this tab's session storage until Mail confirms it.
// A retry after a lost reply and a reload then replays that save instead of making a second file,
// even when another member used the tab in between. Each key is filed under a hash of its member,
// mailbox and attachment, so the tab names none of them and another member's lookup never finds it.
// A key is kept no longer than Mail keeps its record of the save.
const ITEM = 'mail.drive-saves';
type Pending = Record<string, { key: string; at: number }>;
let pending: Pending | undefined;

function read(): Pending {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(ITEM) ?? 'null');
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([, entry]) =>
        entry && typeof entry === 'object' && typeof entry.key === 'string' && typeof entry.at === 'number'));
    }
  } catch { /* Without storage, keys last as long as the page. */ }
  return {};
}
function current() {
  pending ??= read();
  const oldest = Date.now() - LIMITS.idempotencyRetentionSeconds * 1000;
  for (const [name, entry] of Object.entries(pending)) if (entry.at < oldest) delete pending[name];
  return pending;
}
function store() {
  try { sessionStorage.setItem(ITEM, JSON.stringify(pending)); } catch { /* Without storage, keys last as long as the page. */ }
}
async function nameOf(owner: string, attachment: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${owner}\n${attachment}`));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function driveSaveKey(owner: string, attachment: string): Promise<string> {
  const name = await nameOf(owner, attachment);
  const { key } = current()[name] ??= { key: crypto.randomUUID(), at: Date.now() };
  store();
  return key;
}
export async function driveSaved(owner: string, attachment: string) {
  const name = await nameOf(owner, attachment);
  delete current()[name];
  store();
}
