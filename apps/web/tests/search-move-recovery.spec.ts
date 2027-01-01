import { setTimeout as delay } from 'node:timers/promises';
import { createHttpMailService, type Folder } from '@riaklo/mail-contract';
import type { Page, Request as PageRequest } from '@playwright/test';
import { holdDeleteReply } from './fixtures/hold-delete-reply';
import { expect, test } from './fixtures/mail';

// The order of requests does not depend on the colour scheme.
const oncePerLayout = { tag: '@once-per-layout' };
const target = 'Floor plan revisions';
const other = 'Project schedule';
const destinations = { Archive: 'Archive', Delete: 'Trash' } as const;
type Action = keyof typeof destinations;

const row = (page: Page, subject: string) => page.locator('button.open-mail').filter({ hasText: subject });
const openById = (page: Page, id: string) => page.locator(`button.open-mail[id="open-${id}"]`);
const checkboxFor = (page: Page, id: string) => page.getByRole('listitem')
  .filter({ has: openById(page, id) }).getByRole('checkbox');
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

type WarningPage = typeof window & { stopWatchingWarning: () => string[] | undefined };

async function watchWarning(page: Page, expected: string) {
  // Register before the clock's context scripts so the sampling follows real paints.
  await page.context().addInitScript(expected => {
    if (window !== window.top) return;
    const requestFrame = window.requestAnimationFrame.bind(window);
    const cancelFrame = window.cancelAnimationFrame.bind(window);
    let frame: number | undefined;
    let seen = false;
    let mismatch: string[] | undefined;
    function checkFrame() {
      check();
      frame = requestFrame(checkFrame);
    }
    function check() {
      const warnings = Array.from(document.querySelectorAll<HTMLElement>('[role="alert"]'), alert =>
        alert.checkVisibility({ checkOpacity: true, visibilityProperty: true }) ? alert.innerText : '<hidden>');
      // The cancellation and failure can first render at different points in the retry.
      if (!seen) {
        if (warnings.length === 0) return;
        seen = true;
        // Stylesheet and animation changes can hide a warning without a DOM mutation.
        frame = requestFrame(checkFrame);
      }
      if (warnings.length !== 1 || warnings[0] !== expected) mismatch ??= warnings;
    }
    const observer = new MutationObserver(check);
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    check();
    (window as WarningPage).stopWatchingWarning = () => {
      check();
      observer.disconnect();
      if (frame !== undefined) cancelFrame(frame);
      return mismatch;
    };
  }, expected);
  return () => page.evaluate(() => (window as WarningPage).stopWatchingWarning());
}

function serviceAt(origin: string) {
  return createHttpMailService({ baseUrl: `${origin}/api/v1`, fetch: (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'GET') request.headers.set('Origin', origin);
    return fetch(request);
  } });
}

function trackMailRequests(page: Page) {
  const pending = new Set<PageRequest>();
  let requestEvents = 0;
  page.on('request', request => {
    if (!new URL(request.url()).pathname.startsWith('/api/v1/')) return;
    pending.add(request);
    requestEvents++;
  });
  const finished = (request: PageRequest) => { if (pending.delete(request)) requestEvents++; };
  page.on('requestfinished', finished).on('requestfailed', finished);

  return async (...held: (PageRequest | undefined)[]) => {
    await expect.poll(async () => {
      // Give Mail a render to handle completed replies and start any follow-up reads.
      const beforePaint = requestEvents;
      const ready = await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return document.querySelector('#mail-content')?.getAttribute('aria-busy') === 'false';
      });
      return {
        ready: ready && beforePaint === requestEvents,
        pending: [...pending].filter(request => !held.includes(request)).map(request => request.url()),
      };
    }, { timeout: 8_000 }).toEqual({ ready: true, pending: [] });
  };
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

async function deliverSameSubject(page: Page, service: ReturnType<typeof serviceAt>, id: string) {
  const delivery = await page.request.post('/__fixture/deliver-same-subject');
  expect(delivery.status()).toBe(200);
  const { threadId }: { threadId: string } = await delivery.json();
  expect(threadId).not.toBe(id);
  await service.updateThreads({ ids: [threadId], set: { folder: 'archive' } });
  const { thread } = await service.getThread(threadId);
  expect(thread.subject).toBe(target);
  expect(thread.folders).toEqual(['archive']);
  return thread;
}

for (const end of ['answered', 'never sent'] as const) test(`mail readiness waits for a delayed focus check that is ${end}`, oncePerLayout, async ({ page }) => {
  const waitForMail = trackMailRequests(page);
  await page.goto('/');
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false', { timeout: 8_000 });
  await expect(row(page, target)).toBeVisible();
  const session = await holdNext(page, '**/api/v1/session', end);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const request = await session.reached;
  let completed = false;
  const isHeld = (candidate: PageRequest) => candidate === request;
  const finished = (end === 'answered' ? page.waitForEvent('requestfinished', isHeld) : page.waitForEvent('requestfailed', isHeld))
    .then(() => { completed = true; });
  // Keep the response pending beyond the old idle check's quiet period.
  const released = delay(2_500).then(() => session.release());
  try {
    await waitForMail();
    expect(completed).toBe(true);
  } finally {
    session.release();
    await released;
    await finished;
  }
});
test('mail readiness excludes only the held request when two checks share a URL', oncePerLayout, async ({ page }) => {
  const waitForMail = trackMailRequests(page);
  await page.route('**/__mail-readiness', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><main id="mail-content" aria-busy="false"></main>',
  }));
  await page.goto('/__mail-readiness');
  const startCheck = () => page.evaluate(() => { void fetch('/api/v1/session').catch(() => {}); });
  const held = await holdNext(page, '**/api/v1/session', 'never sent');
  await startCheck();
  const first = await held.reached;
  const next = await holdNext(page, '**/api/v1/session', 'never sent');
  await startCheck();
  const second = await next.reached;
  let completed = false;
  const ended = page.waitForEvent('requestfailed', request => request === second)
    .then(() => { completed = true; });
  const release = delay(3_000, undefined, { ref: false }).then(() => next.release());
  try {
    await waitForMail(first);
    expect(completed).toBe(true);
  } finally {
    held.release();
    next.release();
    await ended;
    await release;
  }
});

/** Holds a move while its conversation is read again or while it is sent, and has another result refused meanwhile. */
async function refuseNextResult(
  page: Page, origin: string, action: Action, held: 'read' | 'write' = 'read', end: End = 'answered', bulk = false,
) {
  const waitForMail = trackMailRequests(page);
  const service = serviceAt(origin);
  const session = await service.getSession();
  const mailbox = session.mailbox!;
  const nextOwner = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
  const second = (await service.listMailboxes({})).items.find(box => box.primaryAddress === 'member@example.com')!;
  const { items } = await service.listThreads({ view: 'inbox' });
  const idOf = (subject: string) => items.find(item => item.subject === subject)!.id;
  const [id, otherId] = [idOf(target), idOf(other)];
  const extra = bulk ? await deliverSameSubject(page, service, id) : undefined;
  const query = 'from:mira@example.net';
  const results = extra ? Object.fromEntries((await service.listThreads({ view: 'all', q: query })).items
    .map(item => [item.id, item.subject])) : undefined;
  await service.updateThreads({ ids: extra ? [id, otherId, extra.id] : [id, otherId], set: { unread: false } });
  const moves: { ids: string[]; folder: Folder }[] = [];
  page.on('request', request => {
    if (!request.url().includes('/api/v1/threads/update')) return;
    const { ids, set } = request.postDataJSON();
    if (set.folder) moves.push({ ids, folder: set.folder });
  });

  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill(query);
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(extra ? 4 : 3);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  if (extra) {
    for (const threadId of [id, extra.id]) await checkboxFor(page, threadId).check();
  } else {
    await row(page, target).click();
    await expect(page.getByRole('heading', { name: target })).toBeVisible();
  }
  await waitForMail();

  // A change elsewhere makes a move in an open conversation read it again.
  if (held === 'read' && !extra) await service.updateThreads({ ids: [otherId], set: { starred: true } });
  const heldPath = held === 'write' ? '/api/v1/threads/update?bound=1'
    : extra ? '/api/v1/session' : `/api/v1/threads/${id}?bound=1`;
  const first = await holdNext(page, `**${heldPath}`, end);
  await page.getByRole('button', { name: extra ? `${action} selected` : action, exact: true }).click();
  const firstRequest = await first.reached;
  const waitForOtherMail = () => waitForMail(firstRequest);
  if (!extra) await page.getByRole('button', { name: 'Back to list' }).click();
  await expect(row(page, other)).toBeEnabled();
  await waitForOtherMail();
  const opening = await holdNext(page, `**/api/v1/threads/${otherId}?bound=1`);
  await row(page, other).click();
  await opening.reached;
  const confirmation = await holdNext(page, '**/api/v1/session');
  const giveAway = () => service.updateMailbox(mailbox.id, { ownerUserId: nextOwner.id });
  await giveAway();
  opening.release();
  const confirmationRequest = await confirmation.reached;
  await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toBeVisible();
  let confirming = false;

  return {
    id, otherId, moves, extra, results, service, mailbox, second, giveAway, waitForMail, waitForOtherMail,
    confirm() {
      confirming = true;
      confirmation.release();
    },
    mailboxState: async () => (await service.getSession()).state,
    extraFolders: async () => extra && (await service.getThread(extra.id)).thread.folders,
    folders: async () => (await service.getThread(id)).thread.folders,
    giveBack: () => service.updateMailbox(mailbox.id, { ownerUserId: session.user.id }),
    assignSecond: () => service.updateMailbox(second.id, { ownerUserId: session.user.id }),
    returnSecond: () => service.updateMailbox(second.id, { ownerUserId: second.ownerUserId }),
    async finishFirst(held?: PageRequest) {
      const isFirst = (request: PageRequest) => request === firstRequest;
      const ended = end === 'answered' ? page.waitForEvent('requestfinished', isFirst) : page.waitForEvent('requestfailed', isFirst);
      first.release();
      await ended;
      await waitForMail(held, confirming ? undefined : confirmationRequest);
    },
  };
}

async function expectResults(page: Page, subjectsById: Record<string, string>) {
  await expect(page.locator('button.open-mail')).toHaveCount(Object.keys(subjectsById).length);
  for (const [id, subject] of Object.entries(subjectsById)) {
    const label = openById(page, id).locator('.subject');
    await expect(label).toBeVisible();
    await expect(label).toHaveText(subject);
  }
}

async function moveFromResults(
  page: Page, action: Action, id: string, waitForOtherMail: () => Promise<void>, subjectsById?: Record<string, string>,
) {
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await waitForOtherMail();
  await page.getByRole('button', { name: 'Back to list' }).click();
  if (subjectsById) await expectResults(page, subjectsById);
  await checkboxFor(page, id).check();
  await page.getByRole('button', { name: `${action} selected` }).click();
}

for (const action of ['Archive', 'Delete'] as const) test(`${action} cancelled before Mail confirms the same mailbox again is reported once`, oncePerLayout, async ({ page, origins }) => {
  const { moves, folders, giveBack, confirm, finishFirst, waitForMail } = await refuseNextResult(page, origins.appOrigin, action);
  await giveBack();
  await finishFirst();
  await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  confirm();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await expectWarnings(page, cancelled(action));
  await waitForMail();
  await expectWarnings(page, cancelled(action));
  await expect(moved(page, action)).toHaveCount(0);
  expect(moves).toEqual([]);
  await page.reload();
  await expect(row(page, target)).toBeVisible();
  expect(await folders()).toEqual(['inbox']);
});

for (const order of ['after the retry finishes', 'while the retry is sent'] as const) test(`a retried Delete is the only outcome when the first one is cancelled ${order}`, oncePerLayout, async ({ page, origins }) => {
  const { id, moves, folders, giveBack, confirm, finishFirst, waitForMail, waitForOtherMail } = await refuseNextResult(page, origins.appOrigin, 'Delete');
  await giveBack();
  const write = await holdNext(page, '**/api/v1/threads/update?bound=1');
  confirm();
  await moveFromResults(page, 'Delete', id, waitForOtherMail);
  const retryRequest = await write.reached;
  if (order === 'while the retry is sent') await finishFirst(retryRequest);
  write.release();
  await expect(moved(page, 'Delete')).toBeVisible();
  if (order === 'after the retry finishes') await finishFirst();
  await waitForMail();
  await expect(moved(page, 'Delete')).toBeVisible();
  await expectWarnings(page);
  expect(moves).toEqual([{ ids: [id], folder: 'trash' }]);
  await page.reload();
  await expect(row(page, other)).toBeVisible();
  await expect(row(page, target)).toHaveCount(0);
  expect(await folders()).toEqual(['trash']);
});

for (const order of ['after the retry finishes', 'while the retry is sent'] as const) test(`a retried Delete is the only outcome when the first one fails ${order}`, oncePerLayout, async ({ page, origins }) => {
  const { id, moves, folders, giveBack, confirm, finishFirst, waitForMail, waitForOtherMail } = await refuseNextResult(
    page, origins.appOrigin, 'Delete', 'write', 'never sent');
  await giveBack();
  const write = await holdNext(page, '**/api/v1/threads/update?bound=1');
  confirm();
  await moveFromResults(page, 'Delete', id, waitForOtherMail);
  const retryRequest = await write.reached;
  if (order === 'while the retry is sent') await finishFirst(retryRequest);
  write.release();
  await expect(moved(page, 'Delete')).toBeVisible();
  if (order === 'after the retry finishes') await finishFirst();
  await waitForMail();
  await expect(moved(page, 'Delete')).toBeVisible();
  await expectWarnings(page);
  // The first request failed before it reached the server.
  expect(moves).toEqual([{ ids: [id], folder: 'trash' }, { ids: [id], folder: 'trash' }]);
  expect(await folders()).toEqual(['trash']);
});

for (const held of ['read', 'write'] as const) test(`a bulk Delete keeps the ${held === 'read' ? 'cancelled' : 'failed'} warning after retrying just one result`, oncePerLayout, async ({ page, origins }) => {
  const { id, moves, giveBack, confirm, finishFirst, folders, extraFolders, extra, results, waitForOtherMail } = await refuseNextResult(
    page, origins.appOrigin, 'Delete', held, held === 'read' ? 'answered' : 'never sent', true);
  await giveBack();
  confirm();
  await moveFromResults(page, 'Delete', id, waitForOtherMail, results);
  await expect(moved(page, 'Delete')).toBeVisible();
  await finishFirst();
  await expectWarnings(page, held === 'read' ? cancelled('Delete') : 'Failed to fetch');
  const retry = { ids: [id], folder: 'trash' };
  expect(moves).toEqual(held === 'read' ? [retry] : [{ ids: [id, extra!.id], folder: 'trash' }, retry]);
  await expect(openById(page, extra!.id)).toBeVisible();
  await expect(openById(page, id)).toHaveCount(0);
  expect(await folders()).toEqual(['trash']);
  expect(await extraFolders()).toEqual(extra?.folders);
});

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
  void reply.released.finally(() => { released = true; }).catch(() => {});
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

for (const outcome of ['cancelled', 'in the second mailbox', 'after switching back', 'in the second mailbox (role control)'] as const) test(
  outcome === 'cancelled' ? 'a bulk Delete retry stops when it finds another mailbox' : `a saved bulk Delete retry replies ${outcome}`,
  oncePerLayout, async ({ page, origins }) => {
  const saved = outcome !== 'cancelled';
  const first = await refuseNextResult(page, origins.appOrigin, 'Delete', 'read', 'answered', true);
  const { service, mailbox, second, id, otherId, extra, waitForMail } = first;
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
  await first.waitForOtherMail();
  await using reply = saved ? await holdDeleteReply(page, id) : null;
  const retry = reply ?? await holdNext(page, '**/api/v1/session');
  await moveFromResults(page, 'Delete', id, first.waitForOtherMail, first.results);
  if ('saved' in retry) expect(await retry.saved).toBe(200);
  else await retry.reached;
  const expected = { ...original, [id]: [saved ? 'trash' : 'inbox'] };
  expect(await foldersById(service, mailbox.id)).toEqual(expected);

  await using alerts = await watchAlerts(page);
  await first.giveAway();
  await first.assignSecond();
  const state = await first.mailboxState();
  expect(await foldersById(service, second.id)).toEqual(archived);
  // Opening a different result checks the mailbox while the successful write is still pending.
  if (saved) await row(page, other).click();
  else retry.release();
  await expect(page.getByText('No conversations here.')).toBeVisible();
  await first.finishFirst(reply?.request);

  async function releaseReply() {
    const request = reply?.request;
    if (!reply || !request) throw new Error('No saved Delete reply to release.');
    reply.release();
    await waitForMail();
    expect((await request.response())?.status()).toBe(200);
    expect(request.failure()).toBeNull();
  }
  async function expectNoNotice() {
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
    await expect(page.getByRole('searchbox')).toHaveValue('');
    await expectWarnings(page);
    await expect(moved(page, 'Delete')).toHaveCount(0);
  }
  const roleControl = outcome === 'in the second mailbox (role control)';
  if (outcome === 'in the second mailbox' || roleControl) await releaseReply();
  expect(await first.mailboxState()).toBe(state);
  const transientWarning = cancelled('Delete');
  if (roleControl) {
    const notice = await page.evaluateHandle(text => {
      const notice = document.createElement('p');
      notice.textContent = text;
      document.body.append(notice);
      return notice;
    }, transientWarning);
    await notice.evaluate(async notice => {
      notice.setAttribute('role', 'alert');
      await new Promise(resolve => setTimeout(resolve, 214));
      notice.removeAttribute('role');
    });
    await expect(page.getByRole('alert')).toHaveCount(0);
    await notice.evaluate(notice => notice.remove());
    await notice.dispose();
  }

  // Revisit both mailboxes after switching back to catch any replay on focus.
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  for (const repeat of [false, true]) {
    if (repeat) {
      await first.giveAway();
      await first.assignSecond();
      await focus();
      await expect(page.getByText('No conversations here.')).toBeVisible();
      await waitForMail();
    }
    await expectNoNotice();
    expect(await foldersById(service, second.id)).toEqual(archived);

    await first.returnSecond();
    await first.giveBack();
    await focus();
    await expect(row(page, other)).toHaveId(`open-${otherId}`);
    await waitForMail(reply?.request);
    if (!repeat && outcome === 'after switching back') await releaseReply();
    if (saved) await expect(row(page, target)).toHaveCount(0);
    else await expect(row(page, target)).toHaveId(`open-${id}`);
    await expectNoNotice();
    expect(await foldersById(service, mailbox.id)).toEqual(expected);
  }
  expect(first.moves).toEqual(saved ? [{ ids: [id], folder: 'trash' }] : []);
  expect(await first.folders()).toEqual([saved ? 'trash' : 'inbox']);
  expect(await first.extraFolders()).toEqual(extra!.folders);
  expect(await alerts.read()).toEqual(roleControl ? [transientWarning] : []);
});

for (const phase of ['before', 'during'] as const) test(
  `warning observation records a 214 ms removal ${phase} a retry`, oncePerLayout, async ({ page }) => {
  const warning = cancelled('Delete');
  const stopWatching = await watchWarning(page, warning);
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  await page.route('**/__warning-observation', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('/__warning-observation');
  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  await page.evaluate(warning => {
    const alert = document.createElement('p');
    alert.setAttribute('role', 'alert');
    alert.textContent = warning;
    document.body.append(alert);
  }, warning);
  const alert = page.getByRole('alert');
  await expect(alert).toHaveText(warning);

  async function removeWarning() {
    await alert.evaluate(element => {
      const marker = document.createComment('warning position');
      element.replaceWith(marker);
      setTimeout(() => marker.replaceWith(element), 214);
    });
    await page.clock.runFor(213);
    await expect(alert).toHaveCount(0);
    await page.clock.runFor(1);
    await expect(alert).toHaveText(warning);
  }
  await page.route('**/__warning-observation/retry', async route => {
    if (phase === 'during') await removeWarning();
    await route.fulfill({ status: 204 });
  });
  if (phase === 'before') await removeWarning();
  expect(await page.evaluate(async () => (await fetch('/__warning-observation/retry')).status)).toBe(204);
  expect(await stopWatching()).toEqual([]);
});

test('warning observation records a 214 ms CSS-only interruption', oncePerLayout, async ({ page }) => {
  const warning = cancelled('Delete');
  const stopWatching = await watchWarning(page, warning);
  await page.route('**/__warning-observation', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><style></style><section></section>',
  }));
  await page.goto('/__warning-observation');
  const alert = page.getByRole('alert');
  await page.evaluate(warning => {
    const element = document.createElement('p');
    element.setAttribute('role', 'alert');
    element.textContent = warning;
    document.querySelector('section')!.append(element);
  }, warning);
  const visibility = await alert.evaluate(async element => {
    const isVisible = () => element.checkVisibility({ checkOpacity: true });
    const sheet = document.styleSheets[0];
    const rule = sheet.insertRule('section { opacity: 0 }');
    const during = isVisible();
    await new Promise(resolve => setTimeout(resolve, 214));
    sheet.deleteRule(rule);
    return [during, isVisible()];
  });
  expect(visibility).toEqual([false, true]);
  expect(await stopWatching()).toEqual(['<hidden>']);
});

for (const opacity of [0, 1]) test(
  `warning observation checks a CSS animation at opacity ${opacity} while the clock is paused`, oncePerLayout, async ({ page }) => {
  const warning = cancelled('Delete');
  const stopWatching = await watchWarning(page, warning);
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  await page.route('**/__warning-observation', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><style></style><section><p role="alert">${warning}</p></section>`,
  }));
  await page.goto('/__warning-observation');
  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  const samples = await page.locator('section').evaluate(async (section, opacity) => {
    const readOpacity = () => Number(getComputedStyle(section).opacity);
    const before = readOpacity();
    const sheet = document.styleSheets[0];
    sheet.insertRule(`@keyframes warning-opacity { from, to { opacity: ${opacity} } }`);
    const started = new Promise<number>(resolve =>
      section.addEventListener('animationstart', () => resolve(readOpacity()), { once: true }));
    sheet.insertRule('section { animation: warning-opacity 214ms }');
    const finished = section.getAnimations()[0].finished;
    const during = await started;
    await finished;
    return [before, during, readOpacity()];
  }, opacity);
  expect(samples).toEqual([1, opacity, 1]);
  expect(await stopWatching()).toEqual(opacity === 0 ? ['<hidden>'] : undefined);
});

const warningInterruptions = [undefined, 'alert opacity', 'parent opacity', 'removal'] as const;
for (const held of ['read', 'write'] as const) for (const interruption of warningInterruptions) test(
  `a bulk Delete keeps the ${held === 'read' ? 'cancellation' : 'failure'} when a retry of just one result replies late${interruption ? ` (${interruption} control)` : ''}`, oncePerLayout, async ({ page, origins }) => {
  const warning = held === 'read' ? cancelled('Delete') : 'Failed to fetch';
  const stopWatching = await watchWarning(page, warning);
  await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
  const { id, otherId, moves, giveBack, confirm, finishFirst, service, mailbox, extra, results, waitForOtherMail } = await refuseNextResult(
    page, origins.appOrigin, 'Delete', held, held === 'read' ? 'answered' : 'never sent', true);
  const original = results!;
  const remaining = { ...original };
  delete remaining[id];
  await giveBack();
  const originalFolders = await foldersById(service, mailbox.id);
  expect(originalFolders).toMatchObject({ [id]: ['inbox'], [otherId]: ['inbox'], [extra!.id]: ['archive'] });
  // Save the retry, but keep its reply from Mail until the original Delete ends.
  await using reply = await holdDeleteReply(page, id);
  confirm();
  await moveFromResults(page, 'Delete', id, waitForOtherMail, original);
  const retry = { ids: [id], folder: 'trash' };
  await expect.poll(() => moves.at(-1)).toEqual(retry);
  expect(await reply.saved).toBe(200);
  await expectResults(page, original);
  await finishFirst(reply.request);
  // A failed write waits for the retry to settle before reporting its warning.
  if (held === 'read') await expectWarnings(page, warning);
  else await expectWarnings(page);
  await expect(moved(page, 'Delete')).toHaveCount(0);
  await expectResults(page, original);

  await page.clock.pauseAt(new Date('2030-01-01T00:01:00Z'));
  reply.release();
  await expect(moved(page, 'Delete')).toBeVisible();
  await expect(page.locator('button.open-mail')).toHaveCount(Object.keys(remaining).length);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  // The retry's refresh must not dismiss the warning for the other result on a timer.
  const alerts = page.getByRole('alert');
  expect(await alerts.allInnerTexts()).toEqual([warning]);
  if (interruption) await alerts.evaluate((alert, interruption) => {
    if (interruption === 'removal') {
      const marker = document.createComment('warning position');
      alert.replaceWith(marker);
      setTimeout(() => marker.replaceWith(alert), 500);
    } else {
      const element = interruption === 'alert opacity' ? alert : alert.parentElement!;
      const style = element.getAttribute('style');
      element.style.opacity = '0';
      setTimeout(() => {
        if (style === null) element.removeAttribute('style');
        else element.setAttribute('style', style);
      }, 500);
    }
  }, interruption);
  await page.clock.runFor(1_000);
  expect(await alerts.allInnerTexts()).toEqual([warning]);
  await page.clock.resume();
  await expectWarnings(page, warning);
  await expectResults(page, remaining);
  expect(moves).toEqual(held === 'read' ? [retry] : [{ ids: [id, extra!.id], folder: 'trash' }, retry]);
  expect(await foldersById(service, mailbox.id)).toEqual({ ...originalFolders, [id]: ['trash'] });
  const mismatch = await stopWatching();
  if (interruption === 'removal') expect(mismatch).toEqual([]);
  else if (interruption) expect(mismatch).toEqual(['<hidden>']);
  else expect(mismatch).toBeUndefined();
});

test('a Delete that may arrive after a newer Archive keeps its warning', oncePerLayout, async ({ page, origins }) => {
  const { id, folders, giveBack, confirm, finishFirst, waitForOtherMail } = await refuseNextResult(
    page, origins.appOrigin, 'Delete', 'write', 'reply lost');
  await giveBack();
  confirm();
  await moveFromResults(page, 'Archive', id, waitForOtherMail);
  await expect(moved(page, 'Archive')).toBeVisible();
  expect(await folders()).toEqual(['archive']);
  await finishFirst();
  expect(await folders()).toEqual(['trash']);
  await expectWarnings(page, 'Failed to fetch');
});

for (const order of ['after', 'before'] as const) test(`a Delete that may have arrived ${order} its retry is cancelled keeps its warning`, oncePerLayout, async ({ page, origins }) => {
  const { id, folders, giveBack, confirm, finishFirst, waitForOtherMail } = await refuseNextResult(
    page, origins.appOrigin, 'Delete', 'write', 'reply lost');
  await giveBack();
  confirm();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await waitForOtherMail();
  const check = await holdNext(page, '**/api/v1/session');
  await moveFromResults(page, 'Delete', id, waitForOtherMail);
  const retryRequest = await check.reached;
  await row(page, other).click();
  if (order === 'before') await finishFirst(retryRequest);
  check.release();
  await expect(page.getByText(cancelled('Delete'), { exact: true })).toBeVisible();
  if (order === 'after') await finishFirst();
  expect(await folders()).toEqual(['trash']);
  await expectWarnings(page, cancelled('Delete'), 'Failed to fetch');
});

test('an Archive refused because of a newer Delete stays out of its outcome', oncePerLayout, async ({ page, origins }) => {
  const { id, moves, folders, giveBack, confirm, finishFirst, waitForOtherMail } = await refuseNextResult(
    page, origins.appOrigin, 'Archive', 'write');
  await giveBack();
  confirm();
  await moveFromResults(page, 'Delete', id, waitForOtherMail);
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
  const { otherId, moves, folders, giveBack, confirm, finishFirst, waitForOtherMail } = await refuseNextResult(page, origins.appOrigin, 'Delete');
  await giveBack();
  confirm();
  await expect(page.getByRole('heading', { name: other })).toBeVisible();
  await waitForOtherMail();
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
  const { otherId, giveBack, confirm, finishFirst, waitForMail } = await refuseNextResult(page, origins.appOrigin, 'Delete', held, end);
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
  await waitForMail();
  await expectWarnings(page, 'Conversation unavailable', results === 'stay' ? cancelled('Delete') : 'Failed to fetch');
  await expect(page.locator('button.open-mail')).toHaveCount(results === 'stay' ? 3 : 0);
  await expect(page.getByText('Refresh mail to try the search again.')).toHaveCount(results === 'stay' ? 0 : 1);
});

async function watchAlerts(page: Page) {
  const observation = await page.evaluateHandle(() => {
    const seen: (string | null)[] = [];
    const observer = new MutationObserver(() => {
      if (seen.length) return;
      const alert = document.querySelector('[role="alert"]');
      if (alert) seen.push(alert.textContent);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributeFilter: ['role'] });
    return { observer, seen };
  });
  return {
    read: () => observation.evaluate(({ seen }) => seen),
    async [Symbol.asyncDispose]() {
      try {
        if (!page.isClosed()) await observation.evaluate(({ observer }) => observer.disconnect());
      } finally {
        await observation.dispose();
      }
    },
  };
}

for (const order of ['before', 'after'] as const) test(`a move cancelled ${order} Mail finds another mailbox is never reported there`, oncePerLayout, async ({ page, origins }) => {
  const { moves, folders, giveBack, assignSecond, returnSecond, confirm, finishFirst, waitForMail } = await refuseNextResult(
    page, origins.appOrigin, 'Delete');
  await using alerts = await watchAlerts(page);
  await assignSecond();
  if (order === 'before') await finishFirst();
  confirm();
  await expect(page.getByText('No conversations here.')).toBeVisible();
  if (order === 'after') await finishFirst();
  await waitForMail();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await expect(page.getByRole('searchbox')).toHaveValue('');
  expect(await alerts.read()).toEqual([]);
  expect(moves).toEqual([]);
  await returnSecond();
  await giveBack();
  expect(await folders()).toEqual(['inbox']);
});
