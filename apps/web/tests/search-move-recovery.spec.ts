import { createHttpMailService, type Folder } from '@riaklo/mail-contract';
import type { Page, Request as PageRequest, Route } from '@playwright/test';
import { expect, test } from './fixtures/mail';

// The order of requests does not depend on the colour scheme.
const oncePerLayout = { tag: '@once-per-layout' };
const target = 'Floor plan revisions';
const other = 'Project schedule';
const destinations = { Archive: 'Archive', Delete: 'Trash' } as const;
type Action = keyof typeof destinations;

const row = (page: Page, subject: string) => page.locator('button.open-mail').filter({ hasText: subject });
const cancelled = (action: Action) => `The move to ${destinations[action]} was cancelled. Check your search results and try again.`;
const moved = (page: Page, action: Action) => page.getByText(`Moved to ${destinations[action]}.`);

async function expectWarnings(page: Page, ...expected: string[]) {
  const alerts = page.getByRole('alert');
  await expect(alerts).toHaveCount(expected.length);
  for (let i = 0; i < expected.length; i++) await expect(alerts.nth(i)).toBeVisible();
  // A later render can replace or duplicate the first warning. Check the whole list again after paint.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect((await alerts.allInnerTexts()).sort()).toEqual(expected.sort());
}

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
  const second = (await service.listMailboxes({})).items.find(box => box.primaryAddress === 'member@example.com')!;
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
  const giveAway = () => service.updateMailbox(mailbox.id, { ownerUserId: nextOwner.id });
  await giveAway();
  opening.release();
  await confirmation.reached;
  await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toBeVisible();

  return {
    id, otherId, moves, extra, service, mailbox, second, giveAway, confirm: confirmation.release,
    mailboxState: async () => (await service.getSession()).state,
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

async function expectResults(page: Page, idsBySubject: Record<string, string>) {
  await expect(page.locator('button.open-mail')).toHaveCount(Object.keys(idsBySubject).length);
  for (const [subject, id] of Object.entries(idsBySubject)) {
    const label = page.locator(`button.open-mail[id="open-${id}"] .subject`);
    await expect(label).toBeVisible();
    await expect(label).toHaveText(subject);
  }
}

async function moveFromResults(page: Page, action: Action, idsBySubject?: Record<string, string>) {
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await requestsToStop(page);
  await page.getByRole('button', { name: 'Back to list' }).click();
  if (idsBySubject) await expectResults(page, idsBySubject);
  await page.getByRole('checkbox', { name: `Select ${target}`, exact: true }).check();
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
  await expectWarnings(page, cancelled(action));
  await requestsToStop(page);
  await expectWarnings(page, cancelled(action));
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
  await expectWarnings(page);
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
  await expectWarnings(page);
  // The first request failed before it reached the server.
  expect(moves).toEqual([{ ids: [id], folder: 'trash' }, { ids: [id], folder: 'trash' }]);
  expect(await folders()).toEqual(['trash']);
});

for (const held of ['read', 'write'] as const) test(`a bulk Delete keeps the ${held === 'read' ? 'cancelled' : 'failed'} warning after retrying just one result`, oncePerLayout, async ({ page, origins }) => {
  const { id, moves, giveBack, confirm, finishFirst, folders, extraFolders, extra } = await refuseNextResult(
    page, origins.appOrigin, 'Delete', held, held === 'read' ? 'answered' : 'never sent', true);
  await giveBack();
  confirm();
  await moveFromResults(page, 'Delete');
  await expect(moved(page, 'Delete')).toBeVisible();
  await finishFirst();
  await expectWarnings(page, held === 'read' ? cancelled('Delete') : 'Failed to fetch');
  const retry = { ids: [id], folder: 'trash' };
  expect(moves).toEqual(held === 'read' ? [retry] : [{ ids: [id, extra!.id], folder: 'trash' }, retry]);
  await expect(row(page, extra!.subject)).toBeVisible();
  await expect(row(page, target)).toHaveCount(0);
  expect(await folders()).toEqual(['trash']);
  expect(await extraFolders()).toEqual(extra?.folders);
});

async function holdDeleteReply(page: Page, id: string) {
  const url = '**/api/v1/threads/update?bound=1';
  const saved = Promise.withResolvers<number | undefined>();
  const released = Promise.withResolvers<void>();
  let armed = true;

  function disarm() {
    if (!armed) return;
    armed = false;
    page.off('request', onNavigation);
    if (!page.isClosed()) return page.unroute(url, intercept);
  }
  function release() {
    saved.resolve(undefined); // Interrupted before the server replied.
    released.resolve(disarm());
    page.off('close', release).off('crash', release);
  }
  function onNavigation(request: PageRequest) {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) release();
  }
  async function intercept(route: Route) {
    const request = route.request();
    if (!armed || request.method() !== 'POST') return route.fallback();
    const { ids, set } = request.postDataJSON();
    if (ids?.length !== 1 || ids[0] !== id || set?.folder !== 'trash') return route.fallback();
    try {
      // Remove only this handler before fetching. Later writes must not wait for this reply.
      await disarm();
      const response = await route.fetch();
      saved.resolve(response.status());
      await released.promise;
      if (!page.isClosed()) await route.fulfill({ response });
    } finally {
      release();
    }
  }
  await page.route(url, intercept);
  page.on('close', release).on('crash', release).on('request', onNavigation);
  return {
    saved: saved.promise, released: released.promise, release,
    [Symbol.asyncDispose]() {
      release();
      return released.promise;
    },
  };
}

test('a second Delete completes after reload before releasing the first reply', oncePerLayout, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { items } = await service.listThreads({ view: 'inbox' });
  const id = items.find(item => item.subject === target)!.id;
  const otherId = items.find(item => item.subject === other)!.id;
  async function deleteResult(subject: string) {
    await page.getByRole('checkbox', { name: `Select ${subject}`, exact: true }).check();
    await page.getByRole('button', { name: 'Delete selected' }).click();
  }
  await page.goto('/');
  await using reply = await holdDeleteReply(page, id);
  let released = false;
  void reply.released.then(() => { released = true; });
  await page.getByRole('button', { name: `Star ${other}` }).click();
  await expect(page.getByRole('button', { name: `Unstar ${other}` })).toBeEnabled();
  await deleteResult(target);
  expect(await reply.saved).toBe(200);
  await expect(moved(page, 'Delete')).toHaveCount(0);
  await page.reload();
  await expect(row(page, other)).toHaveId(`open-${otherId}`);
  await expect(row(page, target)).toHaveCount(0);
  await deleteResult(other);
  await expect(moved(page, 'Delete')).toBeVisible();
  expect((await service.getThread(id)).thread.folders).toEqual(['trash']);
  expect((await service.getThread(otherId)).thread.folders).toEqual(['trash']);
  expect(released).toBe(false);
  reply.release();
});

test('an unused Delete hold settles on navigation, early exit and page close', oncePerLayout, async ({ page }) => {
  await using previous = await holdDeleteReply(page, 'unused');
  await page.goto('/');
  expect(await previous.saved).toBeUndefined();
  await previous.released;

  const unused = await holdDeleteReply(page, 'unused');
  await expect(async () => {
    await using reply = unused;
    throw new Error('interrupted before Delete');
  }).rejects.toThrow('interrupted before Delete');
  expect(await unused.saved).toBeUndefined();
  await unused.released;

  await using pending = await holdDeleteReply(page, 'unused');
  await page.close();
  expect(await pending.saved).toBeUndefined();
  await pending.released;
});

// All Mail excludes Spam and Trash. Include both to catch a move that predates the session check.
async function foldersById(service: ReturnType<typeof serviceAt>, mailboxId: string) {
  expect((await service.getSession()).mailbox?.id).toBe(mailboxId);
  const folders: Record<string, Folder[]> = {};
  for (const view of ['all', 'spam', 'trash'] as const) {
    const { items, nextCursor } = await service.listThreads({ view });
    expect(nextCursor).toBeNull();
    for (const item of items) folders[item.id] = item.folders;
  }
  return folders;
}

for (const outcome of ['cancelled', 'in the second mailbox', 'after switching back'] as const) test(
  outcome === 'cancelled' ? 'a bulk Delete retry stops when it finds another mailbox' : `a saved bulk Delete retry replies ${outcome}`,
  oncePerLayout, async ({ page, origins }) => {
  const saved = outcome !== 'cancelled';
  const first = await refuseNextResult(page, origins.appOrigin, 'Delete', 'read', 'answered', true);
  const { service, mailbox, second, id, otherId, extra } = first;
  // Give the second mailbox a same-subject conversation outside Inbox before retrying.
  await first.assignSecond();
  const delivery = await page.request.post('/__fixture/deliver-second');
  expect(delivery.status()).toBe(200);
  const { threadId }: { threadId: string } = await delivery.json();
  expect([id, otherId, extra!.id]).not.toContain(threadId);
  await service.updateThreads({ ids: [threadId], set: { folder: 'archive' } });
  const archived = { [threadId]: ['archive'] };
  expect(await foldersById(service, second.id)).toEqual(archived);

  await first.returnSecond();
  await first.giveBack();
  const original = await foldersById(service, mailbox.id);
  expect(original).not.toHaveProperty(threadId);
  expect(original).toMatchObject({ [id]: ['inbox'], [otherId]: ['inbox'], [extra!.id]: ['archive'] });
  first.confirm();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await requestsToStop(page);
  await using reply = saved ? await holdDeleteReply(page, id) : null;
  const retry = reply ?? await holdNext(page, '**/api/v1/session');
  await moveFromResults(page, 'Delete');
  if ('saved' in retry) expect(await retry.saved).toBe(200);
  else await retry.reached;
  const expected = { ...original, [id]: [saved ? 'trash' : 'inbox'] };
  expect(await foldersById(service, mailbox.id)).toEqual(expected);

  await first.giveAway();
  await first.assignSecond();
  const state = await first.mailboxState();
  expect(await foldersById(service, second.id)).toEqual(archived);
  // Opening a different result checks the mailbox while the successful write is still pending.
  if (saved) await row(page, other).click();
  else retry.release();
  await expect(page.getByText('No conversations here.')).toBeVisible();
  await first.finishFirst();

  async function releaseReply() {
    const finished = page.waitForResponse('**/api/v1/threads/update?bound=1');
    retry.release();
    expect((await finished).status()).toBe(200);
    await requestsToStop(page);
  }
  async function expectNoNotice() {
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
    await expect(page.getByRole('searchbox')).toHaveValue('');
    await expectWarnings(page);
    await expect(moved(page, 'Delete')).toHaveCount(0);
  }
  if (outcome === 'in the second mailbox') await releaseReply();
  expect(await first.mailboxState()).toBe(state);

  // Revisit both mailboxes after switching back to catch any replay on focus.
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  for (const repeat of [false, true]) {
    if (repeat) {
      await first.giveAway();
      await first.assignSecond();
      await focus();
      await expect(page.getByText('No conversations here.')).toBeVisible();
    }
    await expectNoNotice();
    expect(await foldersById(service, second.id)).toEqual(archived);

    await first.returnSecond();
    await first.giveBack();
    await focus();
    await expect(row(page, other)).toHaveId(`open-${otherId}`);
    if (!repeat && outcome === 'after switching back') await releaseReply();
    if (saved) await expect(row(page, target)).toHaveCount(0);
    else await expect(row(page, target)).toHaveId(`open-${id}`);
    await expectNoNotice();
    expect(await foldersById(service, mailbox.id)).toEqual(expected);
  }
  expect(first.moves).toEqual(saved ? [{ ids: [id], folder: 'trash' }] : []);
  expect(await first.folders()).toEqual([saved ? 'trash' : 'inbox']);
  expect(await first.extraFolders()).toEqual(extra!.folders);
});

for (const held of ['read', 'write'] as const) test(
  `a bulk Delete keeps the ${held === 'read' ? 'cancellation' : 'failure'} when a retry of just one result replies late`, oncePerLayout, async ({ page, origins }) => {
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  const { id, otherId, moves, giveBack, confirm, finishFirst, folders, extraFolders, extra } = await refuseNextResult(
    page, origins.appOrigin, 'Delete', held, held === 'read' ? 'answered' : 'never sent', true);
  const remaining = { [other]: otherId, 'Long plain message': extra!.id };
  const original = { [target]: id, ...remaining };
  await giveBack();
  // Save the retry, but keep its reply from Mail until the original Delete ends.
  await using reply = await holdDeleteReply(page, id);
  confirm();
  await moveFromResults(page, 'Delete', original);
  expect(await reply.saved).toBe(200);
  await expectResults(page, original);
  await finishFirst();
  // A failed write waits for the retry to settle before reporting its warning.
  if (held === 'read') await expectWarnings(page, cancelled('Delete'));
  else await expectWarnings(page);
  await expect(moved(page, 'Delete')).toHaveCount(0);
  await expectResults(page, original);

  // Keep the first mismatch even if another render restores the warning before the next assertion.
  const warning = held === 'read' ? cancelled('Delete') : 'Failed to fetch';
  const stopWatching = await page.evaluateHandle(({ expected, visible }) => {
    let mismatch: string[] | undefined;
    function check() {
      const warnings = Array.from(document.querySelectorAll<HTMLElement>('[role="alert"]'), alert =>
        alert.checkVisibility({ visibilityProperty: true }) ? alert.innerText : '<hidden>');
      // A failure appears only once the retry finishes. A cancellation is already visible.
      if (!visible && warnings.length === 0) return;
      visible = true;
      if (warnings.length !== 1 || warnings[0] !== expected) mismatch ??= warnings;
    }
    const observer = new MutationObserver(check);
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    check();
    return () => {
      observer.disconnect();
      return mismatch;
    };
  }, { expected: warning, visible: held === 'read' });
  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  reply.release();
  await expect(moved(page, 'Delete')).toBeVisible();
  await expect(page.locator('button.open-mail')).toHaveCount(2);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  // The retry's refresh must not dismiss the warning for the other result on a timer.
  const alerts = page.getByRole('alert');
  expect(await alerts.allInnerTexts()).toEqual([warning]);
  await page.clock.runFor(1_000);
  expect(await alerts.allInnerTexts()).toEqual([warning]);
  await page.clock.resume();
  await expectWarnings(page, warning);
  expect(await stopWatching.evaluate(stop => stop())).toBeUndefined();
  await expectResults(page, remaining);
  const retry = { ids: [id], folder: 'trash' };
  expect(moves).toEqual(held === 'read' ? [retry] : [{ ids: [id, extra!.id], folder: 'trash' }, retry]);
  expect(await folders()).toEqual(['trash']);
  expect(await extraFolders()).toEqual(extra!.folders);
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
  await expectWarnings(page, 'Failed to fetch');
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
  await expect(page.getByText(cancelled('Delete'), { exact: true })).toBeVisible();
  if (order === 'after') await finishFirst();
  expect(await folders()).toEqual(['trash']);
  await expectWarnings(page, cancelled('Delete'), 'Failed to fetch');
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
  await expectWarnings(page, cancelled('Delete'));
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
  await expect(page.getByText('Conversation unavailable', { exact: true })).toBeVisible();
  await requestsToStop(page);
  await expectWarnings(page, 'Conversation unavailable', results === 'stay' ? cancelled('Delete') : 'Failed to fetch');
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
