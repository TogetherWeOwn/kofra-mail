import { createHttpMailService, type Folder } from '@riaklo/mail-contract';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/mail';

// The order of requests does not depend on the colour scheme.
const oncePerLayout = { tag: '@once-per-layout' };
const target = 'Floor plan revisions';
const other = 'Project schedule';
const actions = {
  Archive: { folder: 'archive', text: 'Archive', newer: 'trash' },
  Delete: { folder: 'trash', text: 'Trash', newer: 'archive' },
} as const;
type Action = keyof typeof actions;

const row = (page: Page, subject: string) => page.locator('button.open-mail').filter({ hasText: subject });
const notice = (page: Page, action: Action) => page.getByRole('alert').filter({ hasText: `The move to ${actions[action].text} was cancelled.` });

const navigations = [
  { name: 'opening another result', from: 'results', shows: other, go: (page: Page) => row(page, other).click() },
  { name: 'going back and opening another result', from: 'conversation', shows: other, go: async (page: Page) => {
    await page.getByRole('button', { name: 'Back to list' }).click();
    await row(page, other).click();
  } },
  { name: 'leaving the search', from: 'results', shows: 'Inbox', go: async (page: Page) => {
    const inbox = page.locator('#mail-nav').getByRole('button', { name: 'Inbox', exact: true });
    if (!(await inbox.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
    await inbox.click();
  } },
] as const;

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

async function moveDuringCheck(page: Page, origin: string, action: Action, from: 'results' | 'conversation', read = [target]) {
  const service = serviceAt(origin);
  const { items } = await service.listThreads({ view: 'inbox' });
  const { id } = items.find(({ subject }) => subject === target)!;
  await service.updateThreads({ ids: items.filter(({ subject }) => read.includes(subject)).map(item => item.id), set: { unread: false } });
  const moves: Folder[] = [];
  page.on('request', request => {
    if (!request.url().includes('/api/v1/threads/update')) return;
    const { folder } = request.postDataJSON().set;
    if (folder) moves.push(folder);
  });
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(3);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  if (from === 'conversation') {
    await row(page, target).click();
    await expect(page.getByRole('heading', { name: target })).toBeVisible();
  } else await page.getByRole('checkbox', { name: `Select ${target}` }).check();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/session', async route => {
    reached.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await page.getByRole('button', { name: from === 'conversation' ? action : `${action} selected`, exact: true }).click();
  await reached.promise;
  const folders = async () => (await service.getThread(id)).thread.folders;
  return { service, id, moves, folders, releaseCheck: release.resolve };
}

for (const action of ['Archive', 'Delete'] as const) for (const { name, from, shows, go } of navigations) {
  // The mailbox checks an Archive from the results itself, so opening another result does not cancel it.
  if (action === 'Archive' && name === 'opening another result') continue;
  for (const newerMove of [false, true]) {
    test(`${action} from search reports that ${name} cancelled it${newerMove ? ' and keeps a newer move' : ''}`, oncePerLayout, async ({ page, origins }) => {
      // Opening an unread result checks the mailbox again. A read one leaves the last check older than the newer move.
      const read = newerMove ? [target, other] : [target];
      const { service, id, moves, folders, releaseCheck } = await moveDuringCheck(page, origins.appOrigin, action, from, read);
      await go(page);
      const heading = page.getByRole('heading', { name: shows });
      await expect(heading).toBeVisible();
      if (newerMove) await service.updateThreads({ ids: [id], set: { folder: actions[action].newer } });
      releaseCheck();
      await expect(notice(page, action)).toBeVisible();
      await requestsToStop(page);
      await expect(heading).toBeVisible();
      await expect(notice(page, action)).toBeVisible();
      expect(moves).toEqual([]);
      await page.reload();
      await expect(row(page, other)).toBeVisible();
      await expect(row(page, target)).toHaveCount(newerMove ? 0 : 1);
      expect(await folders()).toEqual([newerMove ? actions[action].newer : 'inbox']);
    });
  }
}

for (const { name, from, shows, go } of navigations) {
  test(`a mailbox switch after ${name} moves nothing and shows no notice in the new mailbox`, oncePerLayout, async ({ page, origins }) => {
    const { service, moves, folders, releaseCheck } = await moveDuringCheck(page, origins.appOrigin, 'Delete', from);
    await go(page);
    await expect(page.getByRole('heading', { name: shows })).toBeVisible();
    await requestsToStop(page);
    const { user, mailbox } = await service.getSession();
    const nextOwner = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const second = (await service.listMailboxes({})).items.find(box => box.id !== mailbox!.id)!;
    await service.updateMailbox(mailbox!.id, { ownerUserId: nextOwner.id });
    await service.updateMailbox(second.id, { ownerUserId: user.id });
    const { state } = await service.getSession();
    releaseCheck();
    await requestsToStop(page);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByText('No conversations here.')).toBeVisible();
    await expect(notice(page, 'Delete')).toHaveCount(0);
    expect(moves).toEqual([]);
    expect((await service.getSession()).state).toBe(state);
    await service.updateMailbox(second.id, { ownerUserId: second.ownerUserId });
    await service.updateMailbox(mailbox!.id, { ownerUserId: user.id });
    expect(await folders()).toEqual(['inbox']);
  });
}

test('the cancelled Delete stays reported when the newer result finishes opening', oncePerLayout, async ({ page, origins }) => {
  const { service, moves, releaseCheck } = await moveDuringCheck(page, origins.appOrigin, 'Delete', 'results');
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(/\/api\/v1\/threads\/[^/]+\?bound=1$/, async route => {
    reading.resolve();
    await release.promise;
    await route.continue();
  });
  await row(page, other).click();
  await reading.promise;
  releaseCheck();
  await expect(notice(page, 'Delete')).toBeVisible();
  release.resolve();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await expect.poll(async () => (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === other)!.unread).toBe(false);
  await requestsToStop(page);
  await expect(notice(page, 'Delete')).toBeVisible();
  expect(moves).toEqual([]);
});

for (const action of ['Archive', 'Delete'] as const) test(`${action} from search reports that a newer move cancelled it without any navigation`, oncePerLayout, async ({ page, origins }) => {
  const { service, id, moves, folders, releaseCheck } = await moveDuringCheck(page, origins.appOrigin, action, 'results');
  await service.updateThreads({ ids: [id], set: { folder: actions[action].newer } });
  releaseCheck();
  await expect(notice(page, action)).toBeVisible();
  await requestsToStop(page);
  await expect(notice(page, action)).toBeVisible();
  expect(moves).toEqual([]);
  expect(await folders()).toEqual([actions[action].newer]);
});

test('retrying a cancelled Delete replaces its notice and moves the conversation once', oncePerLayout, async ({ page, origins }) => {
  const { moves, folders, releaseCheck } = await moveDuringCheck(page, origins.appOrigin, 'Delete', 'results');
  await row(page, other).click();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  releaseCheck();
  await expect(notice(page, 'Delete')).toBeVisible();
  await requestsToStop(page);
  await page.getByRole('button', { name: 'Back to list' }).click();
  await page.route('**/api/v1/session', route => route.abort(), { times: 1 });
  await page.getByRole('checkbox', { name: `Select ${target}` }).check();
  await page.getByRole('button', { name: 'Delete selected' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(notice(page, 'Delete')).toHaveCount(0);
  expect(moves).toEqual([]);
  await page.getByRole('button', { name: 'Delete selected' }).click();
  await expect(page.getByText('Moved to Trash.')).toBeVisible();
  await requestsToStop(page);
  expect(moves).toEqual(['trash']);
  expect(await folders()).toEqual(['trash']);
});

const unavailable = { status: 503, json: {
  type: 'urn:kofra-mail:problem:unavailable', title: 'Conversation unavailable', status: 503, code: 'unavailable',
} };

// Holds the next read of any conversation, then fails it.
async function failNextRead(page: Page) {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let failed = false;
  await page.route(/\/api\/v1\/threads\/[^/]+\?bound=1$/, async route => {
    if (failed || route.request().method() !== 'GET') return route.fallback();
    failed = true;
    reading.resolve();
    await release.promise;
    await route.fulfill(unavailable);
  });
  return { reached: reading.promise, fail: release.resolve };
}

test('the search results stay when a result fails to load after a cancelled Delete', oncePerLayout, async ({ page, origins }) => {
  const { moves, folders, releaseCheck } = await moveDuringCheck(page, origins.appOrigin, 'Delete', 'results');
  const read = await failNextRead(page);
  await row(page, other).click();
  await read.reached;
  releaseCheck();
  await expect(notice(page, 'Delete')).toBeVisible();
  read.fail();
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation unavailable' })).toBeVisible();
  await requestsToStop(page);
  await expect(page.locator('button.open-mail')).toHaveCount(3);
  await expect(page.getByText('Refresh mail to try the search again.')).toHaveCount(0);
  await expect(notice(page, 'Delete')).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation unavailable' })).toBeVisible();
  expect(moves).toEqual([]);
  expect(await folders()).toEqual(['inbox']);
  await row(page, other).click();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
});

test('the search results are cleared when a result fails to load after a label change loses its reply', oncePerLayout, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { items } = await service.listThreads({ view: 'inbox' });
  await service.updateThreads({ ids: items.map(item => item.id), set: { unread: false } });
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(3);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await row(page, target).click();
  await expect(page.getByRole('heading', { name: target })).toBeVisible();
  const saved = Promise.withResolvers<void>();
  const lose = Promise.withResolvers<void>();
  let lost = false;
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    if (lost) return route.fallback();
    lost = true;
    await route.fetch();
    saved.resolve();
    await lose.promise;
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Manage labels' }).click();
  await page.getByRole('checkbox', { name: 'Finance' }).click();
  await saved.promise;
  await page.getByRole('button', { name: 'Back to list' }).click();
  const read = await failNextRead(page);
  await row(page, other).click();
  await read.reached;
  lose.resolve();
  await expect(page.getByRole('alert')).toHaveCount(1);
  read.fail();
  await expect(page.getByRole('alert')).toHaveCount(2);
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation unavailable' })).toBeVisible();
  await expect(page.getByText('Refresh mail to try the search again.')).toBeVisible();
  await expect(page.locator('button.open-mail')).toHaveCount(0);
});

test('the search results are cleared when a result fails to load after an Archive loses its reply', oncePerLayout, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { items } = await service.listThreads({ view: 'inbox' });
  await service.updateThreads({ ids: items.map(item => item.id), set: { unread: false } });
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(3);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const saved = Promise.withResolvers<void>();
  const lose = Promise.withResolvers<void>();
  let lost = false;
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    if (lost) return route.fallback();
    lost = true;
    await route.fetch();
    saved.resolve();
    await lose.promise;
    await route.abort('connectionreset');
  });
  await page.getByRole('checkbox', { name: `Select ${target}` }).check();
  await page.getByRole('button', { name: 'Archive selected', exact: true }).click();
  await saved.promise;
  const read = await failNextRead(page);
  await row(page, other).click();
  await read.reached;
  lose.resolve();
  await expect(page.getByRole('alert')).toHaveCount(1);
  read.fail();
  await expect(page.getByRole('alert')).toHaveCount(2);
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation unavailable' })).toBeVisible();
  await expect(page.getByText('Refresh mail to try the search again.')).toBeVisible();
  await expect(page.locator('button.open-mail')).toHaveCount(0);
});

test('the search results are cleared when a result fails to load after an external move and a cancelled Delete', oncePerLayout, async ({ page, origins }) => {
  const { service, id, moves, folders, releaseCheck } = await moveDuringCheck(page, origins.appOrigin, 'Delete', 'results');
  const read = await failNextRead(page);
  const moved = await service.updateThreads({ ids: [id], set: { folder: 'trash' } });
  const check = page.waitForResponse('**/api/v1/session');
  await row(page, other).click();
  expect(await (await check).json()).toMatchObject({ state: moved.state });
  await read.reached;
  releaseCheck();
  await expect(notice(page, 'Delete')).toBeVisible();
  read.fail();
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation unavailable' })).toBeVisible();
  await requestsToStop(page);
  await expect(page.locator('button.open-mail')).toHaveCount(0);
  await expect(page.getByText('Refresh mail to try the search again.')).toBeVisible();
  await expect(notice(page, 'Delete')).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation unavailable' })).toBeVisible();
  expect(moves).toEqual([]);
  expect(await folders()).toEqual(['trash']);
  await page.getByRole('button', { name: 'Refresh mail' }).click();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await expect(notice(page, 'Delete')).toBeVisible();
  await page.getByRole('button', { name: 'Back to list' }).click();
  await expect(page.locator('button.open-mail')).toHaveCount(2);
  await expect(row(page, target)).toHaveCount(0);
  await expect(row(page, other)).toBeVisible();
});

test('the search results stay when a result fails to load after closing a conversation cancels a label change', oncePerLayout, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { items } = await service.listThreads({ view: 'inbox' });
  await service.updateThreads({ ids: items.map(item => item.id), set: { unread: false } });
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(3);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await row(page, target).click();
  await expect(page.getByRole('heading', { name: target })).toBeVisible();
  const checking = Promise.withResolvers<void>();
  const releaseCheck = Promise.withResolvers<void>();
  let checked = false;
  await page.route('**/api/v1/session', async route => {
    if (checked) return route.fallback();
    checked = true;
    checking.resolve();
    await releaseCheck.promise;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Manage labels' }).click();
  await page.getByRole('checkbox', { name: 'Finance' }).click();
  await checking.promise;
  await page.getByRole('button', { name: 'Back to list' }).click();
  const read = await failNextRead(page);
  await row(page, other).click();
  await read.reached;
  releaseCheck.resolve();
  const cancelledLabel = page.getByRole('alert').filter({ hasText: 'Your change was cancelled because that conversation was closed.' });
  await expect(cancelledLabel).toBeVisible();
  read.fail();
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation unavailable' })).toBeVisible();
  await requestsToStop(page);
  await expect(page.locator('button.open-mail')).toHaveCount(3);
  await expect(page.getByText('Refresh mail to try the search again.')).toHaveCount(0);
  await expect(cancelledLabel).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Conversation unavailable' })).toBeVisible();
  await row(page, other).click();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
});
