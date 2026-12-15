import assert from 'node:assert/strict';
import { test } from 'node:test';

// One tab's session storage, shared by every page load in that tab.
const tab = new Map<string, string>();
Object.defineProperty(globalThis, 'sessionStorage', {
  value: { getItem: (name: string) => tab.get(name) ?? null, setItem: (name: string, value: string) => { tab.set(name, value); } },
});
let loads = 0;
const pageLoad = (): Promise<typeof import('./drive-saves.ts')> => import(`./drive-saves.ts?load=${++loads}`);

test('a member who returns to the tab after another member retries a lost save with its key, and the tab names neither', async () => {
  const member = 'member\nw1\nmailbox-a', other = 'other\nw1\nmailbox-b';
  const lost = await (await pageLoad()).driveSaveKey(member, 'message-a:1');

  const otherPage = await pageLoad();
  assert.notEqual(await otherPage.driveSaveKey(other, 'message-a:1'), lost);
  await otherPage.driveSaveKey(other, 'message-b:1');
  const stored = [...tab.values()].join('\n');
  for (const detail of ['member', 'mailbox-a', 'message-a', 'other', 'mailbox-b', 'message-b']) assert.ok(!stored.includes(detail), detail);
  await otherPage.driveSaved(other, 'message-b:1');

  const returned = await pageLoad();
  assert.equal(await returned.driveSaveKey(member, 'message-a:1'), lost);
  await returned.driveSaved(member, 'message-a:1');
  assert.notEqual(await returned.driveSaveKey(member, 'message-a:1'), lost);
});
