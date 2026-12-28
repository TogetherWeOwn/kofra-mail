import { createHttpMailService, type Folder, type ThreadChange } from '@riaklo/mail-contract';
import type { Page, Request } from '@playwright/test';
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
const lists = ['Inbox', 'Search results'] as const;
type List = typeof lists[number];

const row = (page: Page, subject: string) => page.locator('button.open-mail').filter({ hasText: subject });
const heading = (page: Page, name: string) => page.getByRole('heading', { name });
const notice = (page: Page, action: Action) => page.getByRole('alert')
  .filter({ hasText: `The move to ${actions[action].text} was cancelled because that conversation was closed.` });
const cancelled = (page: Page) => page.getByRole('alert').filter({ hasText: 'was cancelled' });
const back = (page: Page) => page.getByRole('button', { name: 'Back to list' }).click();
const changeIn = (request: Request): ThreadChange | undefined =>
  request.url().includes('/api/v1/threads/update') ? request.postDataJSON().set : undefined;

const navigations: { name: string; shows: (list: List) => string; go: (page: Page) => Promise<void> }[] = [
  { name: 'going back', shows: list => list, go: back },
  { name: 'opening another conversation', shows: () => other, go: async (page: Page) => {
    await back(page);
    await row(page, other).click();
  } },
  { name: 'opening another view', shows: () => 'All mail', go: async (page: Page) => {
    const all = page.locator('#mail-nav').getByRole('button', { name: 'All mail', exact: true });
    if (!(await all.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
    await all.click();
  } },
];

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

// Stars the target in a list, holds that request, and opens the target.
async function openWhileStarSaves(page: Page, origin: string, list: List) {
  const service = serviceAt(origin);
  const { items } = await service.listThreads({ view: 'inbox' });
  const { id } = items.find(({ subject }) => subject === target)!;
  await service.updateThreads({ ids: items.map(item => item.id), set: { unread: false } });
  const changes: ThreadChange[] = [];
  page.on('request', request => {
    const set = changeIn(request);
    if (set && set.starred === undefined && set.unread === undefined) changes.push(set);
  });
  await page.goto('/');
  await expect(row(page, target)).toBeVisible();
  if (list === 'Search results') {
    const search = page.getByRole('searchbox');
    await search.fill('from:mira@example.net');
    await search.press('Enter');
    await expect(page.locator('button.open-mail')).toHaveCount(3);
  }
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const saving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    if (changeIn(route.request())?.starred === undefined) return route.fallback();
    saving.resolve();
    await release.promise;
    await route.continue();
  });
  await page.getByRole('button', { name: `Star ${target}` }).click();
  await saving.promise;
  await row(page, target).click();
  await expect(heading(page, target)).toBeVisible();
  const saved = async () => {
    const { folders, starred } = (await service.getThread(id)).thread;
    return { folders, starred };
  };
  const act = (name: string) => page.getByRole('button', { name, exact: true }).click();
  return { service, id, changes, saved, act, releaseStar: release.resolve };
}

const inFolder = (folder: Folder) => ({ folders: [folder], starred: true });

for (const list of lists) for (const action of ['Archive', 'Delete'] as const) for (const { name, shows, go } of navigations) for (const newerMove of [false, true]) {
  if (newerMove && name !== 'going back') continue;
  test(`${list}: ${name} reports the ${action} that waited for a star${newerMove ? ' and keeps a newer move' : ''}`, oncePerLayout, async ({ page, origins }) => {
    const { service, id, changes, saved, act, releaseStar } = await openWhileStarSaves(page, origins.appOrigin, list);
    await act(action);
    await go(page);
    await expect(heading(page, shows(list))).toBeVisible();
    if (newerMove) await service.updateThreads({ ids: [id], set: { folder: actions[action].newer } });
    await expect(cancelled(page)).toHaveCount(0);
    releaseStar();
    await expect(notice(page, action)).toBeVisible();
    await requestsToStop(page);
    await expect(heading(page, shows(list))).toBeVisible();
    await expect(notice(page, action)).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(1);
    expect(changes).toEqual([]);
    await page.reload();
    await expect(row(page, other)).toBeVisible();
    await expect(row(page, target)).toHaveCount(newerMove ? 0 : 1);
    expect(await saved()).toEqual(inFolder(newerMove ? actions[action].newer : 'inbox'));
  });
}

for (const action of ['Archive', 'Delete'] as const) test(`Inbox: going back while Mail reads the conversation again reports the waiting ${action}`, oncePerLayout, async ({ page, origins }) => {
  const { changes, saved, act, releaseStar } = await openWhileStarSaves(page, origins.appOrigin, 'Inbox');
  await act(action);
  // The star reads the open conversation once. The waiting move then reads it again.
  let reads = 0;
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(/\/api\/v1\/threads\/[^/]+\?bound=1$/, async route => {
    if (route.request().method() !== 'GET' || ++reads !== 2) return route.fallback();
    reading.resolve();
    await release.promise;
    await route.continue();
  });
  releaseStar();
  await reading.promise;
  await back(page);
  await expect(heading(page, 'Inbox')).toBeVisible();
  release.resolve();
  await expect(notice(page, action)).toBeVisible();
  await requestsToStop(page);
  await expect(notice(page, action)).toBeVisible();
  expect(changes).toEqual([]);
  expect(await saved()).toEqual(inFolder('inbox'));
});

for (const list of lists) {
  test(`${list}: going back reports a label change that waited for a star`, oncePerLayout, async ({ page, origins }) => {
    const { service, id, changes, releaseStar } = await openWhileStarSaves(page, origins.appOrigin, list);
    await page.getByRole('button', { name: 'Manage labels' }).click();
    await page.getByRole('checkbox', { name: 'Finance' }).click();
    await back(page);
    releaseStar();
    const alert = page.getByRole('alert').filter({ hasText: 'Your change was cancelled because that conversation was closed.' });
    await expect(alert).toBeVisible();
    await requestsToStop(page);
    await expect(alert).toBeVisible();
    expect(changes).toEqual([]);
    expect((await service.getThread(id)).thread).toMatchObject({ starred: true, labelIds: [] });
  });

  test(`${list}: a waiting Delete changes nothing and shows no notice after a mailbox switch`, oncePerLayout, async ({ page, origins }) => {
    const { service, changes, saved, act, releaseStar } = await openWhileStarSaves(page, origins.appOrigin, list);
    await act('Delete');
    await back(page);
    const { user, mailbox } = await service.getSession();
    const nextOwner = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const second = (await service.listMailboxes({})).items.find(box => box.id !== mailbox!.id)!;
    await service.updateMailbox(mailbox!.id, { ownerUserId: nextOwner.id });
    await service.updateMailbox(second.id, { ownerUserId: user.id });
    const { state } = await service.getSession();
    releaseStar();
    await requestsToStop(page);
    // Opening a result checks the mailbox after the star was sent, so its refusal alone does not reveal the switch.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByText('No conversations here.')).toBeVisible();
    await requestsToStop(page);
    await expect(cancelled(page)).toHaveCount(0);
    expect(changes).toEqual([]);
    expect((await service.getSession()).state).toBe(state);
    await service.updateMailbox(second.id, { ownerUserId: second.ownerUserId });
    await service.updateMailbox(mailbox!.id, { ownerUserId: user.id });
    expect(await saved()).toEqual({ folders: ['inbox'], starred: false });
  });

  for (const action of ['Archive', 'Delete'] as const) test(`${list}: clicking ${action} twice behind a star moves the conversation once and reports no cancelled move`, oncePerLayout, async ({ page, origins }) => {
    const { changes, saved, act, releaseStar } = await openWhileStarSaves(page, origins.appOrigin, list);
    await act(action);
    await act(action);
    releaseStar();
    await expect(page.getByText(`Moved to ${actions[action].text}.`)).toBeVisible();
    await expect(heading(page, list)).toBeVisible();
    await requestsToStop(page);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(changes).toEqual([{ folder: actions[action].folder }]);
    expect(await saved()).toEqual(inFolder(actions[action].folder));
  });

  test(`${list}: an Archive that closes the conversation reports the Delete that waited behind it`, oncePerLayout, async ({ page, origins }) => {
    const { changes, saved, act, releaseStar } = await openWhileStarSaves(page, origins.appOrigin, list);
    await act('Archive');
    await act('Delete');
    releaseStar();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(notice(page, 'Delete')).toBeVisible();
    await requestsToStop(page);
    await expect(page.getByRole('alert')).toHaveCount(1);
    expect(changes).toEqual([{ folder: 'archive' }]);
    expect(await saved()).toEqual(inFolder('archive'));
  });

  test(`${list}: retrying a cancelled Delete clears its notice and moves the conversation once`, oncePerLayout, async ({ page, origins }) => {
    const { changes, saved, act, releaseStar } = await openWhileStarSaves(page, origins.appOrigin, list);
    await act('Delete');
    await back(page);
    releaseStar();
    await expect(notice(page, 'Delete')).toBeVisible();
    await requestsToStop(page);
    await row(page, target).click();
    await expect(heading(page, target)).toBeVisible();
    await expect(cancelled(page)).toHaveCount(0);
    await act('Delete');
    await expect(page.getByText('Moved to Trash.')).toBeVisible();
    await requestsToStop(page);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(changes).toEqual([{ folder: 'trash' }]);
    expect(await saved()).toEqual(inFolder('trash'));
  });
}

for (const waiting of [false, true]) test(`Search results: going back during the mailbox check of a label change reports the label${waiting ? ' and the Delete that waited for it' : ''}`, oncePerLayout, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { items } = await service.listThreads({ view: 'inbox' });
  const { id } = items.find(({ subject }) => subject === target)!;
  await service.updateThreads({ ids: items.map(item => item.id), set: { unread: false } });
  const changes: ThreadChange[] = [];
  page.on('request', request => {
    const set = changeIn(request);
    if (set) changes.push(set);
  });
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(3);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await row(page, target).click();
  await expect(heading(page, target)).toBeVisible();
  await page.getByRole('button', { name: 'Manage labels' }).click();
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/session', async route => {
    checking.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await page.getByRole('checkbox', { name: 'Finance' }).click();
  await checking.promise;
  if (waiting) await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await back(page);
  await expect(heading(page, 'Search results')).toBeVisible();
  release.resolve();
  const label = page.getByRole('alert').filter({ hasText: 'Your change was cancelled because that conversation was closed.' });
  await expect(label).toBeVisible();
  await expect(notice(page, 'Delete')).toHaveCount(waiting ? 1 : 0);
  await requestsToStop(page);
  await expect(label).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(waiting ? 2 : 1);
  await expect(row(page, target)).toBeVisible();
  expect(changes).toEqual([]);
  expect((await service.getThread(id)).thread).toMatchObject({ folders: ['inbox'], labelIds: [] });
});

async function openList(page: Page, origin: string, list: List) {
  const service = serviceAt(origin);
  const { items } = await service.listThreads({ view: 'inbox' });
  const targetId = items.find(({ subject }) => subject === target)!.id;
  const otherId = items.find(({ subject }) => subject === other)!.id;
  await service.updateThreads({ ids: items.map(item => item.id), set: { unread: false } });
  const changes: ThreadChange[] = [];
  page.on('request', request => {
    const set = changeIn(request);
    if (set && set.starred === undefined && set.unread === undefined) changes.push(set);
  });
  await page.goto('/');
  await expect(row(page, target)).toBeVisible();
  if (list === 'Search results') {
    const search = page.getByRole('searchbox');
    await search.fill('from:mira@example.net');
    await search.press('Enter');
    await expect(page.locator('button.open-mail')).toHaveCount(3);
  }
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  async function holdMove(folder: Folder) {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let used = false;
    await page.route('**/api/v1/threads/update?bound=1', async route => {
      if (used || changeIn(route.request())?.folder !== folder) return route.fallback();
      used = true;
      held.resolve();
      await release.promise;
      await route.continue();
    });
    return { held: held.promise, release: release.resolve };
  }
  const act = (name: string) => page.getByRole('button', { name, exact: true }).click();
  return { service, targetId, otherId, changes, holdMove, act };
}

for (const list of lists) {
  for (const action of ['Archive', 'Delete'] as const) for (const leave of [true, false]) {
    test(`${list}: ${action} from the list then again in the opened conversation (leave=${leave}) reports no cancelled move`, oncePerLayout, async ({ page, origins }) => {
      const { service, targetId, changes, holdMove, act } = await openList(page, origins.appOrigin, list);
      const { folder, text } = actions[action];
      const move = await holdMove(folder);
      await page.getByRole('checkbox', { name: `Select ${target}` }).check();
      await act(`${action} selected`);
      await move.held;
      await row(page, target).click();
      await expect(heading(page, target)).toBeVisible();
      await act(action);
      if (leave) await back(page);
      move.release();
      await requestsToStop(page);
      await expect(cancelled(page)).toHaveCount(0);
      if (leave || list === 'Search results') {
        await expect(page.getByText(`Moved to ${text}.`)).toBeVisible();
        await expect(page.getByRole('alert')).toHaveCount(0);
      }
      expect(changes).toEqual([{ folder }]);
      expect((await service.getThread(targetId)).thread.folders).toEqual([folder]);
    });

    test(`${list}: ${action}, back, reopen, ${action} again (leave=${leave}) reports no cancelled move`, oncePerLayout, async ({ page, origins }) => {
      const { service, targetId, changes, holdMove, act } = await openList(page, origins.appOrigin, list);
      const { folder, text } = actions[action];
      const move = await holdMove(folder);
      await row(page, target).click();
      await expect(heading(page, target)).toBeVisible();
      await act(action);
      await move.held;
      await back(page);
      await row(page, target).click();
      await expect(heading(page, target)).toBeVisible();
      await act(action);
      if (leave) await back(page);
      move.release();
      await requestsToStop(page);
      await expect(cancelled(page)).toHaveCount(0);
      if (leave || list === 'Search results') {
        await expect(page.getByText(`Moved to ${text}.`)).toBeVisible();
        await expect(page.getByRole('alert')).toHaveCount(0);
      }
      expect(changes).toEqual([{ folder }]);
      expect((await service.getThread(targetId)).thread.folders).toEqual([folder]);
    });
  }

  test(`${list}: an Archive saved from the list still reports a waiting Archive on another conversation`, oncePerLayout, async ({ page, origins }) => {
    const { service, targetId, otherId, changes, holdMove, act } = await openList(page, origins.appOrigin, list);
    const move = await holdMove('archive');
    await page.getByRole('checkbox', { name: `Select ${target}` }).check();
    await act('Archive selected');
    await move.held;
    await row(page, other).click();
    await expect(heading(page, other)).toBeVisible();
    await act('Archive');
    await back(page);
    move.release();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(notice(page, 'Archive')).toBeVisible();
    await requestsToStop(page);
    await expect(page.getByRole('alert')).toHaveCount(1);
    expect(changes).toEqual([{ folder: 'archive' }]);
    expect((await service.getThread(targetId)).thread.folders).toEqual(['archive']);
    expect((await service.getThread(otherId)).thread.folders).toEqual(['inbox']);
  });
}
