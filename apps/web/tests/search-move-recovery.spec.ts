import { createHttpMailService, type Folder } from '@riaklo/mail-contract';
import type { Page, Request as PageRequest } from '@playwright/test';
import { expect, test } from './fixtures/mail';

// The order of requests does not depend on the colour scheme.
const oncePerLayout = { tag: '@once-per-layout' };
const target = 'Floor plan revisions';
const other = 'Project schedule';
const destinations = { Archive: 'Archive', Delete: 'Trash' } as const;
type Action = keyof typeof destinations;

const row = (page: Page, subject: string) => page.locator('button.open-mail').filter({ hasText: subject });
const notice = (page: Page, action: Action) => page.getByRole('alert').filter({ hasText: `The move to ${destinations[action]} was cancelled.` });
const moved = (page: Page, action: Action) => page.getByText(`Moved to ${destinations[action]}.`);

function serviceAt(origin: string) {
  return createHttpMailService({ baseUrl: `${origin}/api/v1`, fetch: (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'GET') request.headers.set('Origin', origin);
    return fetch(request);
  } });
}

async function requestsToStop(page: Page) {
  let last = performance.now();
  const requested = () => { last = performance.now(); };
  page.on('request', requested);
  await expect.poll(() => performance.now() - last, { timeout: 8_000 }).toBeGreaterThan(1_000);
  page.off('request', requested);
}

type End = 'answered' | 'never sent' | 'reply lost';
async function holdNext(page: Page, url: string, end: End = 'answered') {
  const reached = Promise.withResolvers<PageRequest>();
  const release = Promise.withResolvers<void>();
  let held = false;
  // A route with a limit can let other held requests through when it expires.
  await page.route(url, async route => {
    if (held) return route.fallback();
    held = true;
    reached.resolve(route.request());
    await release.promise;
    if (end === 'reply lost') expect((await route.fetch()).status()).toBe(200);
    await (end === 'answered' ? route.continue() : route.abort());
  });
  return { reached: reached.promise, release: release.resolve };
}

/** Holds a move while its conversation is read again or while it is sent, and has another result refused meanwhile. */
async function refuseNextResult(page: Page, origin: string, action: Action, held: 'read' | 'write' = 'read', end: End = 'answered', bulk = false) {
  const service = serviceAt(origin);
  const session = await service.getSession();
  const mailbox = session.mailbox!;
  const nextOwner = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
  const second = (await service.listMailboxes({})).items.find(box => box.id !== mailbox.id)!;
  const { items } = await service.listThreads({ view: 'inbox' });
  const idOf = (subject: string) => items.find(item => item.subject === subject)!.id;
  const [id, otherId] = [idOf(target), idOf(other)];
  const extra = bulk ? (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items
    .find(item => item.id !== id && item.id !== otherId) : undefined;
  if (bulk) expect(extra).toBeDefined();
  await service.updateThreads({ ids: extra ? [id, otherId, extra.id] : [id, otherId], set: { unread: false } });
  const moves: { ids: string[]; folder: Folder }[] = [];
  page.on('request', request => {
    if (!request.url().includes('/api/v1/threads/update')) return;
    const { ids, set } = request.postDataJSON();
    if (set.folder) moves.push({ ids, folder: set.folder });
  });

  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(3);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  if (extra) {
    for (const subject of [target, extra.subject]) await page.getByRole('checkbox', { name: `Select ${subject}` }).check();
  } else {
    await row(page, target).click();
    await expect(page.getByRole('heading', { name: target })).toBeVisible();
  }
  await requestsToStop(page);

  // A change elsewhere makes a move in an open conversation read it again.
  if (held === 'read' && !extra) await service.updateThreads({ ids: [otherId], set: { starred: true } });
  const heldPath = held === 'write' ? '/api/v1/threads/update?bound=1'
    : extra ? '/api/v1/session' : `/api/v1/threads/${id}?bound=1`;
  const first = await holdNext(page, `**${heldPath}`, end);
  await page.getByRole('button', { name: extra ? `${action} selected` : action, exact: true }).click();
  const firstRequest = await first.reached;
  if (!extra) await page.getByRole('button', { name: 'Back to list' }).click();
  await expect(row(page, other)).toBeEnabled();
  await requestsToStop(page);
  const opening = await holdNext(page, `**/api/v1/threads/${otherId}?bound=1`);
  await row(page, other).click();
  await opening.reached;
  const confirmation = await holdNext(page, '**/api/v1/session');
  await service.updateMailbox(mailbox.id, { ownerUserId: nextOwner.id });
  opening.release();
  await confirmation.reached;
  await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toBeVisible();

  return {
    id, otherId, moves, extra, confirm: confirmation.release,
    extraFolders: async () => extra && (await service.getThread(extra.id)).thread.folders,
    folders: async () => (await service.getThread(id)).thread.folders,
    giveBack: () => service.updateMailbox(mailbox.id, { ownerUserId: session.user.id }),
    assignSecond: () => service.updateMailbox(second.id, { ownerUserId: session.user.id }),
    returnSecond: () => service.updateMailbox(second.id, { ownerUserId: second.ownerUserId }),
    async finishFirst() {
      const isFirst = (request: PageRequest) => request === firstRequest;
      const ended = end === 'answered' ? page.waitForEvent('requestfinished', isFirst) : page.waitForEvent('requestfailed', isFirst);
      first.release();
      await ended;
      await requestsToStop(page);
    },
  };
}

async function moveFromResults(page: Page, action: Action) {
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await requestsToStop(page);
  await page.getByRole('button', { name: 'Back to list' }).click();
  await page.getByRole('checkbox', { name: `Select ${target}` }).check();
  await page.getByRole('button', { name: `${action} selected` }).click();
}

for (const action of ['Archive', 'Delete'] as const) test(`${action} cancelled before Mail confirms the same mailbox again is reported once`, oncePerLayout, async ({ page, origins }) => {
  const { moves, folders, giveBack, confirm, finishFirst } = await refuseNextResult(page, origins.appOrigin, action);
  await giveBack();
  await finishFirst();
  await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  confirm();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await expect(notice(page, action)).toBeVisible();
  await requestsToStop(page);
  await expect(page.getByRole('alert')).toHaveCount(1);
  await expect(notice(page, action)).toBeVisible();
  await expect(moved(page, action)).toHaveCount(0);
  expect(moves).toEqual([]);
  await page.reload();
  await expect(row(page, target)).toBeVisible();
  expect(await folders()).toEqual(['inbox']);
});

for (const order of ['after the retry finishes', 'while the retry is sent'] as const) test(`a retried Delete is the only outcome when the first one is cancelled ${order}`, oncePerLayout, async ({ page, origins }) => {
  const { id, moves, folders, giveBack, confirm, finishFirst } = await refuseNextResult(page, origins.appOrigin, 'Delete');
  await giveBack();
  const write = await holdNext(page, '**/api/v1/threads/update?bound=1');
  confirm();
  await moveFromResults(page, 'Delete');
  await write.reached;
  if (order === 'while the retry is sent') await finishFirst();
  write.release();
  await expect(moved(page, 'Delete')).toBeVisible();
  if (order === 'after the retry finishes') await finishFirst();
  await requestsToStop(page);
  await expect(moved(page, 'Delete')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(moves).toEqual([{ ids: [id], folder: 'trash' }]);
  await page.reload();
  await expect(row(page, other)).toBeVisible();
  await expect(row(page, target)).toHaveCount(0);
  expect(await folders()).toEqual(['trash']);
});

for (const order of ['after the retry finishes', 'while the retry is sent'] as const) test(`a retried Delete is the only outcome when the first one fails ${order}`, oncePerLayout, async ({ page, origins }) => {
  const { id, moves, folders, giveBack, confirm, finishFirst } = await refuseNextResult(page, origins.appOrigin, 'Delete', 'write', 'never sent');
  await giveBack();
  const write = await holdNext(page, '**/api/v1/threads/update?bound=1');
  confirm();
  await moveFromResults(page, 'Delete');
  await write.reached;
  if (order === 'while the retry is sent') await finishFirst();
  write.release();
  await expect(moved(page, 'Delete')).toBeVisible();
  if (order === 'after the retry finishes') await finishFirst();
  await requestsToStop(page);
  await expect(moved(page, 'Delete')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  // The first request failed before it reached the server.
  expect(moves).toEqual([{ ids: [id], folder: 'trash' }, { ids: [id], folder: 'trash' }]);
  expect(await folders()).toEqual(['trash']);
});

for (const held of ['read', 'write'] as const) test(`a bulk Delete keeps the ${held === 'read' ? 'cancelled' : 'failed'} warning after retrying just one result`, oncePerLayout, async ({ page, origins }) => {
  const { giveBack, confirm, finishFirst, folders, extraFolders, extra } = await refuseNextResult(
    page, origins.appOrigin, 'Delete', held, held === 'read' ? 'answered' : 'never sent', true);
  await giveBack();
  confirm();
  await moveFromResults(page, 'Delete');
  await expect(moved(page, 'Delete')).toBeVisible();
  await finishFirst();
  const warning = page.getByRole('alert');
  await expect(warning).toHaveCount(1);
  if (held === 'read') await expect(notice(page, 'Delete')).toBeVisible();
  else await expect(warning).toHaveText('Failed to fetch');
  expect(await folders()).toEqual(['trash']);
  expect(await extraFolders()).toEqual(extra?.folders);
});

test('a Delete that may arrive after a newer Archive keeps its warning', oncePerLayout, async ({ page, origins }) => {
  const { folders, giveBack, confirm, finishFirst } = await refuseNextResult(page, origins.appOrigin, 'Delete', 'write', 'reply lost');
  await giveBack();
  confirm();
  await moveFromResults(page, 'Archive');
  await expect(moved(page, 'Archive')).toBeVisible();
  expect(await folders()).toEqual(['archive']);
  await finishFirst();
  expect(await folders()).toEqual(['trash']);
  await expect(page.getByRole('alert')).toHaveCount(1);
});

for (const order of ['after', 'before'] as const) test(`a Delete that may have arrived ${order} its retry is cancelled keeps its warning`, oncePerLayout, async ({ page, origins }) => {
  const { folders, giveBack, confirm, finishFirst } = await refuseNextResult(page, origins.appOrigin, 'Delete', 'write', 'reply lost');
  await giveBack();
  confirm();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await requestsToStop(page);
  const check = await holdNext(page, '**/api/v1/session');
  await moveFromResults(page, 'Delete');
  await check.reached;
  await row(page, other).click();
  if (order === 'before') await finishFirst();
  check.release();
  await expect(notice(page, 'Delete')).toBeVisible();
  if (order === 'after') await finishFirst();
  expect(await folders()).toEqual(['trash']);
  await expect(page.getByRole('alert')).toHaveCount(2);
});

test('an Archive refused because of a newer Delete stays out of its outcome', oncePerLayout, async ({ page, origins }) => {
  const { moves, folders, giveBack, confirm, finishFirst } = await refuseNextResult(page, origins.appOrigin, 'Archive', 'write');
  await giveBack();
  confirm();
  await moveFromResults(page, 'Delete');
  await expect(moved(page, 'Delete')).toBeVisible();
  const refused = page.waitForResponse(response => response.url().includes('/api/v1/threads/update') && response.status() === 412);
  await finishFirst();
  await refused;
  await expect(moved(page, 'Delete')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(moves.map(({ folder }) => folder)).toEqual(['archive', 'trash']);
  expect(await folders()).toEqual(['trash']);
});

test('a cancelled Delete is still reported after another conversation moves', oncePerLayout, async ({ page, origins }) => {
  const { otherId, moves, folders, giveBack, confirm, finishFirst } = await refuseNextResult(page, origins.appOrigin, 'Delete');
  await giveBack();
  confirm();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await requestsToStop(page);
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(moved(page, 'Archive')).toBeVisible();
  await finishFirst();
  await expect(notice(page, 'Delete')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(1);
  expect(moves).toEqual([{ ids: [otherId], folder: 'archive' }]);
  expect(await folders()).toEqual(['inbox']);
});

for (const { first, held, end, results } of [
  { first: 'is cancelled', held: 'read', end: 'answered', results: 'stay' },
  { first: 'loses its reply', held: 'write', end: 'reply lost', results: 'are cleared' },
] as const) test(`the search results ${results} when a result fails to load after access returns and a Delete ${first}`, oncePerLayout, async ({ page, origins }) => {
  const { otherId, giveBack, confirm, finishFirst } = await refuseNextResult(page, origins.appOrigin, 'Delete', held, end);
  await giveBack();
  await finishFirst();
  let failed = false;
  await page.route(`**/api/v1/threads/${otherId}?bound=1`, async route => {
    if (failed) return route.fallback();
    failed = true;
    await route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:unavailable', title: 'Conversation unavailable', status: 503, code: 'unavailable',
    } });
  });
  confirm();
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation unavailable' })).toBeVisible();
  await requestsToStop(page);
  await expect(page.getByRole('alert')).toHaveCount(2);
  await expect(notice(page, 'Delete')).toHaveCount(results === 'stay' ? 1 : 0);
  await expect(page.locator('button.open-mail')).toHaveCount(results === 'stay' ? 3 : 0);
  await expect(page.getByText('Refresh mail to try the search again.')).toHaveCount(results === 'stay' ? 0 : 1);
});

for (const order of ['before', 'after'] as const) test(`a move cancelled ${order} Mail finds another mailbox is never reported there`, oncePerLayout, async ({ page, origins }) => {
  const { moves, folders, giveBack, assignSecond, returnSecond, confirm, finishFirst } = await refuseNextResult(page, origins.appOrigin, 'Delete');
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { seenAlerts: seen });
    new MutationObserver(() => {
      for (const alert of document.querySelectorAll('[role="alert"]')) seen.push(alert.textContent);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await assignSecond();
  if (order === 'before') await finishFirst();
  confirm();
  await expect(page.getByText('No conversations here.')).toBeVisible();
  if (order === 'after') await finishFirst();
  await requestsToStop(page);
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await expect(page.getByRole('searchbox')).toHaveValue('');
  expect(await page.evaluate(() => (window as unknown as { seenAlerts: string[] }).seenAlerts)).toEqual([]);
  expect(moves).toEqual([]);
  await returnSecond();
  await giveBack();
  expect(await folders()).toEqual(['inbox']);
});
