import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIMITS } from '@riaklo/mail-contract';

// The browser's local storage, shared by every page load in every Mail tab. `refuse` makes it full or denied.
const tab = new Map<string, string>();
let refuse: '' | 'writes' | 'access' = '';
const storage = {
  getItem: (name: string) => tab.get(name) ?? null,
  setItem: (name: string, value: string) => { if (refuse === 'writes') throw new DOMException('full', 'QuotaExceededError'); tab.set(name, value); },
  removeItem: (name: string) => { tab.delete(name); },
  key: (index: number) => [...tab.keys()][index] ?? null,
  get length() { return tab.size; },
};
Object.defineProperty(globalThis, 'localStorage', {
  get() { if (refuse === 'access') throw new DOMException('denied', 'SecurityError'); return storage; },
});
let loads = 0;
const pageLoad = (): Promise<typeof import('./drive-saves.ts')> => import(`./drive-saves.ts?load=${++loads}`);
const stored = () => [...tab.values()].join('\n');
const retention = LIMITS.idempotencyRetentionSeconds * 1000;

test('a member who returns to the tab after another member retries a lost save with its key, and the tab names neither', async () => {
  const member = 'member\nw1\nmailbox-a', other = 'other\nw1\nmailbox-b';
  const first = await pageLoad();
  assert.equal(tab.size, 0, 'a page load writes nothing');
  const lost = await first.driveSaveKey(member, 'message-a:1');

  const otherPage = await pageLoad();
  assert.notEqual(await otherPage.driveSaveKey(other, 'message-a:1'), lost);
  const otherKey = await otherPage.driveSaveKey(other, 'message-b:1');
  for (const detail of ['member', 'mailbox-a', 'message-a', 'other', 'mailbox-b', 'message-b']) assert.ok(!stored().includes(detail), detail);
  await otherPage.driveSaveAnswered(other, 'message-b:1', otherKey, 201);

  const returned = await pageLoad();
  assert.equal(await returned.driveSaveKey(member, 'message-a:1'), lost);
  await returned.driveSaveAnswered(member, 'message-a:1', lost, 201);
  assert.equal(tab.size, 1, "the member's settled saves leave nothing, and the other member's open save stays");
  assert.notEqual(await returned.driveSaveKey(member, 'message-a:1'), lost);
});

test('a key stays through uncertain answers and goes after a final one, so a file deleted after a lost reply can be saved again once', async () => {
  const page = await pageLoad();
  const owner = 'member\nw1\nmailbox-a', attachment = 'message-c:1';
  const key = await page.driveSaveKey(owner, attachment);
  for (const status of [401, 403, 409, 429, 500, 503]) {
    await page.driveSaveAnswered(owner, attachment, key, status);
    assert.equal(await page.driveSaveKey(owner, attachment), key, String(status));
  }
  await page.driveSaveAnswered(owner, attachment, key, 404);
  const next = await page.driveSaveKey(owner, attachment);
  assert.notEqual(next, key);
  // A late answer to the settled key, from another tab, leaves the new save's key alone.
  await page.driveSaveAnswered(owner, attachment, key, 201);
  assert.equal(await page.driveSaveKey(owner, attachment), next);
});

test('an expired key leaves the tab at its expiry while the page is idle, and before any save on the next page load', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 15, 12) });
  const owner = 'member\nw1\nmailbox-a';
  const idle = await pageLoad();
  const key = await idle.driveSaveKey(owner, 'message-d:1');
  t.mock.timers.tick(retention - 1000);
  await Promise.resolve();
  assert.ok(stored().includes(key));
  t.mock.timers.tick(2000);
  await Promise.resolve();
  assert.ok(!stored().includes(key), 'gone at expiry with no further save');

  const later = await idle.driveSaveKey(owner, 'message-e:1');
  t.mock.timers.setTime(Date.now() + retention + 1000);
  await pageLoad();
  assert.ok(!stored().includes(later), 'gone when the next page loads');
});

test('a tab retries its own lost save after another tab settled it, and only then saves a new file', async () => {
  const owner = 'member\nw1\nmailbox-a', attachment = 'message-f:1';
  const older = await pageLoad(), newer = await pageLoad();
  const lost = await older.driveSaveKey(owner, attachment);
  assert.ok(await older.driveSaveAnswered(owner, attachment, lost, 0));
  assert.equal(await newer.driveSaveKey(owner, attachment), lost);
  await newer.driveSaveAnswered(owner, attachment, lost, 201);
  assert.equal(await older.driveSaveKey(owner, attachment), lost);
  await older.driveSaveAnswered(owner, attachment, lost, 201);
  assert.notEqual(await older.driveSaveKey(owner, attachment), lost);
});

for (const refused of ['writes', 'access'] as const) {
  test(`when the browser refuses storage ${refused}, the page retries with its key and says a reload would lose it`, async (t) => {
    t.after(() => { refuse = ''; });
    refuse = refused;
    const page = await pageLoad();
    const owner = 'member\nw1\nmailbox-a', attachment = `message-${refused}:1`;
    const key = await page.driveSaveKey(owner, attachment);
    assert.equal(await page.driveSaveAnswered(owner, attachment, key, 503), false);
    assert.equal(await page.driveSaveKey(owner, attachment), key);
    assert.ok(await page.driveSaveAnswered(owner, attachment, key, 201));
    assert.notEqual(await page.driveSaveKey(owner, attachment), key);
  });
}
