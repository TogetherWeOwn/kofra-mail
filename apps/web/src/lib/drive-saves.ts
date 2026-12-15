// A Drive save keeps its Idempotency-Key in this tab's session storage until Mail confirms it.
// A retry after a lost reply and a reload then replays that save instead of making a second file.
// The keys belong to one member's mailbox, and another member's mailbox drops them.
const ITEM = 'mail.drive-saves';
type Saves = { owner: string; keys: Record<string, string> };
let saves: Saves | undefined;

function read(): Saves | undefined {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(ITEM) ?? 'null');
    if (value && typeof value === 'object' && 'owner' in value && typeof value.owner === 'string' && 'keys' in value &&
      value.keys && typeof value.keys === 'object' && Object.values(value.keys).every(key => typeof key === 'string')) {
      return { owner: value.owner, keys: { ...value.keys } };
    }
  } catch { /* Without storage, keys last as long as the page. */ }
  return undefined;
}
function keysOf(owner: string) {
  saves ??= read();
  if (saves?.owner !== owner) saves = { owner, keys: {} };
  return saves.keys;
}
function store() {
  try { sessionStorage.setItem(ITEM, JSON.stringify(saves)); } catch { /* Without storage, keys last as long as the page. */ }
}

export function keepDriveSaves(owner: string) { keysOf(owner); store(); }
export function driveSaveKey(owner: string, attachment: string): string {
  const key = keysOf(owner)[attachment] ??= crypto.randomUUID();
  store();
  return key;
}
export function driveSaved(owner: string, attachment: string) { delete keysOf(owner)[attachment]; store(); }
