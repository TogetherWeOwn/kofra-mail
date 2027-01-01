import AxeBuilder from '@axe-core/playwright';
import { createHttpMailService, mailboxContext, type DraftInput, type ViewList } from '@riaklo/mail-contract';
import type { Browser, Page, Request, Route } from '@playwright/test';
import { expect, test } from './fixtures/mail';

function serviceAt(origin: string) {
  return createHttpMailService({ baseUrl: `${origin}/api/v1`, fetch: (input, init) => {
    const request = new globalThis.Request(input, init);
    if (request.method !== 'GET') request.headers.set('Origin', origin);
    return fetch(request);
  } });
}

const planRow = /^Mira Chen.*Floor plan revisions/;

// When a page's last route is used up, Playwright turns interception off and can lose
// the event of a request sent at that moment. A route that stays keeps it on.
async function keepStarRequestsVisible(page: Page) {
  await page.route('**/api/v1/threads/update?*', route => route.fallback());
}

async function expireSession(page: Page) {
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await page.route('**/api/v1/session', (route) => route.fulfill({ status: 401, json: {
    type: 'urn:kofra-mail:problem:unauthenticated', title: 'Mail session expired', status: 401, code: 'unauthenticated',
  } }), { times: 1 });
  const rejected = page.waitForResponse((response) => response.url().endsWith('/api/v1/session') && response.status() === 401);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await rejected;
  await expect(page.getByRole('dialog', { name: 'New message' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeDisabled();
}

async function openSavedDraft(page: Page, subject: string) {
  await expect(page.getByRole('searchbox')).toBeEnabled();
  const drafts = page.getByRole('button', { name: 'Drafts', exact: true });
  if (!(await drafts.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await drafts.click();
  await page.getByRole('button', { name: `Open draft ${subject}`, exact: true }).click();
  return page.getByRole('dialog', { name: 'New message' });
}

async function existingReply(service: ReturnType<typeof serviceAt>) {
  const session = await service.getSession();
  const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
  const detail = await service.getThread(plan.id);
  const input: DraftInput = {
    from: session.mailbox!.primaryAddress, to: [{ email: 'initial@example.com' }],
    cc: [{ email: 'initial-cc@example.com' }], bcc: [{ email: 'initial-bcc@example.com' }],
    subject: 'Saved reply', body: 'Original body', attachments: [], inReplyTo: detail.messages[0].id,
  };
  return { input, saved: await service.createDraft(input, { idempotencyKey: crypto.randomUUID() }) };
}

test('reads the HTTP session before listing threads', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
  await service.updateThreads({ ids: [plan.id], set: { unread: false } });
  const detailPath = `/api/v1/threads/${plan.id}`;
  const staleDetail = await service.getThread(plan.id);
  const actualViews = await service.listViews();
  const staleViews = { ...actualViews, state: 'stale-count-snapshot', items: actualViews.items.map((item) =>
    item.view === 'inbox' ? { ...item, unreadThreads: 99 } : item), };
  await page.route(`**${detailPath}?bound=1`, (route) => route.fulfill({ json: { ...staleDetail, state: 'stale-thread-snapshot' } }), { times: 1 });
  await page.route('**/api/v1/views?bound=1', (route) => route.fulfill({ json: staleViews }), { times: 1 });
  const operations: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/v1/')) operations.push(path);
  });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeEnabled();
  expect(operations[0]).toBe('/api/v1/session');
  expect(operations).toContain('/api/v1/threads');
  await expect(page.locator('#count-inbox')).toHaveText('99 unread');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
  const refresh = page.waitForResponse((response) => new URL(response.url()).pathname === detailPath);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect((await refresh).ok()).toBe(true);
  await expect(page.locator('#count-inbox')).toHaveText('1 unread');
  expect(operations.filter((path) => path === '/api/v1/threads')).toHaveLength(1);
  await page.getByRole('button', { name: 'Back to list' }).click();
  const query = 'after:2026-11-22';
  const request = page.waitForRequest((request) => new URL(request.url()).searchParams.get('q') === query);
  await page.getByRole('searchbox').fill(query);
  await page.getByRole('searchbox').press('Enter');
  expect(new URL((await request).url()).searchParams.get('tz'))
    .toBe(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone));

  await page.getByRole('button', { name: planRow }).click();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
  await page.route('**/api/v1/session', (route) => route.fulfill({ status: 401, json: {
    type: 'urn:kofra-mail:problem:unauthenticated', title: 'Mail session expired', status: 401, code: 'unauthenticated',
  } }), { times: 1 });
  const ended = page.waitForResponse((response) => response.url().endsWith('/api/v1/session') && response.status() === 401);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect((await ended).status()).toBe(401);
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Mail unavailable' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeDisabled();
  await expect(page.getByRole('searchbox')).toBeDisabled();
});

for (const noticed of ['on returning to the page', 'on opening a message']) test(`leads back to sign-in when the Access session has ended, noticed ${noticed}`, async ({ page }) => {
  await page.goto('/');
  const plan = page.getByRole('button', { name: planRow });
  await expect(plan).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  // Access answers every request without a session with a redirect to its sign-in page, on another origin.
  await page.route('**/api/v1/**', (route) => route.fulfill({ status: 302, headers: { location: 'https://team.example.net/cdn-cgi/access/login/mail' } }));
  if (noticed === 'on opening a message') await plan.click();
  else await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: 'Mail unavailable' })).toBeVisible();
  await expect(plan).toHaveCount(0);
  // Only loading the page reaches the sign-in page.
  const signIn = page.waitForRequest((request) => request.isNavigationRequest(), { timeout: 5_000 });
  await page.getByRole('button', { name: 'Try again' }).click();
  await signIn;
  await expect(page.getByRole('alert')).toHaveText('Your sign-in has ended');
  await page.unroute('**/api/v1/**');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(plan).toBeVisible();
});

test('clears the reader and mailbox controls when a real transfer races a focus check', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const session = await service.getSession();
  const nextOwner = (await service.listMembers({})).items.find((member) => !member.hasMailbox && member.id !== session.user.id);
  expect(nextOwner).toBeTruthy();
  const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
  await service.updateThreads({ ids: [plan.id], set: { unread: false } });
  await page.goto('/');
  await page.getByRole('button', { name: planRow }).click();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
  const rechecked = page.waitForResponse((response) => response.url().endsWith('/api/v1/session'), { timeout: 5_000 }).catch(() => null);
  await page.route('**/api/v1/views?bound=1', async (route) => {
    await service.updateMailbox(session.mailbox!.id, { ownerUserId: nextOwner!.id });
    await route.continue();
  }, { times: 1 });
  const denied = page.waitForResponse((response) => response.url().endsWith('/api/v1/views?bound=1') && response.status() === 403);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect((await denied).status()).toBe(403);
  expect((await service.getSession()).mailbox).toBeUndefined();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeDisabled();
  await expect(page.getByRole('searchbox')).toBeDisabled();
  await expect(page.locator('#mail-nav').getByRole('button', { name: 'Inbox', exact: true, includeHidden: true })).toBeDisabled();
  expect((await rechecked)?.ok()).toBe(true);
  await page.evaluate(() => history.replaceState(history.state, '', '#mail-admin'));
  const admin = page.getByRole('button', { name: 'Mail admin', exact: true });
  if (!(await admin.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await admin.click();
  await expect(page.getByRole('button', { name: 'Back to mail' })).toBeVisible();
});

test('a stale search result does not wait for an update in the previous mailbox', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const old = await service.getSession();
  const next = { ...old, mailbox: { ...old.mailbox!, id: 'synthetic-mailbox-switch' } };
  const binding = mailboxContext(next.user.id, next.workspace.id, next.mailbox.id);
  const list = await service.listThreads({ view: 'inbox' });
  const result = list.items.find(({ subject }) => subject === 'Floor plan revisions')!;
  const detail = await service.getThread(result.id);
  const labels = await service.listLabels();
  const views = await service.listViews();
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let updated = false;

  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    pending.resolve();
    await release.promise;
    await route.abort();
  });
  await page.route('**/api/v1/**', async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    const state = updated ? 'updated' : 'initial';
    if (pathname === '/api/v1/session') return route.fulfill({ json: { ...next, state } });
    const currentMailbox = route.request().headers()['x-mail-context'] === binding;
    if (pathname === `/api/v1/threads/${result.id}`) {
      if (!currentMailbox) return route.fulfill({
        status: 403,
        json: { type: 'urn:kofra-mail:problem:forbidden', title: 'Forbidden', status: 403, code: 'forbidden' },
      });
      updated = true;
      return route.fulfill({ json: { ...detail, state: 'updated' } });
    }
    if (!currentMailbox) return route.fallback();
    if (pathname === '/api/v1/threads') {
      return route.fulfill({ json: { ...list, state, nextCursor: null, items: searchParams.has('q') && !updated ? [result] : [] } });
    }
    if (pathname === '/api/v1/labels') return route.fulfill({ json: { ...labels, state } });
    if (pathname === '/api/v1/views') return route.fulfill({ json: { ...views, state } });
    return route.fallback();
  });

  try {
    await page.getByRole('button', { name: 'Star Floor plan revisions', exact: true }).click();
    await pending.promise;
    await page.getByRole('button', { name: planRow }).click();
    const search = page.getByRole('searchbox');
    await expect(search).toBeEnabled();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    await search.fill('floor');
    await search.press('Enter');
    await page.getByRole('button', { name: planRow }).click();
    await expect(page.getByText('No conversations match your search.')).toBeVisible();
  } finally { release.resolve(); }
});

test('a pending star stays retired when the original mailbox returns after a switch', async ({ page, origins }) => {
  const { service, plan } = await openInbox(page, origins.appOrigin);
  const row = page.getByRole('button', { name: planRow });
  const star = await failChange(page, 'starred', route => route.abort());
  await page.getByRole('button', { name: 'Star Floor plan revisions', exact: true }).click();
  await star.sent;
  try {
    const restore = await switchMailbox(service);
    try {
      await row.click();
      await expect(page.getByText('No conversations here.')).toBeVisible();
    } finally { await restore(); }
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(row).toBeVisible();
    const search = page.getByRole('searchbox');
    await search.fill('floor');
    await search.press('Enter');
    await expect(page.getByRole('heading', { name: 'Search results' })).toBeVisible();
    await expect(row).toBeVisible();
    await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
    await row.click();
    await expect(page.getByText('No conversations match your search.')).toBeVisible();
  } finally { star.release(); }
  await expectRequestsToStop(page);
  await expect(starWarning(page)).toHaveCount(0);
  expect((await service.getThread(plan)).thread).toMatchObject({ folders: ['trash'], starred: false });
});

test('a session switch cannot refill the new Inbox from the previous mailbox', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const session = await service.getSession();
  const other = (await service.listMailboxes({})).items.find(box => box.id !== session.mailbox!.id)!;
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('floor');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(1);
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();

  // The assignment has already switched back by the time the Inbox is read.
  const recover = Promise.withResolvers<void>();
  let first = true;
  await page.route('**/api/v1/session', async route => {
    if (first) {
      first = false;
      return route.fulfill({ json: { ...session, mailbox: other } });
    }
    await recover.promise;
    await route.continue();
  });
  const inbox = page.waitForResponse(response => new URL(response.url()).searchParams.get('view') === 'inbox');
  await page.getByRole('button', { name: 'Refresh mail' }).click();
  const response = await inbox;
  expect(response.request().headers()['x-mail-context']).toBe(encodeURIComponent(JSON.stringify([session.user.id, session.workspace.id, other.id])));
  expect(response.status()).toBe(403);
  await expect(search).toHaveValue('');
  await expect(page.locator('button.open-mail')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Delete selected' })).toHaveCount(0);
  recover.resolve();
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Select all conversations' })).not.toBeChecked();
});

for (const read of ['before', 'after']) test(`a delayed star stays out of both mailboxes when its check is answered ${read} a mailbox switch`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const session = await service.getSession();
  const mailbox = session.mailbox!;
  const members = (await service.listMembers({})).items;
  const next = members.find(member => !member.hasMailbox)!;
  const other = (await service.listMailboxes({})).items.find(box => box.id !== mailbox.id)!;
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('floor');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(1);

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await keepStarRequestsVisible(page);
  await page.route('**/api/v1/session', async route => {
    const response = read === 'before' ? await route.fetch() : undefined;
    started.resolve();
    await release.promise;
    if (response) await route.fulfill({ response });
    else await route.continue();
  }, { times: 1 });
  const writes: (string | undefined)[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/threads/update')) writes.push(request.headers()['x-mail-context']);
  });
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await started.promise;
  const inbox = page.getByRole('button', { name: 'Inbox', exact: true });
  if (!(await inbox.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await inbox.click();
  await expect(page.locator('button.open-mail')).toHaveCount(2);
  await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
  await service.updateMailbox(other.id, { ownerUserId: session.user.id });
  release.resolve();
  await expect(page.getByText('No conversations here.')).toBeVisible();
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);

  const originalMailboxContext = encodeURIComponent(JSON.stringify([session.user.id, session.workspace.id, mailbox.id]));
  expect(writes).toEqual(read === 'before' ? [originalMailboxContext] : []);
  expect((await service.listThreads({ view: 'starred' })).items).toEqual([]);
  await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
  await service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
  expect((await service.getSession()).mailbox!.id).toBe(mailbox.id);
  expect((await service.listThreads({ view: 'starred' })).items).toEqual([]);
});

const unavailable = { status: 503, json: {
  type: 'urn:kofra-mail:problem:unavailable', title: 'Unavailable', status: 503, code: 'unavailable',
} };

async function starWithDelayedCheck(page: Page, answerCheck = (route: Route) => route.continue()) {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('floor');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(1);
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await keepStarRequestsVisible(page);
  await page.route('**/api/v1/session', async route => {
    checking.resolve();
    await release.promise;
    await answerCheck(route);
  }, { times: 1 });
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await checking.promise;
  return release.resolve;
}

async function starThenSearch(page: Page, query: string) {
  const releaseCheck = await starWithDelayedCheck(page);
  const search = page.getByRole('searchbox');
  await search.fill(query);
  await search.press('Enter');
  return releaseCheck;
}

async function starThenSearchAgain(page: Page) {
  const releaseStar = await starThenSearch(page, 'from:mira@example.net');
  const schedule = page.locator('button.open-mail').filter({ hasText: 'Project schedule' });
  await expect(schedule).toBeVisible();
  return { schedule, releaseStar };
}

async function holdConversation(page: Page) {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  await page.route(/\/api\/v1\/threads\/[^/]+\?bound=1$/, async route => {
    if (held || route.request().method() !== 'GET') return route.fallback();
    held = true;
    const response = await route.fetch();
    reading.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  return { reading: reading.promise, releaseOpen: release.resolve };
}

for (const order of ['star first', 'open first', 'star reply last']) test(`a delayed star and one click in a newer search both take effect (${order})`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  await service.updateThreads({ ids: [id], set: { unread: true } });
  const { schedule, releaseStar } = await starThenSearchAgain(page);
  const heading = page.getByRole('heading', { name: 'Project schedule' });
  const unstar = page.getByRole('button', { name: 'Unstar Floor plan revisions' });
  if (order === 'star first') {
    const { reading, releaseOpen } = await holdConversation(page);
    await schedule.click();
    await reading;
    const reconciled = page.waitForResponse(response => response.url().includes('/threads/update'))
      .then(() => page.waitForResponse(response => new URL(response.url()).searchParams.has('q')));
    releaseStar();
    await (await reconciled).finished();
    releaseOpen();
  } else if (order === 'open first') {
    await schedule.click();
    await expect(heading).toBeVisible();
    releaseStar();
  } else {
    const saved = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    await page.route('**/api/v1/threads/update?bound=1', async route => {
      const response = await route.fetch();
      saved.resolve();
      await reply.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    releaseStar();
    await saved.promise;
    const read = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/threads/${id}`);
    const checkedAgain = read.then(() => page.waitForResponse(response => response.url().endsWith('/api/v1/session')));
    await schedule.click();
    await (await checkedAgain).finished();
    reply.resolve();
  }
  await expect(heading).toBeVisible();
  await expect.poll(async () => (await service.getThread(id)).thread).toMatchObject({ unread: false, starred: false });
  await expect.poll(async () => (await service.listThreads({ view: 'starred' })).items.map(item => item.subject)).toEqual(['Floor plan revisions']);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await expect(heading).toBeVisible();
  await expect(async () => {
    await page.getByRole('button', { name: 'Archive', exact: true }).last().click({ timeout: 1_000 });
    await expect(page.getByText('Moved to Archive.')).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 5_000 });

  await page.reload();
  const search = page.getByRole('searchbox');
  await search.fill('floor');
  await search.press('Enter');
  await expect(unstar).toBeVisible();
});

for (const change of ['navigates away', 'moves the result to Trash']) test(`a delayed star does not open a newer result after the user ${change}`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { schedule, releaseStar } = await starThenSearchAgain(page);
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  const { reading, releaseOpen } = await holdConversation(page);
  await schedule.click();
  await reading;
  if (change === 'navigates away') {
    const refreshing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route('**/api/v1/threads?*', async route => {
      refreshing.resolve();
      await release.promise;
      await route.continue();
    }, { times: 1 });
    releaseStar();
    await refreshing.promise;
    const starred = page.getByRole('button', { name: 'Starred', exact: true });
    if (!(await starred.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
    await starred.click();
    release.resolve();
    await expect(page.getByRole('heading', { name: 'Starred' })).toBeVisible();
  } else {
    await service.updateThreads({ ids: [id], set: { folder: 'trash' } });
    releaseStar();
  }
  const main = page.locator('#mail-content');
  await expect(main.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeEnabled();
  releaseOpen();
  const refresh = page.getByRole('button', { name: 'Refresh mail' });
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/threads');
  await refresh.click();
  await (await refreshed).finished();
  await expect(refresh).toBeEnabled();
  await expect(main.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toHaveCount(0);
});

async function loadScheduleOnSecondPage(page: Page) {
  const recovery = { active: false };
  const held = Promise.withResolvers<void>();
  const releasePage = Promise.withResolvers<void>();
  const searches: string[] = [];
  let holdNext = false;
  await page.route('**/api/v1/threads?*', async route => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get('q')?.startsWith('from:')) return route.fallback();
    searches.push(url.search);
    if (recovery.active) return route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:mailbox_restoring', title: 'Restoring', status: 503,
      code: 'mailbox_restoring', retryAfterSeconds: 60,
    } });
    url.searchParams.set('limit', '1');
    if (holdNext) {
      holdNext = false;
      held.resolve();
      await releasePage.promise;
    }
    await route.continue({ url: url.href });
  });
  const releaseStar = await starThenSearch(page, 'from:mira@example.net');
  const schedule = page.locator('button.open-mail').filter({ hasText: 'Project schedule' });
  await expect(page.locator('button.open-mail')).toHaveCount(1);
  await expect(schedule).toHaveCount(0);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(schedule).toBeVisible();
  const holdLoadMore = async () => {
    holdNext = true;
    await page.getByRole('button', { name: 'Load more' }).click();
    await held.promise;
  };
  return { schedule, releaseStar, recovery, searches, holdLoadMore, releasePage: releasePage.resolve };
}

async function starRequest(page: Page) {
  const response = await page.waitForResponse(response => response.url().includes('/threads/update') && response.request().postDataJSON().set.starred === true);
  await response.finished();
}

async function expectStarAfterReload(page: Page) {
  await page.reload();
  const search = page.getByRole('searchbox');
  await search.fill('floor');
  await search.press('Enter');
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeVisible();
}

for (const pause of ['before', 'after']) for (const opened of [false, true]) test(`a delayed star keeps a newer conversation usable when search pauses ${pause} it is saved (already open: ${opened})`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { schedule, releaseStar, recovery, searches } = await loadScheduleOnSecondPage(page);
  const heading = page.getByRole('heading', { name: 'Project schedule' });
  if (pause === 'before') {
    recovery.active = true;
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(page.getByRole('button', { name: 'Retry loading more' })).toBeEnabled();
  }
  const { reading, releaseOpen } = opened ? { reading: Promise.resolve(), releaseOpen: () => {} } : await holdConversation(page);
  await schedule.click();
  await reading;
  if (opened) await expect(heading).toBeVisible();
  recovery.active = true;
  const searched = searches.length;
  const saved = starRequest(page);
  releaseStar();
  await saved;
  releaseOpen();
  await expect(heading).toBeVisible();
  await expect.poll(async () => (await service.listThreads({ view: 'inbox', q: 'subject:schedule' })).items[0].unread).toBe(false);
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Moved to Trash.')).toBeVisible();
  expect((await service.listThreads({ view: 'trash', q: 'subject:schedule' })).items).toHaveLength(1);
  const retry = page.getByRole('button', { name: 'Retry search' });
  await expect(retry).toBeEnabled();
  expect(searches.length - searched).toBeLessThanOrEqual(pause === 'before' ? 0 : 1);
  recovery.active = false;
  await retry.click();
  await expect(page.locator('button.open-mail')).toHaveCount(1);
  await expectStarAfterReload(page);
});

test('a delayed star keeps the click on a later page while more results load', async ({ page }) => {
  const { schedule, releaseStar, holdLoadMore, releasePage } = await loadScheduleOnSecondPage(page);
  await holdLoadMore();
  const { reading, releaseOpen } = await holdConversation(page);
  await schedule.click();
  await reading;
  const saved = starRequest(page);
  releaseStar();
  await saved;
  releaseOpen();
  releasePage();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toBeVisible();
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expectStarAfterReload(page);
});

test('a delayed star does not open a result moved to Trash while search is paused', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { schedule, releaseStar, recovery } = await loadScheduleOnSecondPage(page);
  recovery.active = true;
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.getByRole('button', { name: 'Retry loading more' })).toBeEnabled();
  const { reading, releaseOpen } = await holdConversation(page);
  await schedule.click();
  await reading;
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  await service.updateThreads({ ids: [id], set: { folder: 'trash' } });
  const saved = starRequest(page);
  releaseStar();
  await saved;
  releaseOpen();
  const retry = page.getByRole('button', { name: 'Retry search' });
  await expect(retry).toBeEnabled();
  recovery.active = false;
  await retry.click();
  await expect(page.getByRole('button', { name: 'Refresh mail' })).toBeEnabled();
  await expect(page.locator('button.open-mail')).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toHaveCount(0);
  await expectStarAfterReload(page);
});

test('an action on a conversation that changed during a search pause says so and works when repeated', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { schedule, releaseStar, recovery } = await loadScheduleOnSecondPage(page);
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  await service.updateThreads({ ids: [id], set: { unread: false } });
  await page.getByRole('button', { name: 'Refresh mail' }).click();
  await page.getByRole('button', { name: 'Load more' }).click();
  await schedule.click();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toBeVisible();
  recovery.active = true;
  const rechecked = starRequest(page)
    .then(() => page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/threads/${id}`))
    .then(() => page.waitForResponse(response => response.url().endsWith('/api/v1/session')));
  releaseStar();
  await (await rechecked).finished();
  await service.updateThreads({ ids: [id], set: { folder: 'archive' } });
  const remove = page.getByRole('button', { name: 'Delete', exact: true });
  await remove.click();
  await expect(page.getByRole('alert')).toContainText('changed before your action finished');
  expect((await service.listThreads({ view: 'trash', q: 'subject:schedule' })).items).toEqual([]);
  await remove.click();
  await expect(page.getByText('Moved to Trash.')).toBeVisible();
});

test('an action works on the first click while the conversation is being marked read', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  await service.updateThreads({ ids: [id], set: { unread: true } });
  const { schedule, releaseStar } = await starThenSearchAgain(page);
  const marked = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let held = false;
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    if (held || route.request().postDataJSON().set.unread !== false) return route.fallback();
    held = true;
    const response = await route.fetch();
    marked.resolve();
    await reply.promise;
    await route.fulfill({ response });
  });
  const saved = starRequest(page);
  releaseStar();
  await saved;
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeEnabled();
  await schedule.click();
  await marked.promise;
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  reply.resolve();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expectStarAfterReload(page);
});

function hold(matches: (request: Request) => boolean, { saveFirst = false } = {}) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  return {
    reached: reached.promise,
    release: release.resolve,
    handle: async (route: Route) => {
      if (held || !matches(route.request())) return route.fallback();
      held = true;
      const response = saveFirst ? await route.fetch() : undefined;
      reached.resolve();
      await release.promise;
      await (response ? route.fulfill({ response }) : route.continue());
    },
  };
}

const changeIn = (request: Request) => request.url().includes('/threads/update') ? request.postDataJSON().set : undefined;

function recordChanges(page: Page) {
  const changes: unknown[] = [];
  page.on('request', request => {
    const set = changeIn(request);
    if (set && set.unread === undefined) changes.push(set);
  });
  return changes;
}

async function openView(page: Page, name: string) {
  const link = page.getByRole('button', { name, exact: true });
  if (!(await link.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await link.click();
}

async function openInboxWhileStarWaits(page: Page, service: ReturnType<typeof serviceAt>, step: 'check' | 'failed check' | 'reply' | 'reload') {
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  await service.updateThreads({ ids: [id], set: { unread: false } });
  const changes = recordChanges(page);
  const releaseCheck = step === 'failed check'
    ? await starWithDelayedCheck(page, route => route.fulfill(unavailable))
    : await starThenSearch(page, 'from:mira@example.net');
  await openView(page, 'Inbox');
  const schedule = page.locator('button.open-mail').filter({ hasText: 'Project schedule' });
  await schedule.click();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  if (step === 'check' || step === 'failed check') return { id, changes, releaseStar: releaseCheck };
  const barrier = step === 'reply'
    ? hold(request => changeIn(request)?.starred === true, { saveFirst: true })
    : hold(request => new URL(request.url()).searchParams.get('view') === 'inbox');
  await page.route('**/api/v1/threads**', barrier.handle);
  releaseCheck();
  await barrier.reached;
  return { id, changes, releaseStar: barrier.release };
}

for (const step of ['check', 'reply', 'reload'] as const) test(`one Archive click in Inbox survives a star waiting for its ${step}`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { id, changes, releaseStar } = await openInboxWhileStarWaits(page, service, step);
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  releaseStar();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeEnabled();
  expect(changes).toEqual([{ starred: true }, { folder: 'archive' }]);

  await page.reload();
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeVisible();
  await expect(page.locator('button.open-mail').filter({ hasText: 'Project schedule' })).toHaveCount(0);
  expect((await service.getThread(id)).thread).toMatchObject({ folders: ['archive'], starred: false });
  expect(changes).toHaveLength(2);
});

const starWarning = (page: Page) => page.getByRole('alert').filter({ hasText: 'The star change could not be confirmed' });

async function failChange(page: Page, name: 'starred' | 'addLabelIds', fail: (route: Route) => Promise<void>) {
  const sent = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    if (changeIn(route.request())[name] === undefined) return route.fallback();
    sent.resolve();
    await release.promise;
    await fail(route);
  });
  return { sent: sent.promise, release: release.resolve };
}

for (const failure of ['server rejection', 'dropped request', 'lost reply', 'failed mailbox check']) test(`a star warning stays after a waiting Archive succeeds (${failure})`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const checkFails = failure === 'failed mailbox check';
  const { id, changes, releaseStar } = await openInboxWhileStarWaits(page, service, checkFails ? 'failed check' : 'check');
  const star = await failChange(page, 'starred', async route => {
    if (failure === 'server rejection') return route.fulfill(unavailable);
    if (failure === 'lost reply') await route.fetch();
    await route.abort('connectionreset');
  });
  if (!checkFails) {
    releaseStar();
    await star.sent;
  }
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  if (checkFails) releaseStar();
  else star.release();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toHaveCount(0);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await expect(starWarning(page)).toBeVisible();
  expect(changes).toEqual([...(checkFails ? [] : [{ starred: true }]), { folder: 'archive' }]);

  await openView(page, 'All mail');
  const saved = failure === 'lost reply';
  await expect(page.getByRole('button', { name: `${saved ? 'Unstar' : 'Star'} Floor plan revisions` })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await service.getThread(id)).thread.folders).toEqual(['archive']);
  expect((await service.listThreads({ view: 'starred' })).items.map(item => item.subject)).toEqual(saved ? ['Floor plan revisions'] : []);
  expect(changes).toHaveLength(checkFails ? 1 : 2);
});

test('a star warning stays when a waiting Archive reloads a newer search', async ({ page }) => {
  const { schedule, releaseStar } = await starThenSearchAgain(page);
  const star = await failChange(page, 'starred', route => route.fulfill(unavailable));
  await schedule.click();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toBeVisible();
  releaseStar();
  await star.sent;
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  star.release();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Star Floor plan revisions' })).toBeEnabled();
  await expect(starWarning(page)).toBeVisible();
  await page.unroute('**/api/v1/threads/update?bound=1');
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a failed label change stays visible after a waiting Archive succeeds', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  await page.goto('/');
  await page.locator('button.open-mail').filter({ hasText: 'Project schedule' }).click();
  await page.getByRole('button', { name: 'Manage labels' }).click();
  const label = await failChange(page, 'addLabelIds', route => route.fulfill(unavailable));
  await page.getByRole('checkbox', { name: 'Finance' }).click();
  await label.sent;
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  label.release();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('Unavailable');
  const [{ folders, labelIds }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  expect({ folders, labelIds }).toEqual({ folders: ['archive'], labelIds: [] });
});

for (const order of ['before', 'after']) test(`a star that fails ${order} a mailbox switch leaves no warning in the new mailbox`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const session = await service.getSession();
  const { changes, releaseStar } = await openInboxWhileStarWaits(page, service, 'check');
  const star = await failChange(page, 'starred', route => route.fulfill(unavailable));
  releaseStar();
  await star.sent;
  await page.getByRole('button', { name: 'Back to list' }).click();
  if (order === 'before') {
    star.release();
    await expect(starWarning(page)).toBeVisible();
  }
  const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
  const other = (await service.listMailboxes({})).items.find(box => box.id !== session.mailbox!.id)!;
  await service.updateMailbox(session.mailbox!.id, { ownerUserId: next.id });
  await service.updateMailbox(other.id, { ownerUserId: session.user.id });
  if (order === 'before') await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  else await openView(page, 'Inbox');
  await expect(page.getByText('No conversations here.')).toBeVisible();
  if (order === 'after') {
    const answered = page.waitForEvent('requestfinished', request => changeIn(request)?.starred === true);
    star.release();
    await answered;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(changes).toEqual([{ starred: true }]);
});

test('actions clicked in Inbox during a delayed star run once each and in order', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { id, changes, releaseStar } = await openInboxWhileStarWaits(page, service, 'reload');
  const finance = (await service.listLabels()).items.find(({ name }) => name === 'Finance')!;
  await page.getByRole('button', { name: 'Manage labels' }).click();
  await page.getByRole('checkbox', { name: 'Finance' }).click();
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  releaseStar();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  expect(changes).toEqual([{ starred: true }, { addLabelIds: [finance.id] }, { folder: 'archive' }]);
  expect((await service.getThread(id)).thread).toMatchObject({ folders: ['archive'], labelIds: [finance.id] });
});

for (const change of ['the user leaves', 'the conversation moves', 'the mailbox switches']) test(`an Inbox action waiting for a star is not sent when ${change}`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const session = await service.getSession();
  const { id, changes, releaseStar } = await openInboxWhileStarWaits(page, service, 'reload');
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  if (change === 'the user leaves') {
    await page.getByRole('button', { name: 'Back to list' }).click();
    await openView(page, 'All mail');
    releaseStar();
    await expect(page.getByRole('button', { name: 'Star Project schedule' })).toBeEnabled();
  } else if (change === 'the conversation moves') {
    await service.updateThreads({ ids: [id], set: { folder: 'trash' } });
    releaseStar();
    await expect(page.getByRole('alert')).toContainText('changed before your action finished');
  } else {
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const other = (await service.listMailboxes({})).items.find(box => box.id !== session.mailbox!.id)!;
    await service.updateMailbox(session.mailbox!.id, { ownerUserId: next.id });
    await service.updateMailbox(other.id, { ownerUserId: session.user.id });
    releaseStar();
    await expect(page.getByText('No conversations here.')).toBeVisible();
    await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
    await service.updateMailbox(session.mailbox!.id, { ownerUserId: session.user.id });
  }
  expect(changes).toEqual([{ starred: true }]);
  expect((await service.getThread(id)).thread.folders).toEqual([change === 'the conversation moves' ? 'trash' : 'inbox']);
});

test('an action waiting for a delayed star is dropped when the user leaves the conversation', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { schedule, releaseStar } = await starThenSearchAgain(page);
  await schedule.click();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Back to list' }).click();
  await expect(schedule).toBeVisible();
  const saved = starRequest(page);
  releaseStar();
  await saved;
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeEnabled();
  await page.getByRole('button', { name: 'Refresh mail' }).click();
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeEnabled();
  await expect(schedule).toBeVisible();
  await expect(page.getByText('Moved to Trash.')).toHaveCount(0);
  expect((await service.listThreads({ view: 'trash', q: 'subject:schedule' })).items).toEqual([]);
  await expectStarAfterReload(page);
});

for (const action of ['Archive', 'Delete', 'label']) test(`${action} works on the first click after a delayed star overlaps marking the conversation read`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { schedule, releaseStar } = await starThenSearchAgain(page);
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  await service.updateThreads({ ids: [id], set: { unread: true } });
  const marking = Promise.withResolvers<void>();
  const releaseMark = Promise.withResolvers<void>();
  let held = false;
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    if (held || route.request().postDataJSON().set.unread !== false) return route.fallback();
    held = true;
    marking.resolve();
    await releaseMark.promise;
    await route.continue();
  });
  await schedule.click();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toBeVisible();
  await marking.promise;
  const { reading, releaseOpen } = await holdConversation(page);
  releaseStar();
  await reading;
  const reconciled = page.waitForResponse(response => response.url().includes('/threads/update'))
    .then(() => page.waitForResponse(response => new URL(response.url()).searchParams.has('q')));
  releaseMark.resolve();
  await (await reconciled).finished();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  releaseOpen();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  if (action === 'label') {
    await page.getByRole('button', { name: 'Manage labels' }).click();
    await page.getByRole('checkbox', { name: 'Finance' }).click();
    await expect.poll(async () => (await service.getThread(id)).thread.labelIds.length).toBe(1);
  } else {
    await page.getByRole('button', { name: action, exact: true }).last().click();
    await expect(page.getByText(action === 'Archive' ? 'Moved to Archive.' : 'Moved to Trash.')).toBeVisible();
  }
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await service.getThread(id)).thread.unread).toBe(false);
  await expectStarAfterReload(page);
});

async function starSurvivesReload(page: Page) {
  await page.reload();
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Star Project schedule' })).toBeVisible();
}

async function staysOpenAndUsable(page: Page, subject: string) {
  const heading = page.getByRole('heading', { name: subject });
  await expect(heading).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await expect(async () => {
    await expect(heading).toBeVisible({ timeout: 100 });
    await page.getByRole('button', { name: 'Archive', exact: true }).last().click({ timeout: 1_000 });
    await expect(page.getByText('Moved to Archive.')).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 5_000 });
}

for (const unread of [true, false]) for (const read of ['before', 'after']) test(`a delayed star and one click on the same ${unread ? 'unread' : 'read'} result both take effect when its check is answered ${read} the open`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
  await service.updateThreads({ ids: [plan.id], set: { unread } });
  await searchMira(page);
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/session', async route => {
    const response = read === 'before' ? await route.fetch() : undefined;
    checking.resolve();
    await release.promise;
    if (response) await route.fulfill({ response });
    else await route.continue();
  }, { times: 1 });
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await checking.promise;
  await page.getByRole('button', { name: planRow }).click();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
  await expect.poll(async () => (await service.getThread(plan.id)).thread.unread).toBe(false);
  release.resolve();
  await expect.poll(async () => (await service.getThread(plan.id)).thread.starred).toBe(true);
  await staysOpenAndUsable(page, 'Floor plan revisions');
  await starSurvivesReload(page);
});

for (const unread of [true, false]) for (const held of ['write', 'reply']) for (const order of ['star first', 'open first']) test(`one click opens another ${unread ? 'unread' : 'read'} result while a star ${held} is delayed (${order})`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  await service.updateThreads({ ids: [id], set: { unread } });
  await searchMira(page);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    const response = held === 'reply' ? await route.fetch() : undefined;
    started.resolve();
    await release.promise;
    if (response) await route.fulfill({ response });
    else await route.continue();
  }, { times: 1 });
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await started.promise;
  const schedule = page.locator('button.open-mail').filter({ hasText: 'Project schedule' });
  if (order === 'star first') {
    const { reading, releaseOpen } = await holdConversation(page);
    await schedule.click();
    await reading;
    const starred = page.waitForResponse(response => response.url().includes('/threads/update'));
    release.resolve();
    await (await starred).finished();
    releaseOpen();
  } else {
    const read = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/threads/${id}`);
    const checkedAgain = read.then(() => page.waitForResponse(response => response.url().endsWith('/api/v1/session')));
    await schedule.click();
    await (await checkedAgain).finished();
    if (held === 'write') await expect(page.getByRole('heading', { name: 'Project schedule' })).toBeVisible();
    release.resolve();
  }
  await expect.poll(async () => (await service.getThread(id)).thread.unread).toBe(false);
  await staysOpenAndUsable(page, 'Project schedule');
  expect((await service.listThreads({ view: 'starred' })).items.map(item => item.subject)).toEqual(['Floor plan revisions']);
  await starSurvivesReload(page);
});

type StarFailure = 'server rejection' | 'lost reply' | 'superseded mailbox check';

async function holdFailingStar(page: Page, failure: StarFailure) {
  await searchMira(page);
  const changes = recordChanges(page);
  if (failure === 'superseded mailbox check') {
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route('**/api/v1/session', async route => {
      checking.resolve();
      await release.promise;
      await route.fulfill(unavailable);
    }, { times: 1 });
    await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
    await checking.promise;
    return { changes, saved: true, warns: false, fail: release.resolve };
  }
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    if (changeIn(route.request())?.starred === undefined) return route.fallback();
    if (failure === 'lost reply') await route.fetch();
    reached.resolve();
    await release.promise;
    if (failure === 'lost reply') await route.abort('connectionreset');
    else await route.fulfill(unavailable);
  });
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await reached.promise;
  return { changes, saved: failure === 'lost reply', warns: true, fail: release.resolve };
}

async function expectStarFeedback(page: Page, warns: boolean) {
  await expect(page.getByRole('alert')).toHaveCount(warns ? 1 : 0);
  if (warns) await expect(starWarning(page)).toBeVisible();
}

async function expectSavedOnce(page: Page, service: ReturnType<typeof serviceAt>, changes: unknown[], starred: boolean) {
  await page.reload();
  await expect(page.getByRole('button', { name: `${starred ? 'Unstar' : 'Star'} Floor plan revisions` })).toBeVisible();
  await expect(page.locator('button.open-mail').filter({ hasText: 'Project schedule' })).toHaveCount(0);
  expect((await service.listThreads({ view: 'starred' })).items.map(item => item.subject)).toEqual(starred ? ['Floor plan revisions'] : []);
  expect((await service.listThreads({ view: 'all', q: 'subject:schedule' })).items[0].folders).toEqual(['archive']);
  expect(changes).toEqual([{ starred: true }, { folder: 'archive' }]);
}

async function archiveScheduleFromInbox(page: Page, whileWaiting = () => {}) {
  await openView(page, 'Inbox');
  await page.locator('button.open-mail').filter({ hasText: 'Project schedule' }).click();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  whileWaiting();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toHaveCount(0);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
}

for (const [target, subject] of [['the same', 'Floor plan revisions'], ['another', 'Project schedule']]) for (const failure of ['server rejection', 'lost reply', 'superseded mailbox check'] as const) {
  for (const order of ['star first', 'open first']) test(`one click opens ${target} result when a delayed star ends in a ${failure}, and Inbox works next (${order})`, async ({ page, origins }) => {
    const service = serviceAt(origins.appOrigin);
    const { changes, saved, warns, fail } = await holdFailingStar(page, failure);
    const result = page.locator('button.open-mail').filter({ hasText: subject });
    const heading = page.getByRole('heading', { name: subject });
    if (order === 'star first') {
      const { reading, releaseOpen } = await holdConversation(page);
      await result.click();
      await reading;
      fail();
      if (warns) await expect(starWarning(page)).toBeVisible();
      else await expect.poll(async () => (await service.listThreads({ view: 'starred' })).items).toHaveLength(1);
      releaseOpen();
    } else {
      const read = page.waitForResponse(response => /\/threads\/[^/]+$/.test(new URL(response.url()).pathname) && response.request().method() === 'GET');
      const checkedAgain = read.then(() => page.waitForResponse(response => response.url().endsWith('/api/v1/session')));
      await result.click();
      await (await checkedAgain).finished();
      if (failure !== 'lost reply') await expect(heading).toBeVisible();
      fail();
      if (!warns) await expect.poll(async () => (await service.listThreads({ view: 'starred' })).items).toHaveLength(1);
    }
    await expect(heading).toBeVisible();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await expectStarFeedback(page, warns);

    await archiveScheduleFromInbox(page);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expectSavedOnce(page, service, changes, saved);
  });

  test(`a waiting Inbox Archive succeeds after one click on ${target} result when a delayed star ends in a ${failure}`, async ({ page, origins }) => {
    const service = serviceAt(origins.appOrigin);
    const { changes, saved, warns, fail } = await holdFailingStar(page, failure);
    const read = page.waitForResponse(response => /\/threads\/[^/]+$/.test(new URL(response.url()).pathname) && response.request().method() === 'GET');
    await page.locator('button.open-mail').filter({ hasText: subject }).click();
    await (await read).finished();
    if (failure !== 'lost reply') await expect(page.getByRole('heading', { name: subject })).toBeVisible();
    await archiveScheduleFromInbox(page, fail);
    await expectStarFeedback(page, warns);
    await expectSavedOnce(page, service, changes, saved);
  });
}

async function searchMiraPageByPage(page: Page) {
  await page.route('**/api/v1/threads?*', route => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get('q')?.startsWith('from:')) return route.fallback();
    url.searchParams.set('limit', '1');
    return route.continue({ url: url.href });
  });
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  const rows = page.locator('button.open-mail');
  for (const count of [1, 2]) {
    await expect(rows).toHaveCount(count);
    await page.getByRole('button', { name: 'Load more' }).click();
  }
  await expect(rows).toHaveCount(3);
}

async function loseReply(page: Page, change: 'starred' | 'folder') {
  const saved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/threads/update?bound=1', async route => {
    if (changeIn(route.request())?.[change] === undefined) return route.fallback();
    await route.fetch();
    saved.resolve();
    await release.promise;
    await route.abort('connectionreset');
  });
  return { saved: saved.promise, release: release.resolve };
}

const isConversationRead = (request: Request) => request.method() === 'GET' && /\/threads\/[^/]+$/.test(new URL(request.url()).pathname);

async function expectRequestsToStop(page: Page) {
  let last = performance.now();
  const requested = () => { last = performance.now(); };
  page.on('request', requested);
  await expect.poll(() => performance.now() - last, { timeout: 8_000 }).toBeGreaterThan(1_000);
  page.off('request', requested);
}

for (const held of [false, true]) test(`a stale result waits for a star across mailbox recovery ${held ? 'with' : 'without'} a held search`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'floor' })).items;
  const row = page.getByRole('button', { name: planRow });
  const search = page.getByRole('searchbox');
  if (held) await searchMira(page);
  else await page.goto('/');
  const saved = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const star = await failChange(page, 'starred', async route => {
    expect((await route.fetch()).ok()).toBe(true);
    saved.resolve();
    await reply.promise;
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Star Floor plan revisions', exact: true }).click();
  await star.sent;
  const detail = `**/api/v1/threads/${id}?bound=1`;
  try {
    for (let i = 0; i < (held ? 1 : 2); i++) {
      await page.route(detail, async route => {
        await page.route('**/api/v1/session', check => check.fulfill(sessionFailure), { times: 1 });
        await route.fulfill({ status: 403, json: { type: 'urn:kofra-mail:problem:forbidden', title: 'Forbidden', status: 403, code: 'forbidden' } });
      }, { times: 1 });
      await row.click();
      await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
      await expect(search).toBeDisabled();
      if (!held) {
        await page.getByRole('button', { name: 'Try again' }).click();
        await expect(row).toBeVisible();
      }
    }

    // Save between listing the results and reading the conversation, but lose the reply later.
    await page.route(detail, async route => {
      star.release();
      await saved.promise;
      await route.continue();
    }, { times: 1 });
    const read = page.waitForResponse(response => isConversationRead(response.request()));
    const checked = read.then(() => page.waitForResponse('**/api/v1/session'));
    if (held) await page.getByRole('button', { name: 'Try again' }).click();
    else {
      await search.fill('floor');
      await search.press('Enter');
      await row.click();
    }
    await (await checked).finished();
    await expectRequestsToStop(page);
    expect(await page.getByRole('button', { name: 'Star Floor plan revisions', exact: true }).isVisible()).toBe(true);
    reply.resolve();
    await expect(starWarning(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
    expect((await service.listThreads({ view: 'starred' })).items.map(item => item.id)).toEqual([id]);
  } finally { star.release(); reply.resolve(); }
});

async function hideInboxDuringStar(page: Page, id: string) {
  await page.route(`**/api/v1/threads/${id}?bound=1`, async route => {
    await page.route('**/api/v1/session', check => check.fulfill(sessionFailure), { times: 1 });
    await route.fulfill({ status: 403, json: { type: 'urn:kofra-mail:problem:forbidden', title: 'Forbidden', status: 403, code: 'forbidden' } });
  }, { times: 1 });
  await page.getByRole('button', { name: planRow }).click();
  await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeEnabled();
}

test('a stale search result waits for the older of two Inbox stars across mailbox recovery', async ({ page, origins }) => {
  const { service, plan, schedule } = await openInbox(page, origins.appOrigin);
  const saved = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const star = await failChange(page, 'starred', async route => {
    expect((await route.fetch()).ok()).toBe(true);
    saved.resolve();
    await reply.promise;
    await route.abort('connectionreset');
  });
  try {
    await page.getByRole('button', { name: 'Star Floor plan revisions', exact: true }).click();
    await star.sent;
    await hideInboxDuringStar(page, plan);
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.route('**/api/v1/threads/update?bound=1', route => route.continue(), { times: 1 });
    await page.getByRole('button', { name: 'Star Project schedule', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Unstar Project schedule', exact: true })).toBeEnabled();
    expect((await service.getThread(plan)).thread.starred).toBe(false);

    const searches: Request[] = [];
    page.on('request', request => {
      if (new URL(request.url()).searchParams.get('q') === 'floor') searches.push(request);
    });
    const search = page.getByRole('searchbox');
    await search.fill('floor');
    await search.press('Enter');
    const row = page.getByRole('button', { name: planRow });
    await expect(row).toBeVisible();
    star.release();
    await saved.promise;
    const read = page.waitForResponse(response => isConversationRead(response.request()));
    const checked = read.then(() => page.waitForResponse('**/api/v1/session'));
    await row.click();
    await (await checked).finished();
    await expectRequestsToStop(page);
    expect(searches).toHaveLength(1);
    await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);

    reply.resolve();
    await expect(starWarning(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
    expect(searches).toHaveLength(2);
    expect((await service.listThreads({ view: 'starred' })).items.map(item => item.id).sort()).toEqual([plan, schedule].sort());
  } finally { star.release(); reply.resolve(); }
});

for (const navigate of [false, true]) test(`a failed Inbox star during mailbox refusal ${navigate ? 'is quiet after the user chooses Inbox' : 'warns when the same mailbox recovers'}`, async ({ page, origins }) => {
  const { service, plan } = await openInbox(page, origins.appOrigin);
  const star = await failChange(page, 'starred', route => route.fulfill(unavailable));
  try {
    await page.getByRole('button', { name: 'Star Floor plan revisions', exact: true }).click();
    await star.sent;
    await hideInboxDuringStar(page, plan);
    if (navigate) await page.getByRole('link', { name: 'Riaklo Mail' }).click();
    const answered = page.waitForEvent('requestfinished', request => changeIn(request)?.starred === true);
    star.release();
    await answered;
    await expectRequestsToStop(page);
    await expect(starWarning(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    await expect(starWarning(page)).toHaveCount(navigate ? 0 : 1);
    expect((await service.getThread(plan)).thread.starred).toBe(false);
  } finally { star.release(); }
});

test('a lost Inbox star reply still warns after a second recovery of the same mailbox', async ({ page, origins }) => {
  const { service, plan } = await openInbox(page, origins.appOrigin);
  const star = await loseReply(page, 'starred');
  try {
    await page.getByRole('button', { name: 'Star Floor plan revisions', exact: true }).click();
    await star.saved;
    await hideInboxDuringStar(page, plan);
    const lost = page.waitForEvent('requestfailed', request => changeIn(request)?.starred === true);
    star.release();
    await lost;
    await expectRequestsToStop(page);
    await expect(starWarning(page)).toHaveCount(0);

    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(starWarning(page)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions', exact: true })).toBeVisible();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');

    await page.route('**/api/v1/views?bound=1', async route => {
      await page.route('**/api/v1/session', check => check.fulfill(sessionFailure), { times: 1 });
      await route.fulfill({ status: 403, json: { type: 'urn:kofra-mail:problem:forbidden', title: 'Forbidden', status: 403, code: 'forbidden' } });
    }, { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
    await expect(starWarning(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions', exact: true })).toBeVisible();
    await expect(starWarning(page)).toBeVisible();
    expect((await service.getThread(plan)).thread.starred).toBe(true);
  } finally { star.release(); }
});

for (const row of [1, 2]) for (const target of ['the same', 'another']) for (const reply of ['while the star is pending', 'after the star warning']) test(`one click opens ${target} result from loaded page ${row + 1} when a star reply is lost (clicked ${reply})`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  await searchMiraPageByPage(page);
  const rows = page.locator('button.open-mail');
  const subjects = await rows.locator('.subject').allTextContents();
  const starred = target === 'the same' ? subjects[row] : subjects[0];
  const star = await loseReply(page, 'starred');
  await page.getByRole('button', { name: `Star ${starred}`, exact: true }).click();
  await star.saved;
  if (reply === 'after the star warning') {
    star.release();
    await expect(starWarning(page)).toBeVisible();
    await rows.nth(row).click();
  } else {
    const { reading, releaseOpen } = await holdConversation(page);
    await rows.nth(row).click();
    await reading;
    star.release();
    await expect(starWarning(page)).toBeVisible();
    releaseOpen();
  }
  await expect(page.getByRole('heading', { name: subjects[row] })).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await expect(starWarning(page)).toHaveCount(reply === 'after the star warning' ? 0 : 1);
  await page.getByRole('button', { name: 'Back to list' }).click();
  await expect(rows).toHaveCount(3);
  expect((await service.listThreads({ view: 'starred' })).items.map(item => item.subject)).toEqual([starred]);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Refresh mail' })).toBeEnabled();
  await openView(page, 'Starred');
  await expect(page.locator('#mail-content').getByRole('button', { name: `Unstar ${starred}`, exact: true })).toBeVisible();
});

for (const pages of ['one page', 'three pages']) test(`recovering a click after a lost star reply stops when the mailbox keeps changing (${pages})`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  await service.updateThreads({ ids: [id], set: { unread: false } });
  if (pages === 'one page') await searchMira(page);
  else await searchMiraPageByPage(page);
  const rows = page.locator('button.open-mail');
  const last = rows.last();
  const subject = await last.locator('.subject').innerText();
  const star = await loseReply(page, 'starred');
  await page.getByRole('button', { name: /^Star / }).first().click();
  await star.saved;
  let changing = true;
  let unread = false;
  let reads = 0;
  await page.route('**/api/v1/threads/*?bound=1', async route => {
    if (!isConversationRead(route.request())) return route.fallback();
    reads++;
    if (changing) {
      unread = !unread;
      await service.updateThreads({ ids: [id], set: { unread } });
    }
    await route.continue();
  });
  await last.click();
  star.release();
  await expect(starWarning(page)).toBeVisible();
  await expectRequestsToStop(page);
  expect(reads).toBe(2);
  await expect(starWarning(page)).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');

  changing = false;
  while (await rows.count() < 3) {
    const loaded = await rows.count();
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(rows).toHaveCount(loaded + 1);
  }
  await rows.last().click();
  await expect(page.getByRole('heading', { name: subject })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await service.listThreads({ view: 'starred' })).items).toHaveLength(1);
});

for (const change of ['the result moves to Trash before the list reloads', 'the result moves to Trash before it reopens', 'the user opens another result', 'the user searches again', 'the user closes it', 'the mailbox switches']) test(`recovering a click after a lost star reply gives way when ${change}`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  await searchMiraPageByPage(page);
  const rows = page.locator('button.open-mail');
  const subjects = await rows.locator('.subject').allTextContents();
  const clicked = page.getByRole('heading', { name: subjects[2] });
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items.filter(item => item.subject === subjects[2]);
  const star = await loseReply(page, 'starred');
  await page.getByRole('button', { name: `Star ${subjects[0]}`, exact: true }).click();
  await star.saved;
  const first = await holdConversation(page);
  await rows.last().click();
  await first.reading;
  const recovery = change === 'the result moves to Trash before the list reloads'
    ? hold(request => new URL(request.url()).searchParams.get('q')?.startsWith('from:') ?? false)
    : hold(isConversationRead);
  await page.route('**/api/v1/threads**', recovery.handle);
  star.release();
  await expect(starWarning(page)).toBeVisible();
  first.releaseOpen();
  await recovery.reached;
  if (change.startsWith('the result moves to Trash')) {
    await service.updateThreads({ ids: [id], set: { folder: 'trash' } });
    recovery.release();
    await expect(starWarning(page)).toBeVisible();
    // The list keeps its loaded pages while the click waits for it.
    await expect(rows).toHaveCount(change === 'the result moves to Trash before the list reloads' ? 2 : 1);
    await expect(rows.filter({ hasText: subjects[2] })).toHaveCount(0);
  } else if (change === 'the user opens another result') {
    await rows.nth(1).click();
    await expect(page.getByRole('heading', { name: subjects[1] })).toBeVisible();
    recovery.release();
  } else if (change === 'the user searches again') {
    const search = page.getByRole('searchbox');
    await search.fill('subject:schedule');
    await search.press('Enter');
    recovery.release();
    await expect(page.getByRole('button', { name: 'Star Project schedule' }).or(page.getByRole('button', { name: 'Unstar Project schedule' }))).toBeEnabled();
  } else if (change === 'the user closes it') {
    recovery.release();
    await expect(clicked).toBeVisible();
    await page.getByRole('button', { name: 'Back to list' }).click();
  } else {
    const session = await service.getSession();
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const other = (await service.listMailboxes({})).items.find(box => box.id !== session.mailbox!.id)!;
    await service.updateMailbox(session.mailbox!.id, { ownerUserId: next.id });
    await service.updateMailbox(other.id, { ownerUserId: session.user.id });
    recovery.release();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByText('No conversations here.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  }
  await expectRequestsToStop(page);
  await expect(clicked).toHaveCount(0);
  if (change === 'the user opens another result') await expect(page.getByRole('heading', { name: subjects[1] })).toBeVisible();
});

test('a delayed star does not reopen a result the user has closed', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
  await service.updateThreads({ ids: [plan.id], set: { unread: false } });
  await searchMira(page);
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/session', async route => {
    checking.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await checking.promise;
  await page.getByRole('button', { name: planRow }).click();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
  await page.getByRole('button', { name: 'Back to list' }).click();
  release.resolve();
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeEnabled();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
  await starSurvivesReload(page);
});

for (const delayed of ['check', 'write']) test(`a star with a delayed ${delayed} and an opened result stays out of both mailboxes after a switch`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const session = await service.getSession();
  const mailbox = session.mailbox!;
  const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
  const other = (await service.listMailboxes({})).items.find(box => box.id !== mailbox.id)!;
  const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
  await service.updateThreads({ ids: [plan.id], set: { unread: false } });
  await searchMira(page);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const star = (body: string | null) => !!body?.includes('starred');
  const writes: { context?: string; status: number }[] = [];
  page.on('response', response => {
    if (star(response.request().postData())) writes.push({ context: response.request().headers()['x-mail-context'], status: response.status() });
  });
  let holding = true;
  await page.route(delayed === 'check' ? '**/api/v1/session' : '**/api/v1/threads/update?bound=1', async route => {
    if (!holding) return route.fallback();
    holding = false;
    started.resolve();
    await release.promise;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await started.promise;
  await page.getByRole('button', { name: planRow }).click();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
  await service.updateMailbox(other.id, { ownerUserId: session.user.id });
  release.resolve();
  const context = encodeURIComponent(JSON.stringify([session.user.id, session.workspace.id, mailbox.id]));
  await expect.poll(() => writes).toEqual([{ context, status: 403 }]);
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByText('No conversations here.')).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 5_000 });
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
  expect(writes).toHaveLength(1);
  expect((await service.listThreads({ view: 'starred' })).items).toEqual([]);
  await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
  await service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
  expect((await service.listThreads({ view: 'starred' })).items).toEqual([]);
});

test.describe('Drive attachment ownership', () => {
  test.use({ drive: true });

  test('a save preparing its key across navigation keeps the original mailbox', async ({ page, origins }) => {
    const service = serviceAt(origins.appOrigin);
    const session = await service.getSession();
    const mailbox = session.mailbox!;
    const [plan] = (await service.listThreads({ view: 'inbox', q: 'floor' })).items;
    await service.updateThreads({ ids: [plan.id], set: { unread: false } });
    await page.goto('/');
    const search = page.getByRole('searchbox');
    await search.fill('floor');
    await search.press('Enter');
    await expect(page.locator('button.open-mail')).toHaveCount(1);
    await page.getByRole('button', { name: planRow }).click();
    // The message body moves the button when it loads.
    await expect(page.locator('iframe')).toBeVisible();
    await page.evaluate(() => {
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      crypto.subtle.digest = async (...args) => {
        crypto.subtle.digest = digest;
        await new Promise<void>(resolve => window.addEventListener('resume-save', () => resolve(), { once: true }));
        return digest(...args);
      };
    });
    await page.getByRole('button', { name: 'Save floor-plan-notes.txt to Drive' }).click();
    await page.getByRole('button', { name: 'Back to list' }).click();
    const inbox = page.getByRole('button', { name: 'Inbox', exact: true });
    if (!(await inbox.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
    await inbox.click();
    await expect(page.locator('button.open-mail')).toHaveCount(2);
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const other = (await service.listMailboxes({})).items.find(box => box.id !== mailbox.id)!;
    await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
    await service.updateMailbox(other.id, { ownerUserId: session.user.id });
    const save = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/save-to-drive'));
    await page.evaluate(() => window.dispatchEvent(new Event('resume-save')));
    const response = await save;
    expect(response.request().headers()['x-mail-context']).toBe(encodeURIComponent(JSON.stringify([session.user.id, session.workspace.id, mailbox.id])));
    expect(response.status()).toBe(403);
    await expect(page.getByText('No conversations here.')).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('a save still preparing its next key when the mailbox switches is not announced in the new one', async ({ page, origins }) => {
    const service = serviceAt(origins.appOrigin);
    const session = await service.getSession();
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const other = (await service.listMailboxes({})).items.find(box => box.id !== session.mailbox!.id)!;
    await page.goto('/');
    await page.getByRole('button', { name: planRow }).click();
    // The message body moves the button when it loads.
    await expect(page.locator('iframe')).toBeVisible();
    // An answer that names a later save makes the page work out a new key before it reports the save.
    await page.route('**/save-to-drive?bound=1', async route => {
      const response = await route.fetch();
      await page.evaluate(() => {
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        const resumed = new Promise<void>(resolve => window.addEventListener('resume-save', () => resolve(), { once: true }));
        let running = 0;
        crypto.subtle.digest = async (...args) => {
          running++;
          document.body.dataset.save = 'waiting';
          await resumed;
          const value = await digest(...args);
          running--;
          // The timer fires after the save has used its key, or has started the next digest.
          setTimeout(() => { if (!running) document.body.dataset.save = 'finished'; });
          return value;
        };
      });
      await route.fulfill({ response, headers: { ...response.headers(), 'idempotency-key': crypto.randomUUID() } });
    });
    await page.getByRole('button', { name: 'Save floor-plan-notes.txt to Drive' }).click();
    await expect(page.locator('body')).toHaveAttribute('data-save', 'waiting');
    await service.updateMailbox(session.mailbox!.id, { ownerUserId: next.id });
    await service.updateMailbox(other.id, { ownerUserId: session.user.id });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByText('No conversations here.')).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('resume-save')));
    await expect(page.locator('body')).toHaveAttribute('data-save', 'finished');
    await expect(page.getByText('floor-plan-notes.txt')).toHaveCount(0);
  });
});

test('failed detail reads leave unopened mail unread on the backend', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
  expect(plan.unread).toBe(true);
  await page.route(`**/api/v1/threads/${plan.id}?bound=1`, (route) => route.fulfill({ status: 503,
    json: { type: 'urn:kofra-mail:problem:unavailable', title: 'Detail temporarily unavailable', code: 'unavailable', status: 503 }, }), { times: 1 });
  await page.goto('/');
  await page.getByRole('button', { name: planRow }).click();
  await expect(page.getByRole('alert')).toHaveText('Detail temporarily unavailable');
  expect((await service.getThread(plan.id)).thread.unread).toBe(true);
});

test('draft revalidation preserves all loaded pages after an external mailbox change', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const session = await service.getSession();
  const input: DraftInput = { from: session.mailbox!.primaryAddress, to: [], cc: [], bcc: [], subject: '', body: '', attachments: [] };
  for (const subject of ['First saved draft', 'Second saved draft']) {
    await service.createDraft({ ...input, subject }, { idempotencyKey: crypto.randomUUID() });
  }
  await page.route(/\/api\/v1\/drafts(?:\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set('limit', '1');
    return route.continue({ url: url.href });
  });
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  const draftsNav = page.getByRole('button', { name: 'Drafts', exact: true });
  if (!(await draftsNav.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await draftsNav.click();
  const list = page.getByRole('list', { name: 'Drafts', exact: true });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await service.createLabel({ name: 'External draft refresh' }, { idempotencyKey: crypto.randomUUID() });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#mail-nav').getByText('External draft refresh', { exact: true })).toHaveCount(1);
  await expect(list.getByRole('listitem')).toHaveCount(2);
});

test('loads the next page using the opaque cursor for the same inbox query', async ({ page }) => {
  const requests: URL[] = [];
  await page.route('**/api/v1/threads?*', async (route) => {
    const url = new URL(route.request().url());
    requests.push(new URL(url));
    url.searchParams.set('limit', '1');
    await route.continue({ url: url.href });
  });
  await page.goto('/');
  await expect(page.getByRole('list', { name: 'Inbox', exact: true }).getByRole('listitem')).toHaveCount(1);
  const more = page.getByRole('button', { name: 'Load more' });
  await more.focus();
  await more.press('Enter');
  await expect(page.getByRole('list', { name: 'Inbox', exact: true }).getByRole('listitem')).toHaveCount(2);
  expect(requests[0].searchParams.get('cursor')).toBeNull();
  expect(requests[1].searchParams.get('cursor')).toBeTruthy();
  expect(requests[1].searchParams.get('view')).toBe('inbox');
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  const later = page.getByRole('list', { name: 'Inbox', exact: true }).getByRole('listitem').nth(1).locator('button.open-mail');
  await expect(later).toBeFocused();
  const id = await later.getAttribute('id');
  expect(id).toBeTruthy();
  const counts = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/views');
  await later.click();
  await page.getByRole('button', { name: 'Back to list' }).click();
  await expect(page.locator(`#${id}`)).toBeFocused();
  await expect(page.getByRole('list', { name: 'Inbox', exact: true }).getByRole('listitem')).toHaveCount(2);
  expect(requests).toHaveLength(2);
  expect((await counts).ok()).toBe(true);
  const revalidation = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/threads');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect((await revalidation).ok()).toBe(true);
  const laterRow = page.getByRole('list', { name: 'Inbox', exact: true }).getByRole('listitem').nth(1);
  await laterRow.getByRole('button', { name: /^Star / }).click();
  await expect(laterRow.getByRole('button', { name: /^Unstar / })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator(`#${id}`)).toBeVisible();
});

test('preserves unsaved draft during CSRF recovery, while outbound controls stay unavailable', async ({ page, origins }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'New message' });
  await expect(editor.getByText('Sending not available yet')).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await expect(editor.getByLabel('Upload attachments')).toBeDisabled();
  await expect(editor.getByRole('button', { name: 'Attach from Drive' })).toBeDisabled();
  await expect(page.getByRole('dialog', { name: 'Attach from Drive' })).toHaveCount(0);
  const service = serviceAt(origins.appOrigin);
  const before = await service.getSession();
  const subject = 'CSRF recovery draft';
  const text = 'This body has not been saved yet.';
  await editor.getByLabel('Subject').fill(subject);
  await editor.getByLabel('Message body').fill(text);
  await page.route('**/api/v1/drafts', (route) => route.continue({
    headers: { ...route.request().headers(), 'x-csrf-token': 'invalid-fixture-token' },
  }), { times: 1 });
  // This route stays. When the one-time route above ends, Playwright turns interception off and can miss the session read that follows.
  await page.route('**/api/v1/session', (route) => route.continue());
  const denied = page.waitForResponse((response) => response.url().endsWith('/api/v1/drafts') && response.status() === 403);
  const renewed = page.waitForResponse((response) => response.url().endsWith('/api/v1/session') && response.ok(), { timeout: 5_000 }).catch(() => null);
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  expect(await (await denied).json()).toMatchObject({ code: 'csrf_failed' });
  expect((await service.getSession()).mailbox?.id).toBe(before.mailbox?.id);
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('Message body')).toHaveValue(text);
  await expect(editor.getByRole('alert')).toContainText('Try again');
  expect(await renewed).not.toBeNull();
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(editor).toBeHidden();
  expect((await service.listDrafts({})).items.find((draft) => draft.subject === subject)?.body).toBe(text);

  const nextOwner = (await service.listMembers({})).items.find((member) => !member.hasMailbox && member.id !== before.user.id);
  expect(nextOwner).toBeTruthy();
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await editor.getByLabel('Message body').fill('New edits before a real transfer.');
  await page.route('**/api/v1/drafts', async (route) => {
    await service.updateMailbox(before.mailbox!.id, { ownerUserId: nextOwner!.id });
    await route.continue({ headers: { ...route.request().headers(), 'x-csrf-token': 'invalid-fixture-token' } });
  }, { times: 1 });
  const transferred = page.waitForResponse((response) => response.url().endsWith('/api/v1/drafts') && response.status() === 403);
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  expect(await (await transferred).json()).toMatchObject({ code: 'csrf_failed' });
  await expect(editor).toBeHidden();
  await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeDisabled();
});

const sessionTimeout = 'Mail session check timed out';

const focusCheck = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event('focus')); });

async function timeOutSessionCheck(page: Page, expectedAlert = sessionTimeout, trigger = focusCheck) {
  const check = hold(request => request.url().endsWith('/api/v1/session'));
  await page.route('**/api/v1/session', check.handle, { times: 1 });
  const aborted = page.waitForEvent('requestfailed', request => request.url().endsWith('/api/v1/session'));
  try {
    await trigger(page);
    await check.reached;
    await page.clock.fastForward(10_500);
  } finally { check.release(); }
  await aborted;
  await expect(page.getByRole('alert')).toHaveText(expectedAlert);
}

for (const { name, repeat, beforeRetry, duringRetry } of [
  { name: 'clean retry' },
  { name: 'another deadline', repeat: true },
  { name: 'read error before another deadline', repeat: true, beforeRetry: 'Could not open conversation' },
  // The same wording can belong to a newer operation.
  { name: 'read error during retry', duringRetry: sessionTimeout },
]) test(`Inbox focus check after a timeout: ${name}`, async ({ page }) => {
  // A changed count proves the page applied the fresh views response.
  await page.route('**/api/v1/views?bound=1', async route => {
    const views: ViewList = await (await route.fetch()).json();
    views.items.find(item => item.view === 'inbox')!.unreadThreads = 99;
    await route.fulfill({ json: views });
  }, { times: 1 });
  await page.goto('/');
  await expect(page.locator('#count-inbox')).toHaveText('99 unread');
  await page.clock.install();
  await timeOutSessionCheck(page);
  const alert = page.getByRole('alert');
  async function failOpen(title: string) {
    await page.route('**/api/v1/threads/*?*', route => route.fulfill({
      status: 503, json: { ...unavailable.json, title },
    }));
    const failed = page.waitForResponse('**/api/v1/threads/*?*');
    await page.getByRole('button', { name: planRow }).click();
    expect((await failed).status()).toBe(503);
    await expect(alert).toHaveText(title);
  }
  if (beforeRetry) await failOpen(beforeRetry);
  if (repeat) await timeOutSessionCheck(page, beforeRetry);

  const views = hold(request => request.url().endsWith('/api/v1/views?bound=1'));
  await page.route('**/api/v1/views?bound=1', views.handle);
  const session = page.waitForResponse('**/api/v1/session');
  const counts = page.waitForResponse('**/api/v1/views?bound=1');
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    expect((await session).status()).toBe(200);
    await views.reached;
    await expect(alert).toHaveText(beforeRetry ?? sessionTimeout);
    if (duringRetry) await failOpen(duringRetry);
  } finally { views.release(); }
  expect((await counts).status()).toBe(200);
  await expect(page.locator('#count-inbox')).toHaveText('2 unread');
  const operationError = duringRetry ?? beforeRetry;
  if (operationError) await expect(alert).toHaveText(operationError);
  else await expect(alert).toHaveCount(0);
});

test.describe('session timeout announcements', () => {
  test.use({ sending: true });

  test('announces consecutive focus deadlines once and keeps polling quiet', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await page.clock.install();
    const failSends = (route: Route) => route.fulfill(unavailable);
    await page.route('**/api/v1/sends', failSends);
    await openView(page, 'Sent');
    await expect(page.getByRole('heading', { name: 'Sent', exact: true })).toBeFocused();
    await expect(page.getByText('Could not load send activity. Refresh to try again.')).toBeVisible();
    const search = page.getByRole('searchbox');
    await search.focus();
    await expect(search).toBeFocused();

    const announcements = await page.locator('#mail-content').evaluateHandle(main => {
      const messages: string[] = [];
      new MutationObserver(records => {
        const alerts = new Set<Element>();
        for (const { target, addedNodes } of records) {
          const element = target instanceof Element ? target : target.parentElement;
          const alert = element?.closest('[role="alert"]');
          if (alert) alerts.add(alert);
          for (const node of addedNodes) {
            if (node instanceof Element && node.matches('[role="alert"]')) alerts.add(node);
          }
        }
        for (const alert of alerts) {
          if (main.contains(alert) && alert.textContent) messages.push(alert.textContent);
        }
      }).observe(main, { childList: true, characterData: true, subtree: true });
      return messages;
    });
    const alert = page.getByRole('alert');
    const recorded = () => announcements.jsonValue();

    await timeOutSessionCheck(page);
    expect(await recorded()).toEqual([sessionTimeout]);

    await timeOutSessionCheck(page);
    expect.soft(await recorded(), 'the second focus deadline changes the live alert once')
      .toEqual([sessionTimeout, sessionTimeout]);
    const afterFocus = await recorded();

    for (let poll = 0; poll < 2; poll++) {
      await timeOutSessionCheck(page, sessionTimeout, page => page.clock.fastForward(5_000));
      expect(await recorded()).toEqual(afterFocus);
      await expect(alert).toHaveCount(1);
      await expect(search).toBeFocused();
    }

    await page.unroute('**/api/v1/sends', failSends);
    await focusCheck(page);
    await expect(alert).toHaveCount(0);
    await expect(page.getByText('Could not load send activity. Refresh to try again.')).toHaveCount(0);
    await expect(search).toBeFocused();
    expect(await recorded()).toEqual(afterFocus);
  });
});

test('a completed search focuses the results heading', async ({ page }) => {
  await searchMira(page);
  await expect(page.getByRole('heading', { name: 'Search results' })).toBeFocused();
});

for (const outcome of ['success', 'error', 'cancellation', 'return to search']) test(`a current search respects a focus change (${outcome})`, async ({ page }) => {
  await page.goto('/');
  const mail = page.getByRole('main');
  await expect(mail).toHaveAttribute('aria-busy', 'false');
  if (outcome === 'cancellation') await page.clock.install();

  // Hold the final mailbox confirmation so the search has results ready to apply.
  const pending = Promise.withResolvers<Route>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  await page.route('**/api/v1/session', async route => {
    if (++reads !== 2) return route.continue();
    pending.resolve(route);
    await release.promise;
    if (outcome === 'error') await route.fulfill(unavailable);
    else await route.continue();
  });
  const search = page.getByRole('searchbox', { name: 'Search mail' });
  const from = mail.getByRole('button', { name: 'From', exact: true });
  const row = mail.getByRole('button', { name: planRow });
  try {
    await search.fill('floor');
    await page.keyboard.press('Enter');
    const held = await pending.promise;
    await expect(search).toBeFocused();
    await expect(row).toHaveCount(0);
    await from.focus();
    await expect(from).toBeFocused();
    if (outcome === 'return to search') {
      await page.keyboard.press('Enter');
      await expect(search).toBeFocused();
    }

    if (outcome === 'cancellation') {
      const cancelled = page.waitForEvent('requestfailed', request => request === held.request());
      await page.clock.fastForward(10_001);
      expect((await cancelled).failure()?.errorText).toBe('net::ERR_ABORTED');
      await expect(mail.getByRole('alert')).toHaveText(sessionTimeout);
    } else {
      release.resolve();
      const reply = await held.request().response();
      expect(reply?.status()).toBe(outcome === 'error' ? 503 : 200);
      if (outcome === 'error') await expect(mail.getByRole('alert')).toHaveText('Unavailable');
      else await expect(row).toBeVisible();
    }
    await expect(mail).toHaveAttribute('aria-busy', 'false');
    await expect.soft(outcome === 'return to search' ? search : from).toBeFocused({ timeout: 1_000 });
    if (outcome !== 'return to search') await page.keyboard.press('Enter');
    await page.keyboard.type('mira');
    await expect(search).toHaveValue('floor from:mira', { timeout: 1_000 });
  } finally { release.resolve(); }
});

test('rapid Enter keeps focus with the newest search when the earlier one finishes last', async ({ page }) => {
  await page.goto('/');
  const mail = page.getByRole('main');
  await expect(mail).toHaveAttribute('aria-busy', 'false');
  const matches = (request: Request) => new URL(request.url()).searchParams.get('q') === 'floor';
  const first = hold(matches, { saveFirst: true });
  await page.route('**/api/v1/threads?**', first.handle);

  const search = page.getByRole('searchbox', { name: 'Search mail' });
  const heading = mail.getByRole('heading', { name: 'Search results' });
  const schedule = mail.getByRole('button', { name: /^Mira Chen.*Project schedule/ });
  await search.fill('floor');
  await page.keyboard.press('Enter');
  try {
    await first.reached;
    await search.fill('subject:schedule');
    await page.keyboard.press('Enter');
    await expect(schedule).toBeVisible();
    await expect(heading).toBeFocused();
    await search.focus();
    const late = page.waitForResponse(response => matches(response.request()));
    first.release();
    await (await late).finished();
    await expectRequestsToStop(page);
    await page.keyboard.type(' next');
    await expect(search).toHaveValue('subject:schedule next');
    await expect(schedule).toBeVisible();
    await expect(mail.getByRole('button', { name: planRow })).toHaveCount(0);
  } finally { first.release(); }
});

async function holdSearchConfirmation(page: Page, outcome: 'late reply' | 'timeout' | 'failure') {
  await page.goto('/');
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  if (outcome === 'timeout') await page.clock.install();

  // Allow the initial check and hold the confirmation after the results arrive.
  const pending = Promise.withResolvers<Route>();
  let reads = 0;
  await page.route('**/api/v1/session', route => ++reads === 2 ? pending.resolve(route) : route.continue());
  const search = page.getByRole('searchbox', { name: 'Search mail' });
  await search.fill('floor');
  await search.press('Enter');
  return pending.promise;
}

async function settleSearch(page: Page, held: Route, outcome: 'late reply' | 'timeout') {
  if (outcome === 'timeout') {
    const cancelled = page.waitForEvent('requestfailed', request => request === held.request());
    await page.clock.fastForward(10_001);
    await cancelled;
  } else {
    await held.continue();
    const response = await held.request().response();
    expect(response?.status()).toBe(200);
    await response?.finished();
  }
  await expectRequestsToStop(page);
}

test.describe('search confirmation after hash navigation', () => {
  for (const place of ['Mail settings', 'Mail admin']) for (const outcome of ['late reply', 'timeout'] as const) {
    test(`${place} keeps focus after ${outcome}`, async ({ page }) => {
      const held = await holdSearchConfirmation(page, outcome);
      const settings = place === 'Mail settings';
      if (settings) {
        await page.getByRole('button', { name: 'Account menu' }).click();
        await page.getByRole('link', { name: place }).click();
      } else await openView(page, place);
      await expect(page.getByRole('heading', { name: settings ? place : 'Domains', exact: true })).toBeFocused();
      const field = settings ? page.getByLabel('Signature') : page.getByRole('searchbox');
      await field.fill('Dear Alex');
      await page.keyboard.press('Shift+Control+ArrowLeft');
      await settleSearch(page, held, outcome);
      await page.keyboard.type('Sam');
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(field).toBeFocused();
      await expect(field).toHaveValue('Dear Sam');

      await page.getByRole('button', { name: 'Back to mail' }).click();
      await expect(page.getByRole('heading', { name: 'Search results' })).toBeFocused();
      if (outcome === 'timeout') await page.getByRole('button', { name: 'Refresh mail' }).click();
      await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    });
  }
});

test('returning from settings before a failed confirmation leaves the new edit alone', async ({ page }) => {
  const held = await holdSearchConfirmation(page, 'failure');
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('link', { name: 'Mail settings' }).click();
  await expect(page.getByLabel('Signature')).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Search results' })).toBeFocused();
  const search = page.getByRole('searchbox');
  await search.fill('next');
  await held.fulfill(unavailable);
  await expect(page.getByText('Refresh mail to try the search again.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.keyboard.type(' query');
  await expect(search).toHaveValue('next query');
  await search.press('Enter');
  await expect(page.getByRole('heading', { name: 'Search results' })).toBeFocused();
  await expect(page.getByText('No conversations match your search.')).toBeVisible();
});

test('the current search still reports a confirmation timeout and focuses results', async ({ page }) => {
  const held = await holdSearchConfirmation(page, 'timeout');
  await settleSearch(page, held, 'timeout');
  await expect(page.getByRole('alert')).toHaveText(sessionTimeout);
  await expect(page.getByRole('heading', { name: 'Search results' })).toBeFocused();
});

for (const outcome of ['late reply', 'timeout'] as const) test(`an obsolete search leaves focus in Search mail after returning to Inbox (${outcome})`, async ({ page }) => {
  const held = await holdSearchConfirmation(page, outcome);
  const search = page.getByRole('searchbox', { name: 'Search mail' });
  await openView(page, 'Inbox');
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeFocused();
  await search.fill('next');
  await expect(search).toBeFocused();

  await settleSearch(page, held, outcome);
  // Send keys to the active element without refocusing the search box.
  await page.keyboard.type(' query');
  await expect.soft(search).toBeFocused();
  await expect(search).toHaveValue('next query');
});

test('Try again recovers when a mailbox confirmation never replies', async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await expect(search).toBeEnabled();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const session = await (await page.request.get('/api/v1/session')).json();
  await page.clock.install();

  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  let sessionReads = 0;
  await page.route('**/api/v1/session', async route => {
    if (++sessionReads !== 1) return route.fulfill({ json: session });
    first.resolve();
    await release.promise;
    // The browser may already have cancelled this held response.
    try { await route.fulfill({ json: { ...session, mailbox: null } }); }
    catch { /* The timed-out request is gone. */ }
    finally { settled.resolve(); }
  });
  await page.route('**/api/v1/threads/*?*', route => route.fulfill({
    status: 403,
    json: { type: 'urn:kofra-mail:problem:forbidden', title: 'Forbidden', status: 403, code: 'forbidden' },
  }));
  try {
    await page.getByRole('button', { name: planRow }).click();
    await first.promise;
    await expect(page.getByText('Checking your mailbox…')).toBeVisible();
    await page.clock.fastForward(10_001);
    const retry = page.getByRole('button', { name: 'Try again', exact: true });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(search).toBeEnabled();
    release.resolve();
    await settled.promise;
    await expect(search).toBeEnabled();
    await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toHaveCount(0);
    expect(sessionReads).toBe(2);
  } finally { release.resolve(); }
});

for (const outcome of ['success', 'failure']) test(`unmount during mailbox retry leaves no deadline or focus work (${outcome})`, async ({ page }) => {
  // Let the held transport finish even if the client has cancelled the read.
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = (input, init) => fetch(input, input === '/api/v1/session' ? { ...init, signal: undefined } : init);
  });
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const deadlines = await page.evaluateHandle(() => {
    const active = new Set<number>();
    const browser: Window = window;
    const { setTimeout, clearTimeout } = browser;
    browser.setTimeout = (fn, delay, ...args) => {
      const id = setTimeout(fn, delay, ...args);
      if (delay === 10_000) active.add(id);
      return id;
    };
    browser.clearTimeout = id => {
      if (id !== undefined) active.delete(id);
      clearTimeout(id);
    };
    return active;
  });
  await page.route('**/api/v1/threads/*?*', route => route.fulfill({
    status: 403,
    json: { type: 'urn:kofra-mail:problem:forbidden', title: 'Forbidden', status: 403, code: 'forbidden' },
  }));
  const pending = Promise.withResolvers<Route>();
  let reads = 0;
  await page.route('**/api/v1/session', route => {
    if (++reads === 2) return pending.resolve(route);
    return route.abort();
  });
  await page.getByRole('button', { name: planRow }).click();
  const retry = page.getByRole('button', { name: 'Try again', exact: true });
  await retry.click();
  const held = await pending.promise;
  await expect(retry).toBeDisabled();
  await retry.dispatchEvent('click');
  expect(await deadlines.evaluate(active => active.size)).toBe(1);

  // A failed SvelteKit navigation replaces the page without destroying the JS context.
  await page.route('**/__data.json*', route => route.fulfill({ status: 500, json: { message: 'Page replaced' } }));
  await page.locator('#mail-content').evaluate(main => {
    const link = document.createElement('a');
    link.href = '/';
    main.append(link);
    link.click();
  });
  await expect(page.getByRole('heading', { name: 'Page replaced' })).toBeVisible();
  expect.soft(await deadlines.evaluate(active => active.size)).toBe(0);
  if (outcome === 'success') await held.continue();
  else await held.abort();
  const response = await held.request().response();
  expect(response?.status()).toBe(outcome === 'success' ? 200 : undefined);
  await response?.finished();
  await expectRequestsToStop(page);
  expect(await deadlines.evaluate(active => active.size)).toBe(0);
  expect(errors).toEqual([]);
  expect(reads).toBe(2);
});

test('restores expired draft edits only for the same verified mailbox binding', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const before = await service.getSession();
  const mailbox = before.mailbox!;
  const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
  const replied = (await service.getThread(plan.id)).messages[0];
  const editor = page.getByRole('dialog', { name: 'New message' });
  const compose = page.getByRole('button', { name: 'Compose', exact: true });
  await page.goto('/');
  await page.getByRole('button', { name: planRow }).click();
  // The message body moves the button when it loads.
  await expect(page.locator('iframe')).toBeVisible();
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await editor.getByLabel('To', { exact: true }).fill('draft-recipient@example.com');
  await editor.getByLabel('Subject').fill('Unsaved reply');
  await editor.getByLabel('Message body').fill('Reply text before session expiry.');
  await expireSession(page);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('To', { exact: true })).toHaveValue('draft-recipient@example.com');
  await expect(editor.getByLabel('Subject')).toHaveValue('Unsaved reply');
  await expect(editor.getByLabel('Message body')).toHaveValue('Reply text before session expiry.');
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await service.listDrafts({})).items.find((item) => item.subject === 'Unsaved reply')?.inReplyTo).toBe(replied.id);

  await compose.click();
  await editor.getByLabel('Message body').fill('Do not carry this edit into a different mailbox.');
  await expireSession(page);
  const nextOwner = (await service.listMembers({})).items.find((member) => !member.hasMailbox && member.id !== before.user.id);
  expect(nextOwner).toBeTruthy();
  await service.updateMailbox(mailbox.id, { ownerUserId: nextOwner!.id });
  const replacement = await service.createMailbox({
    ownerUserId: before.user.id, displayName: before.user.name,
    primaryAddress: `replacement@${mailbox.primaryAddress.split('@').at(-1)}`,
  }, { idempotencyKey: crypto.randomUUID() });
  expect(replacement.id).not.toBe(mailbox.id);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(compose).toBeEnabled();
  await expect(editor).toHaveCount(0);
  await compose.click();
  await expect(editor.getByLabel('To', { exact: true })).toHaveValue('');
  await expect(editor.getByLabel('Subject')).toHaveValue('');
  await expect(editor.getByLabel('Message body')).toHaveValue('');
});

test.describe('draft recovery with uploads', () => {
  test.use({ draftUploads: true });

  test('saves and reopens the same reply with the edited sender and replacement file after a 401', async ({ page, origins }) => {
    const service = serviceAt(origins.appOrigin);
    const { input, saved } = await existingReply(service);
    const old = await service.createUpload({ name: 'old.txt', type: 'text/plain', bytes: new Blob(['old']) }, { idempotencyKey: crypto.randomUUID() });
    await service.replaceDraft(saved.id, { ...input, attachments: [{ kind: 'upload', uploadId: old.id }] }, { ifMatch: saved.revision });
    await page.goto('/');
    const editor = await openSavedDraft(page, saved.subject);
    const from = editor.getByRole('combobox', { name: 'From', exact: true });
    await from.selectOption('hello@example.com');
    await editor.getByRole('button', { name: 'Remove old.txt' }).click();
    const uploaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/uploads');
    await editor.getByLabel('Upload attachments').setInputFiles({ name: 'new.txt', mimeType: 'text/plain', buffer: Buffer.from('new') });
    const replacement = await (await uploaded).json();
    await expect(editor.getByText('new.txt')).toBeVisible();
    await expireSession(page);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(from).toHaveValue('hello@example.com');
    await expect(editor.getByRole('listitem')).toHaveText(['new.txt']);
    const { violations } = await new AxeBuilder({ page }).exclude('iframe').analyze();
    expect(violations.filter(item => item.impact === 'serious' || item.impact === 'critical')).toEqual([]);
    await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect((await service.listDrafts({})).items).toMatchObject([{ id: saved.id, inReplyTo: input.inReplyTo, from: 'hello@example.com',
      attachments: [{ kind: 'upload', uploadId: replacement.id, name: 'new.txt' }] }]);
    await page.reload();
    await openSavedDraft(page, saved.subject);
    await expect(from).toHaveValue('hello@example.com');
    await expect(editor.getByRole('listitem')).toHaveText(['new.txt']);
  });

  test('retains sender and file edits alone for the same user and forgets them for a different user', async ({ page, origins }) => {
    const service = serviceAt(origins.appOrigin);
    const session = await service.getSession();
    await page.goto('/');
    const compose = page.getByRole('button', { name: 'Compose', exact: true });
    await compose.click();
    const editor = page.getByRole('dialog', { name: 'New message' });
    const from = editor.getByRole('combobox', { name: 'From', exact: true });
    const original = await from.inputValue();
    expect(original).not.toBe('hello@example.com');
    await from.selectOption('hello@example.com');
    await expireSession(page);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(from).toHaveValue('hello@example.com');
    await from.selectOption(original);
    await editor.getByLabel('Upload attachments').setInputFiles({ name: 'private.txt', mimeType: 'text/plain', buffer: Buffer.from('file') });
    await expect(editor.getByText('private.txt')).toBeVisible();
    await expireSession(page);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(editor.getByText('private.txt')).toBeVisible();
    await from.selectOption('hello@example.com');
    await expireSession(page);
    const transferred = await service.updateMailbox(session.mailbox!.id, { ownerUserId: 'new-admin' });
    expect(transferred.ownerUserId).not.toBe(session.user.id);
    await expect(service.listThreads({ view: 'inbox' })).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    expect((await page.request.post('/__fixture/sign-in-new-admin')).status()).toBe(204);
    const signedIn = page.waitForResponse('**/api/v1/session');
    const reads = ['threads', 'labels', 'views', 'identities', 'settings'].map(name =>
      page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/${name}`));
    await page.getByRole('button', { name: 'Try again' }).click();
    const response = await signedIn;
    expect(response.status()).toBe(200);
    const owner = await response.json();
    expect(owner.user.id).toBe(transferred.ownerUserId);
    expect(owner.workspace.id).toBe(session.workspace.id);
    expect(owner.mailbox.id).toBe(session.mailbox!.id);
    await expect(compose).toBeEnabled();
    await expect(editor).toHaveCount(0);
    await compose.click();
    for (const read of await Promise.all(reads)) expect(read.status()).toBe(200);
    await expect(from).toHaveValue(original);
    await expect(editor.getByRole('listitem')).toHaveCount(0);
  });
});

for (const action of ['Reply', 'Forward']) test(`${action} saves the same draft after a session expiry as without one`, async ({ page }) => {
  await page.goto('/');
  const editor = page.getByRole('dialog', { name: 'New message' });
  const saved = async (expire: boolean) => {
    await page.getByRole('button', { name: planRow }).click();
    // The message body moves the button when it loads.
    await expect(page.locator('iframe')).toBeVisible();
    await page.getByRole('button', { name: action, exact: true }).click();
    await editor.getByLabel('Subject').fill('Edited subject');
    if (expire) {
      await expireSession(page);
      await page.getByRole('button', { name: 'Try again' }).click();
    }
    const request = page.waitForRequest((sent) => new URL(sent.url()).pathname === '/api/v1/drafts' && sent.method() === 'POST');
    await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
    return (await request).postDataJSON();
  };
  const expected = await saved(false);
  await page.reload();
  expect(await saved(true)).toEqual(expected);
});

test('restores all saved-draft fields and replaces the original draft', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { input, saved } = await existingReply(service);
  await page.goto('/');
  const editor = await openSavedDraft(page, saved.subject);
  const edits = { To: 'edited-to@example.com', Cc: 'edited-cc@example.com', Bcc: 'edited-bcc@example.com',
    Subject: 'Edited reply', 'Message body': 'Edits made before expiry.' };
  for (const [field, value] of Object.entries(edits)) await editor.getByLabel(field, { exact: true }).fill(value);
  await expireSession(page);
  await page.getByRole('button', { name: 'Try again' }).click();
  for (const [field, value] of Object.entries(edits)) await expect(editor.getByLabel(field, { exact: true })).toHaveValue(value);
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(editor).toHaveCount(0);
  const drafts = (await service.listDrafts({})).items;
  expect(drafts).toHaveLength(1);
  expect(drafts[0]).toMatchObject({ id: saved.id, inReplyTo: input.inReplyTo, subject: edits.Subject, body: edits['Message body'],
    to: [{ email: edits.To }], cc: [{ email: edits.Cc }], bcc: [{ email: edits.Bcc }] });
  expect(drafts[0].revision).not.toBe(saved.revision);
});

test('restored saved draft retains If-Match and exposes a concurrent edit conflict', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { input, saved } = await existingReply(service);
  await page.goto('/');
  const editor = await openSavedDraft(page, saved.subject);
  const body = 'Local unsaved edit.';
  await editor.getByLabel('Message body').fill(body);
  await expireSession(page);
  const external = await service.replaceDraft(saved.id, { ...input, body: 'Concurrent saved edit.' }, { ifMatch: saved.revision });
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(editor.getByLabel('Message body')).toHaveValue(body);
  const response = page.waitForResponse((res) => /\/api\/v1\/drafts(?:\/[^/?]+)?$/.test(new URL(res.url()).pathname) && res.request().method() !== 'GET');
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  const write = await response;
  expect(write.status()).toBe(412);
  expect(write.request().method()).toBe('PUT');
  expect(write.request().headers()['if-match']).toBe(saved.revision);
  await expect(editor.getByRole('alert')).toContainText('This draft changed elsewhere');
  await expect(editor.getByLabel('Message body')).toHaveValue(body);
  expect((await service.listDrafts({})).items).toEqual([external]);
});

test('restores edits as a new draft when another context deletes the original during expiry', async ({ page, browser, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { saved } = await existingReply(service);
  await page.goto('/');
  const editor = await openSavedDraft(page, saved.subject);
  const body = 'Recover these edits despite the deletion.';
  await editor.getByLabel('Message body').fill(body);
  await expireSession(page);
  const other = await browser.newContext();
  try {
    const session = await other.request.get(`${origins.appOrigin}/api/v1/session`);
    expect(session.ok()).toBe(true);
    const { csrfToken } = await session.json();
    const removed = await other.request.delete(`${origins.appOrigin}/api/v1/drafts/${saved.id}`, {
      headers: { Origin: origins.appOrigin, 'X-CSRF-Token': csrfToken, 'If-Match': saved.revision },
    });
    expect(removed.status()).toBe(204);
  } finally { await other.close(); }
  let oldReads = 0;
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === `/api/v1/drafts/${saved.id}`) oldReads++;
  });
  const missing = page.waitForResponse((response) => response.request().method() === 'GET' &&
    new URL(response.url()).pathname === `/api/v1/drafts/${saved.id}`);
  await page.getByRole('button', { name: 'Try again' }).click();
  expect((await missing).status()).toBe(404);
  await expect(editor.getByLabel('Message body')).toHaveValue(body);
  const created = page.waitForResponse((response) => response.url().endsWith('/api/v1/drafts') && response.request().method() === 'POST');
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  expect((await created).status()).toBe(201);
  await expect(editor).toHaveCount(0);
  expect(oldReads).toBe(1);
  const drafts = (await service.listDrafts({})).items;
  expect(drafts).toHaveLength(1);
  expect(drafts[0].id).not.toBe(saved.id);
  expect(drafts[0].body).toBe(body);
});

test('retains a new unsaved draft whose only content is a Bcc recipient', async ({ page, origins }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'New message' });
  await editor.getByRole('button', { name: 'Cc and Bcc' }).click();
  await editor.getByLabel('Bcc', { exact: true }).fill('only-bcc@example.com');
  await expireSession(page);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(editor.getByLabel('Bcc', { exact: true })).toHaveValue('only-bcc@example.com');
  for (const name of ['To', 'Cc', 'Subject', 'Message body']) await expect(editor.getByLabel(name, { exact: true })).toHaveValue('');
  expect((await serviceAt(origins.appOrigin).listDrafts({})).items).toEqual([]);
});

for (const outcome of ['the same mailbox', 'another mailbox', 'no mailbox']) for (const retried of [false, true]) {
  test(`a refused save that recovers to ${outcome}${retried ? ' after a failed session read' : ''} ${outcome === 'the same mailbox' ? 'keeps' : 'drops'} the unsaved text`, async ({ page, origins }) => {
    const service = serviceAt(origins.appOrigin);
    const { user, mailbox } = await service.getSession();
    const next = (await service.listMembers({})).items.find((member) => !member.hasMailbox)!;
    const other = (await service.listMailboxes({})).items.find((box) => box.id !== mailbox!.id)!;
    const edits = { To: 'unsaved-to@example.com', Subject: 'Unsaved subject', 'Message body': 'Text typed before the refusal.' };
    const editor = page.getByRole('dialog', { name: 'New message' });
    const compose = page.getByRole('button', { name: 'Compose', exact: true });
    await page.goto('/');
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    await compose.click();
    for (const [field, value] of Object.entries(edits)) await editor.getByLabel(field, { exact: true }).fill(value);
    const writes: number[] = [];
    page.on('response', (response) => {
      if (response.request().method() !== 'GET' && response.url().includes('/api/v1/drafts')) writes.push(response.status());
    });
    await page.route('**/api/v1/drafts', async (route) => {
      await service.updateMailbox(mailbox!.id, { ownerUserId: next.id });
      const response = await route.fetch();
      if (outcome === 'the same mailbox') await service.updateMailbox(mailbox!.id, { ownerUserId: user.id });
      if (outcome === 'another mailbox') await service.updateMailbox(other.id, { ownerUserId: user.id });
      await route.fulfill({ response });
    }, { times: 1 });
    if (retried) await page.route('**/api/v1/session', (route) => route.fulfill({ status: 500, json: {
      type: 'about:blank', title: 'Internal error', status: 500, code: 'internal',
    } }), { times: 1 });
    const checked = page.waitForResponse('**/api/v1/session');
    await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
    await checked;
    if (retried) {
      await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
      await expect(editor).toHaveCount(0);
      await expect(compose).toBeDisabled();
      await page.getByRole('button', { name: 'Try again', exact: true }).click();
    }

    if (outcome === 'the same mailbox') {
      await expect(editor).toBeVisible();
      for (const [field, value] of Object.entries(edits)) await expect(editor.getByLabel(field, { exact: true })).toHaveValue(value);
      expect(writes).toEqual([403]);
      expect((await service.listDrafts({})).items).toEqual([]);
      await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
      await expect(editor).toHaveCount(0);
      expect(writes).toEqual([403, 201]);
      expect((await service.listDrafts({})).items).toMatchObject([{ to: [{ email: edits.To }], subject: edits.Subject, body: edits['Message body'] }]);
      return;
    }
    const expectBlankCompose = async () => {
      await compose.click();
      for (const field of Object.keys(edits)) await expect(editor.getByLabel(field, { exact: true })).toHaveValue('');
    };
    if (outcome === 'another mailbox') {
      await expect(page.getByText('No conversations here.')).toBeVisible();
      await expect(editor).toHaveCount(0);
      await expectBlankCompose();
      await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
    } else await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeVisible();
    await service.updateMailbox(mailbox!.id, { ownerUserId: user.id });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    await expect(editor).toHaveCount(0);
    await expectBlankCompose();
    expect(writes).toEqual([403]);
    expect((await service.listDrafts({})).items).toEqual([]);
  });
}

test('edits to a saved draft survive a second refusal while the mailbox recovers', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { input, saved } = await existingReply(service);
  await page.goto('/');
  const editor = await openSavedDraft(page, saved.subject);
  const body = 'Edits refused twice.';
  await editor.getByLabel('Message body').fill(body);
  const refuse = { status: 403, json: { type: 'urn:kofra-mail:problem:forbidden', title: 'Forbidden', status: 403, code: 'forbidden' } };
  await page.route(`**/api/v1/drafts/${saved.id}`, (route) => route.fulfill(refuse), { times: 1 });
  await page.route('**/api/v1/labels*', (route) => route.fulfill(refuse), { times: 1 });
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
  await expect(editor).toHaveCount(0);
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(editor.getByLabel('Message body')).toHaveValue(body);
  expect((await service.listDrafts({})).items).toEqual([saved]);
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await service.listDrafts({})).items).toMatchObject([{ id: saved.id, inReplyTo: input.inReplyTo, body }]);
});

test.describe('mailbox recovery after an accepted write', () => {
  test.use({ sending: true });

  for (const action of ['Save draft', 'Send']) for (const reply of ['lost', 'delayed']) {
    test(`${action} happens once when its reply is ${reply} across a refusal`, async ({ page, origins }) => {
      const service = serviceAt(origins.appOrigin);
      const sending = action === 'Send';
      const stored = async () => (await (sending ? service.listSends({}) : service.listDrafts({}))).items;
      const path = sending ? '**/api/v1/drafts/*/send' : '**/api/v1/drafts';
      const refused = { status: 403, json: { type: 'urn:kofra-mail:problem:forbidden', title: 'Forbidden', status: 403, code: 'forbidden' } };
      await page.goto('/');
      await page.getByRole('button', { name: 'Compose', exact: true }).click();
      const editor = page.getByRole('dialog', { name: 'New message' });
      await editor.getByLabel('To', { exact: true }).fill('friend@example.net');
      await editor.getByLabel('Message body').fill('Only once');
      const submit = editor.getByRole('button', { name: sending ? /^(Retry send|Send)$/ : 'Save draft', exact: true });
      const writes: string[] = [];
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith(sending ? '/send' : '/drafts')) {
          writes.push(request.headers()['idempotency-key']);
        }
      });
      if (reply === 'lost') {
        await page.route(path, async route => {
          expect((await route.fetch()).status()).toBe(sending ? 202 : 201);
          await route.abort();
        }, { times: 1 });
        await submit.click();
        await expect(editor.getByRole('alert')).toBeVisible();
        const [original] = await stored();
        await page.route(path, route => route.fulfill(refused), { times: 1 });
        const checked = page.waitForResponse('**/api/v1/session');
        await submit.click();
        await checked;
        await expect(editor.getByLabel('Message body')).toHaveValue('Only once');
        expect(writes).toHaveLength(2);
        await submit.click();
        await expect(editor).toHaveCount(0);
        expect(await stored()).toMatchObject([{ id: original.id }]);
        expect(writes).toEqual([writes[0], writes[0], writes[0]]);
      } else {
        const write = hold(() => true, { saveFirst: true });
        await page.route(path, write.handle);
        await submit.click();
        await write.reached;
        expect(await stored()).toHaveLength(1);
        await page.route('**/api/v1/views*', route => route.fulfill(refused), { times: 1 });
        const denied = page.waitForResponse('**/api/v1/views*');
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        expect((await denied).status()).toBe(403);
        // The fields stay disabled while the first Compose waits, so an enabled one is the reopened Compose.
        await expect(editor.getByLabel('Message body')).toBeEnabled();
        const answer = page.waitForResponse(path);
        write.release();
        expect((await answer).status()).toBe(sending ? 202 : 201);
        await expect(editor.getByLabel('Message body')).toHaveValue('Only once');
        const [original] = await stored();
        await submit.click();
        await expect(editor).toHaveCount(0);
        expect(await stored()).toMatchObject([{ id: original.id }]);
        expect(writes).toEqual([writes[0], writes[0]]);
      }
    });
  }
});

test('outbound, upload and undo routes return typed 501 without removing a draft', async ({ origins }) => {
  const api = createHttpMailService({
    baseUrl: `${origins.appOrigin}/api/v1`,
    fetch: (input, init) => {
      const request = new globalThis.Request(input, init);
      if (request.method !== 'GET') request.headers.set('Origin', origins.appOrigin);
      return fetch(request);
    },
  });
  const session = await api.getSession();
  expect(session.features.m3 ?? false).toBe(false);
  const input: DraftInput = { from: session.mailbox!.primaryAddress, to: [{ email: 'recipient@example.com' }], cc: [], bcc: [], subject: 'Not sent', body: '', attachments: [] };
  const key = () => ({ idempotencyKey: crypto.randomUUID() });
  const draft = await api.createDraft(input, key());
  for (const run of [
    () => api.sendDraft(draft.id, { ...key(), ifMatch: draft.revision }),
    () => api.createUpload({ name: 'local.txt', type: 'text/plain', bytes: new Blob(['upload']) }, key()),
    () => api.undoSend('missing-send', key()),
  ]) {
    await expect(run()).rejects.toMatchObject({ code: 'not_implemented', status: 501 });
  }
  expect(await api.getDraft(draft.id)).toMatchObject({ id: draft.id, revision: draft.revision });
});

for (const countsFirst of [false, true]) test(`search cannot archive a hit moved to Trash during refresh (counts first: ${countsFirst})`, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const hits = async (view: 'all' | 'trash') => service.listThreads({ view, q: 'floor' });
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('floor');
  await search.press('Enter');
  const results = page.locator('button.open-mail');
  await expect(results).toHaveCount(1);
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();
  await search.fill('unsent edits');

  const before = await hits('all');
  const [hit] = before.items;
  const labels = await service.listLabels();
  const writes: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/threads/update')) writes.push(request.method());
  });
  const first = Promise.withResolvers<void>();
  let replay = true;
  let pageRead = false;
  let countsRead = false;
  await page.route('**/api/v1/labels?bound=1', route => route.fulfill({ json: labels }), { times: 1 });
  await page.route('**/api/v1/threads?*', async route => {
    if (pageRead) return route.continue();
    pageRead = true;
    if (countsFirst) await first.promise;
    await route.fulfill({ json: before });
    if (!countsFirst) first.resolve();
    else replay = false;
  });
  await page.route('**/api/v1/views?bound=1', async route => {
    if (countsRead) return route.continue();
    countsRead = true;
    if (!countsFirst) await first.promise;
    await service.updateThreads({ ids: [hit.id], set: { folder: 'trash' } });
    await route.fulfill({ json: await service.listViews() });
    if (countsFirst) first.resolve();
    else replay = false;
  });
  const refresh = page.getByRole('button', { name: 'Refresh mail' });
  await refresh.click();
  await expect.poll(() => replay).toBe(false);
  await expect(refresh).toBeEnabled();
  const archive = page.getByRole('button', { name: 'Archive selected' });
  if (await archive.isVisible()) {
    await archive.click();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
  }
  expect(writes).toEqual([]);
  expect((await hits('trash')).items.map(item => item.id)).toEqual([hit.id]);
  expect((await hits('all')).items).toEqual([]);
  await expect(results).toHaveCount(0);
  await expect(page.getByText('No conversations match your search.')).toBeVisible();
});

async function searchMira(page: Page) {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(3);
}

async function trashInAnotherClient(browser: Browser, origin: string, subject = 'Floor plan revisions') {
  const context = await browser.newContext({ baseURL: origin });
  try {
    const page = await context.newPage();
    await page.goto('/');
    await page.locator('button.open-mail').filter({ hasText: subject }).click();
    await expect(page.getByRole('heading', { name: subject })).toBeVisible();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByText('Moved to Trash.')).toBeVisible();
  } finally { await context.close(); }
}

async function archiveFromSearch(page: Page, entry: 'result' | 'conversation', subject: string) {
  if (entry === 'result') {
    await page.getByRole('checkbox', { name: `Select ${subject}` }).check();
    await page.getByRole('button', { name: 'Archive selected' }).click();
    return;
  }
  await page.locator('button.open-mail').filter({ hasText: subject }).click();
  await expect(page.getByRole('heading', { name: subject })).toBeVisible();
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
}

async function holdArchive(page: Page) {
  const archive = hold(request => changeIn(request)?.folder === 'archive');
  await page.route('**/api/v1/threads/update?bound=1', archive.handle);
  return archive;
}

const movedAlert = (page: Page) => page.getByRole('alert').filter({ hasText: 'A conversation moved before your action finished' });

async function openInbox(page: Page, origin: string) {
  const service = serviceAt(origin);
  const { items } = await service.listThreads({ view: 'inbox' });
  const idOf = (subject: string) => items.find((item) => item.subject === subject)!.id;
  const [plan, schedule] = [idOf('Floor plan revisions'), idOf('Project schedule')];
  await service.updateThreads({ ids: [plan, schedule], set: { unread: false } });
  const listed = page.waitForResponse((response) => new URL(response.url()).searchParams.get('view') === 'inbox');
  await page.goto('/');
  await (await listed).finished();
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const writes: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/threads/update')) writes.push(request.postDataJSON().set.folder);
  });
  const folders = async (id: string) => (await service.getThread(id)).thread.folders;
  return { service, plan, schedule, writes, folders };
}

async function openTrash(page: Page) {
  const trash = page.locator('#mail-nav').getByRole('button', { name: 'Trash', exact: true });
  await expect(page.getByRole('searchbox')).toBeEnabled();
  if (!(await trash.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await trash.click();
  await expect(page.getByRole('heading', { name: 'Trash' })).toBeVisible();
}

const discardedAlert = (page: Page, place: string) => page.getByRole('alert').filter({ hasText: `This conversation was moved to ${place}` });

for (const failure of ['server rejection', 'lost reply']) test(`a star warning and a moved alert both stay when the waiting Archive finds its conversation in Trash (${failure})`, async ({ page, browser, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const [{ id }] = (await service.listThreads({ view: 'all', q: 'subject:schedule' })).items;
  await service.updateThreads({ ids: [id], set: { unread: false } });
  await searchMira(page);
  const [other] = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items
    .filter(item => !['Floor plan revisions', 'Project schedule'].includes(item.subject));
  await archiveFromSearch(page, 'result', other.subject);
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const changes = recordChanges(page);
  const star = await failChange(page, 'starred', async route => {
    if (failure === 'server rejection') return route.fulfill(unavailable);
    await route.fetch();
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await star.sent;
  const schedule = page.locator('button.open-mail').filter({ hasText: 'Project schedule' });
  await schedule.click();
  const heading = page.getByRole('heading', { name: 'Project schedule' });
  await expect(heading).toBeVisible();
  const archive = await holdArchive(page);
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  expect(changes).toEqual([{ starred: true }]);
  star.release();
  await expect(starWarning(page)).toBeVisible();
  await archive.reached;
  await trashInAnotherClient(browser, origins.appOrigin, 'Project schedule');
  archive.release();
  await expect(movedAlert(page)).toBeVisible();
  await expect(heading).toHaveCount(0);
  await expect(schedule).toHaveCount(0);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await expect(starWarning(page)).toBeVisible();
  await expect(movedAlert(page)).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(2);
  await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
  expect(changes).toEqual([{ starred: true }, { folder: 'archive' }]);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await expect(schedule).toHaveCount(0);
  expect((await service.getThread(id)).thread.folders).toEqual(['trash']);
  expect((await service.listThreads({ view: 'starred' })).items.map(item => item.subject)).toEqual(failure === 'lost reply' ? ['Floor plan revisions'] : []);
});

for (const outcome of ['server rejection', 'lost reply', 'success'] as const) test(`an Inbox Archive that waited for a star is refused once its conversation is in Trash (star: ${outcome})`, async ({ page, browser, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const { id, changes, releaseStar } = await openInboxWhileStarWaits(page, service, 'check');
  const star = await failChange(page, 'starred', async route => {
    if (outcome === 'success') return route.continue();
    if (outcome === 'server rejection') return route.fulfill(unavailable);
    await route.fetch();
    await route.abort('connectionreset');
  });
  releaseStar();
  await star.sent;
  const archive = await holdArchive(page);
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  expect(changes).toEqual([{ starred: true }]);
  star.release();
  await archive.reached;
  await trashInAnotherClient(browser, origins.appOrigin, 'Project schedule');
  archive.release();
  await expect(movedAlert(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Project schedule' })).toHaveCount(0);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await expect(starWarning(page)).toHaveCount(outcome === 'success' ? 0 : 1);
  await expect(movedAlert(page)).toBeVisible();
  await expect(page.getByText('Moved to Archive.')).toHaveCount(0);

  await openTrash(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('button.open-mail').filter({ hasText: 'Project schedule' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: `${outcome === 'server rejection' ? 'Star' : 'Unstar'} Floor plan revisions` })).toBeVisible();
  await expect(page.locator('button.open-mail').filter({ hasText: 'Project schedule' })).toHaveCount(0);
  expect((await service.getThread(id)).thread.folders).toEqual(['trash']);
  expect((await service.listThreads({ view: 'starred' })).items.map(item => item.subject)).toEqual(outcome === 'server rejection' ? [] : ['Floor plan revisions']);
  expect(changes).toEqual([{ starred: true }, { folder: 'archive' }]);
});

for (const target of ['the starred', 'another']) test(`a waiting Inbox Archive is dropped with a warning when ${target} conversation is already in Trash`, async ({ page, browser, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const subject = target === 'another' ? 'Project schedule' : 'Floor plan revisions';
  const items = (await service.listThreads({ view: 'inbox' })).items;
  const { id } = items.find(item => item.subject === subject)!;
  await service.updateThreads({ ids: items.map(item => item.id), set: { unread: false } });
  const changes = recordChanges(page);
  const releaseStar = await starThenSearch(page, 'from:mira@example.net');
  await openView(page, 'Inbox');
  await page.locator('button.open-mail').filter({ hasText: subject }).click();
  const heading = page.getByRole('heading', { name: subject });
  await expect(heading).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  await trashInAnotherClient(browser, origins.appOrigin, subject);
  releaseStar();
  await expect(page.getByRole('alert')).toContainText('changed before your action finished');
  await expect(heading).toHaveCount(0);
  await expect(page.locator('button.open-mail').filter({ hasText: subject })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await expect(page.locator('button.open-mail').filter({ hasText: subject })).toHaveCount(0);
  expect((await service.getThread(id)).thread.folders).toEqual(['trash']);
  expect(changes).toEqual([{ starred: true }]);
});

test('an Inbox Archive that is dropped after waiting for a star does not keep an earlier success', async ({ page, browser, origins }) => {
  const { plan, schedule, folders } = await openInbox(page, origins.appOrigin);
  const changes = recordChanges(page);
  await page.getByRole('checkbox', { name: 'Select Project schedule' }).check();
  await page.getByRole('button', { name: 'Archive selected' }).click();
  const success = page.getByText('Moved to Archive.');
  await expect(success).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const star = await failChange(page, 'starred', route => route.continue());
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await star.sent;
  await page.getByRole('button', { name: planRow }).click();
  const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
  await expect(heading).toBeVisible();
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  await trashInAnotherClient(browser, origins.appOrigin);
  await expect(success).toBeVisible();
  star.release();
  await expect(page.getByRole('alert')).toContainText('changed before your action finished');
  await expect(heading).toHaveCount(0);
  await expect(success).toHaveCount(0);
  expect(await folders(plan)).toEqual(['trash']);
  expect(await folders(schedule)).toEqual(['archive']);
  expect(changes).toEqual([{ folder: 'archive' }, { starred: true }]);
});

test('a failed star still warns beside an Inbox row found in Trash', async ({ page, origins }) => {
  const { service, plan, schedule, folders } = await openInbox(page, origins.appOrigin);
  const changes = recordChanges(page);
  await searchMira(page);
  const star = await failChange(page, 'starred', async route => {
    await route.fetch();
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await star.sent;
  await openView(page, 'Inbox');
  const row = page.locator('button.open-mail').filter({ hasText: 'Project schedule' });
  await expect(row).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await service.updateThreads({ ids: [schedule], set: { folder: 'trash' } });
  await row.click();
  await expect(discardedAlert(page, 'Trash')).toBeVisible();
  await expect(row).toHaveCount(0);
  star.release();
  await expect(starWarning(page)).toBeVisible();
  await expect(discardedAlert(page, 'Trash')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Unstar Floor plan revisions' })).toBeVisible();
  await expect(row).toHaveCount(0);
  expect(await folders(schedule)).toEqual(['trash']);
  expect(await folders(plan)).toEqual(['inbox']);
  expect(changes).toEqual([{ starred: true }]);
});

// Colour cannot change the order of requests, so these cases skip the other two projects.
const oncePerLayout = { tag: '@once-per-layout' };
const archiveOutcomes = ['succeeds', 'is refused'] as const;

async function clickDuringArchive(page: Page, browser: Browser, origin: string, { outcome, from = 'result', pages = 1, held = 'write', openFirst = false }: {
  outcome: typeof archiveOutcomes[number]; from?: 'result' | 'conversation'; pages?: 1 | 3; held?: 'write' | 'reply'; openFirst?: boolean;
}) {
  const service = serviceAt(origin);
  const items = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items;
  const archived = items.find(({ subject }) => subject === 'Floor plan revisions')!;
  const clicked = items.filter(item => item !== archived).at(-1)!;
  const { subject } = clicked;
  await service.updateThreads({ ids: [archived.id], set: { unread: false } });
  await service.updateThreads({ ids: [clicked.id], set: { unread: true } });
  if (pages === 1) await searchMira(page);
  else await searchMiraPageByPage(page);
  const rows = page.locator('button.open-mail');
  await expect(rows).toHaveCount(3);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');

  const changes = recordChanges(page);
  const refused = outcome === 'is refused';
  const archive = hold(request => changeIn(request)?.folder === 'archive', { saveFirst: held === 'reply' && !refused });
  await page.route('**/api/v1/threads/update?bound=1', archive.handle);
  await archiveFromSearch(page, from, archived.subject);
  await archive.reached;
  if (from === 'conversation') await page.getByRole('button', { name: 'Back to list' }).click();
  if (refused && held === 'reply') await trashInAnotherClient(browser, origin);

  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(`**/api/v1/threads/${clicked.id}?bound=1`, async route => {
    const response = await route.fetch();
    reading.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  const heading = page.getByRole('heading', { name: subject });
  await rows.filter({ hasText: subject }).click();
  await reading.promise;
  if (openFirst) {
    release.resolve();
    await expect(heading).toBeVisible();
  }
  if (refused && held === 'write') await trashInAnotherClient(browser, origin);

  async function expectOutcome() {
    await expect(movedAlert(page)).toHaveCount(refused ? 1 : 0);
    await expect(page.getByText('Moved to Archive.')).toHaveCount(refused ? 0 : 1);
  }
  async function expectSaved() {
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect(rows.filter({ hasText: archived.subject })).toHaveCount(0);
    expect((await service.getThread(archived.id)).thread.folders).toEqual([refused ? 'trash' : 'archive']);
    expect(changes).toEqual([{ folder: 'archive' }]);
  }
  return { service, items, archived, clicked, rows, heading, releaseArchive: archive.release, releaseRead: release.resolve, expectOutcome, expectSaved };
}

for (const outcome of archiveOutcomes) test.describe(`a search Archive that ${outcome} while another result loads`, oncePerLayout, () => {
  for (const [name, options] of [
    ['its read ends last', {}],
    ['its read ends before the Archive reply', { held: 'reply' }],
    ['it has already opened', { openFirst: true }],
    ['it is on a later page', { pages: 3 }],
    ['the Archive came from a conversation', { from: 'conversation' }],
  ] as const) test(`keeps the click when ${name}`, async ({ page, browser, origins }) => {
    const { service, clicked, rows, heading, releaseArchive, releaseRead, expectOutcome, expectSaved } =
      await clickDuringArchive(page, browser, origins.appOrigin, { outcome, ...options });
    if (name === 'its read ends before the Archive reply') {
      const checkedAgain = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/threads/${clicked.id}`)
        .then(() => page.waitForResponse(response => response.url().endsWith('/api/v1/session')));
      releaseRead();
      await (await checkedAgain).finished();
      releaseArchive();
    } else {
      const listed = page.waitForResponse(response => response.url().includes('/threads/update'))
        .then(() => page.waitForResponse(response => new URL(response.url()).searchParams.has('q')));
      releaseArchive();
      await (await listed).finished();
      await expectOutcome();
      await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
      releaseRead();
    }
    await expect(heading).toBeVisible();
    await expect.poll(async () => (await service.getThread(clicked.id)).thread.unread).toBe(false);
    await expectRequestsToStop(page);
    await expect(heading).toBeVisible();
    await expectOutcome();
    expect((await service.getThread(clicked.id)).thread.folders).toEqual(clicked.folders);
    await page.getByRole('button', { name: 'Back to list' }).click();
    await expect(rows).toHaveCount(outcome === 'succeeds' ? 3 : 2);
    await expectSaved();
  });

  for (const newer of ['opens Inbox', 'searches again', 'opens a third result']) test(`gives way when the user then ${newer}`, async ({ page, browser, origins }) => {
    const { items, archived, clicked, rows, heading, releaseArchive, releaseRead, expectSaved } =
      await clickDuringArchive(page, browser, origins.appOrigin, { outcome });
    const third = items.find(({ id }) => id !== archived.id && id !== clicked.id)!;
    let destination = page.getByRole('heading', { name: third.subject });
    if (newer === 'opens a third result') {
      releaseArchive();
      await rows.filter({ hasText: third.subject }).click();
    } else {
      const list = hold(request => new URL(request.url()).searchParams.get('q') === 'from:mira@example.net');
      await page.route('**/api/v1/threads?*', list.handle);
      releaseArchive();
      await list.reached;
      if (newer === 'opens Inbox') {
        await openView(page, 'Inbox');
        destination = page.getByRole('heading', { name: 'Inbox' });
      } else {
        const search = page.getByRole('searchbox');
        await search.fill('subject:schedule');
        await search.press('Enter');
        destination = page.getByRole('heading', { name: 'Search results' });
      }
      list.release();
    }
    await expect(destination).toBeVisible();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    releaseRead();
    await expectRequestsToStop(page);
    await expect(destination).toBeVisible();
    await expect(heading).toHaveCount(0);
    await expectSaved();
  });

  test('does not open a result that has moved to Trash', async ({ page, browser, origins }) => {
    const { service, clicked, rows, heading, releaseArchive, releaseRead, expectOutcome, expectSaved } =
      await clickDuringArchive(page, browser, origins.appOrigin, { outcome });
    await service.updateThreads({ ids: [clicked.id], set: { folder: 'trash' } });
    releaseArchive();
    await expect(rows).toHaveCount(outcome === 'succeeds' ? 2 : 1);
    releaseRead();
    await expectRequestsToStop(page);
    await expect(heading).toHaveCount(0);
    await expectOutcome();
    expect((await service.getThread(clicked.id)).thread.folders).toEqual(['trash']);
    await expectSaved();
  });
});

const unconfirmedOutcomes = ['loses its reply', 'is refused'] as const;

async function searchTwoOfThreeMiraPages(page: Page) {
  const recovery = { active: false };
  await page.route('**/api/v1/threads?*', route => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get('q')?.startsWith('from:')) return route.fallback();
    if (recovery.active) return route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:mailbox_restoring', title: 'Restoring', status: 503,
      code: 'mailbox_restoring', retryAfterSeconds: 60,
    } });
    url.searchParams.set('limit', '1');
    return route.continue({ url: url.href });
  });
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  const rows = page.locator('button.open-mail');
  await expect(rows).toHaveCount(1);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(rows).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Load more' })).toBeEnabled();
  return { rows, recovery };
}

async function clickBeforeUnconfirmedArchive(page: Page, browser: Browser, origin: string, { outcome, paused = false, from = 'result', readFirst = false, holdRead = holdConversation }: {
  outcome: typeof unconfirmedOutcomes[number]; paused?: boolean; from?: 'result' | 'conversation'; readFirst?: boolean; holdRead?: typeof holdConversation;
}) {
  const service = serviceAt(origin);
  const refused = outcome === 'is refused';
  const items = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items;
  const [archived, clicked] = items;
  await service.updateThreads({ ids: [archived.id], set: { folder: 'inbox', unread: false } });
  await service.updateThreads({ ids: [clicked.id], set: { unread: true } });
  const { rows, recovery } = await searchTwoOfThreeMiraPages(page);
  if (paused) {
    recovery.active = true;
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(page.getByRole('button', { name: 'Retry loading more' })).toBeEnabled();
  }
  const changes = recordChanges(page);
  const archive = refused ? await holdArchive(page) : await loseReply(page, 'folder');
  await archiveFromSearch(page, from, archived.subject);
  await ('saved' in archive ? archive.saved : archive.reached);
  if (from === 'conversation') await page.getByRole('button', { name: 'Back to list' }).click();
  if (refused && readFirst) await trashInAnotherClient(browser, origin, archived.subject);
  const { reading, releaseOpen } = await holdRead(page);
  await rows.filter({ hasText: clicked.subject }).click();
  await reading;
  if (refused && !readFirst) await trashInAnotherClient(browser, origin, archived.subject);

  const alert = refused ? movedAlert(page) : page.getByRole('alert').filter({ hasText: 'Failed to fetch' });
  const heading = page.getByRole('heading', { name: clicked.subject });
  async function finish() {
    if (readFirst) {
      const checkedAgain = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/threads/${clicked.id}`)
        .then(() => page.waitForResponse(response => response.url().endsWith('/api/v1/session')));
      releaseOpen();
      await (await checkedAgain).finished();
      archive.release();
    } else {
      archive.release();
      await expect(alert).toBeVisible();
      releaseOpen();
    }
  }
  async function pauseRecovery() {
    recovery.active = true;
    await finish();
    await expect(page.getByRole('button', { name: 'Retry search' })).toBeEnabled();
    await expectRequestsToStop(page);
    await expectHidden();
  }
  async function expectHidden() {
    await expect(rows).toHaveCount(0);
    await expect(heading).toHaveCount(0);
    await expect(alert).toBeVisible();
  }
  async function expectOpened() {
    await expect(heading).toBeVisible();
    await expect.poll(async () => (await service.getThread(clicked.id)).thread.unread).toBe(false);
    await expectRequestsToStop(page);
    await expect(heading).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(1);
    await expect(alert).toBeVisible();
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    expect((await service.getThread(clicked.id)).thread.folders).toEqual(clicked.folders);
    await page.getByRole('button', { name: 'Back to list' }).click();
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: clicked.subject })).toBeVisible();
  }
  async function expectSaved() {
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await expect(rows.filter({ hasText: archived.subject })).toHaveCount(0);
    await openView(page, refused ? 'Trash' : 'All mail');
    await expect(rows.filter({ hasText: archived.subject })).toHaveCount(1);
    expect((await service.getThread(archived.id)).thread.folders).toEqual([refused ? 'trash' : 'archive']);
    expect(changes).toEqual([{ folder: 'archive' }]);
  }
  return { service, items, archived, clicked, rows, recovery, alert, heading, finish, pauseRecovery, expectHidden, expectOpened, expectSaved,
    releaseArchive: archive.release, releaseRead: releaseOpen };
}

async function switchMailbox(service: ReturnType<typeof serviceAt>) {
  const session = await service.getSession();
  const mailbox = session.mailbox!;
  const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
  const other = (await service.listMailboxes({})).items.find(box => box.id !== mailbox.id)!;
  await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
  await service.updateMailbox(other.id, { ownerUserId: session.user.id });
  return async () => {
    await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
    await service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
  };
}

test.describe('a search Archive that loses its reply while another result loads', oncePerLayout, () => {
  test.slow();
  const outcome = 'loses its reply';
  for (const [name, options] of [
    ['its read ends last', {}],
    ['its read ends before the reply is lost', { readFirst: true }],
    ['the Archive came from a conversation', { from: 'conversation' }],
  ] as const) test(`keeps the click when ${name}`, async ({ page, browser, origins }) => {
    const { finish, expectOpened, expectSaved } = await clickBeforeUnconfirmedArchive(page, browser, origins.appOrigin, { outcome, ...options });
    await finish();
    await expectOpened();
    await expectSaved();
  });

  test('keeps the click on a later page when the mailbox changes once while the list reloads', async ({ page, browser, origins }) => {
    const { service, items, finish, expectOpened, expectSaved } = await clickBeforeUnconfirmedArchive(page, browser, origins.appOrigin, { outcome });
    const other = items[2];
    let changed = false;
    await page.route('**/api/v1/threads?*', async route => {
      const query = new URL(route.request().url()).searchParams;
      if (!changed && query.get('q') && query.get('cursor')) {
        changed = true;
        await service.updateThreads({ ids: [other.id], set: { starred: !other.starred } });
      }
      return route.fallback();
    });
    await finish();
    await expectOpened();
    expect(changed).toBe(true);
    await expectSaved();
  });

  for (const [place, hash, title] of [
    ['Mail settings', '#mail-settings', 'Mail settings'],
    ['Mail admin', '#mail-admin', 'Domains'],
  ] as const) test(`drops the click when the user enters ${place} while the list reloads`, async ({ page, browser, origins }) => {
    const { service, clicked, rows, heading, finish, expectSaved } = await clickBeforeUnconfirmedArchive(page, browser, origins.appOrigin, { outcome });
    const opens = recordOpens(page, clicked.id);
    const list = hold(request => new URL(request.url()).searchParams.get('q') === 'from:mira@example.net');
    await page.route('**/api/v1/threads?*', list.handle);
    await finish();
    await list.reached;
    await page.evaluate(hash => { location.hash = hash; }, hash);
    const entered = page.getByRole('heading', { name: title, exact: true });
    await expect(entered).toBeVisible();
    list.release();
    await expectRequestsToStop(page);
    await expect(entered).toBeVisible();
    await page.getByRole('button', { name: 'Back to mail' }).click();
    await expect(rows.filter({ hasText: clicked.subject })).toBeVisible();
    await expect(heading).toHaveCount(0);
    expect(opens).toEqual([]);
    expect((await service.getThread(clicked.id)).thread.unread).toBe(true);
    await expectSaved();
  });

  for (const newer of ['opens Inbox', 'searches again', 'switches mailbox']) test(`gives way when the user ${newer} while the list reloads`, async ({ page, browser, origins }) => {
    const { service, heading, finish, expectSaved } = await clickBeforeUnconfirmedArchive(page, browser, origins.appOrigin, { outcome });
    const list = hold(request => new URL(request.url()).searchParams.get('q') === 'from:mira@example.net');
    await page.route('**/api/v1/threads?*', list.handle);
    await finish();
    await list.reached;
    let restore = async () => {};
    if (newer === 'opens Inbox') await openView(page, 'Inbox');
    else if (newer === 'searches again') {
      const search = page.getByRole('searchbox');
      await search.fill('subject:schedule');
      await search.press('Enter');
    } else restore = await switchMailbox(service);
    list.release();
    await expect(page.getByRole('heading', { name: newer === 'searches again' ? 'Search results' : 'Inbox' })).toBeVisible();
    if (newer === 'switches mailbox') await expect(page.getByText('No conversations here.')).toBeVisible();
    await expectRequestsToStop(page);
    await expect(heading).toHaveCount(0);
    await restore();
    await expectSaved();
  });

  test('gives way when the user then opens a third result', async ({ page, browser, origins }) => {
    const { archived, alert, heading, releaseArchive, releaseRead, rows, expectSaved } = await clickBeforeUnconfirmedArchive(page, browser, origins.appOrigin, { outcome });
    releaseArchive();
    await expect(alert).toBeVisible();
    await rows.filter({ hasText: archived.subject }).click();
    const newest = page.getByRole('heading', { name: archived.subject });
    await expect(newest).toBeVisible();
    releaseRead();
    await expectRequestsToStop(page);
    await expect(newest).toBeVisible();
    await expect(heading).toHaveCount(0);
    await expectSaved();
  });

  test('does not open a result that has moved to Trash', async ({ page, browser, origins }) => {
    const { service, clicked, rows, alert, heading, finish, expectSaved } = await clickBeforeUnconfirmedArchive(page, browser, origins.appOrigin, { outcome });
    await service.updateThreads({ ids: [clicked.id], set: { folder: 'trash' } });
    await finish();
    await expect(rows.filter({ hasText: clicked.subject })).toHaveCount(0);
    await expectRequestsToStop(page);
    await expect(heading).toHaveCount(0);
    await expect(alert).toBeVisible();
    await expectSaved();
  });
});

for (const outcome of unconfirmedOutcomes) test.describe(`a search Archive that ${outcome} while search is paused and another result loads`, oncePerLayout, () => {
  test.slow();
  for (const [name, options, action] of [
    ['search paused before the Archive', { paused: true }, 'Retry search'],
    ['its read ends first', { paused: true, readFirst: true }, 'Retry search'],
    ['the Archive came from a conversation', { paused: true, from: 'conversation' }, 'Retry search'],
    ['search pauses when the list reloads', {}, 'Retry search'],
    ['the user refreshes instead', { paused: true }, 'Refresh mail'],
  ] as const) test(`opens the clicked result once search recovers when ${name}`, async ({ page, browser, origins }) => {
    const { recovery, pauseRecovery, expectHidden, expectOpened, expectSaved } = await clickBeforeUnconfirmedArchive(page, browser, origins.appOrigin, { outcome, ...options });
    await pauseRecovery();
    const retry = page.getByRole('button', { name: action });
    const refused = page.waitForResponse(response => response.status() === 503);
    await retry.click();
    await refused;
    await expect(retry).toBeEnabled();
    await expectHidden();
    recovery.active = false;
    await retry.click();
    await expectOpened();
    await expectSaved();
  });

  for (const change of ['the user opens Inbox', 'the user searches again', 'the result moves to Trash', 'the mailbox switches']) test(`does not open the clicked result after ${change}`, async ({ page, browser, origins }) => {
    const { service, clicked, recovery, rows, heading, pauseRecovery, expectSaved } = await clickBeforeUnconfirmedArchive(page, browser, origins.appOrigin, { outcome, paused: true });
    await pauseRecovery();
    recovery.active = false;
    const refresh = page.getByRole('button', { name: 'Refresh mail' });
    let restore = async () => {};
    if (change === 'the user opens Inbox') {
      await openView(page, 'Inbox');
      await expect(rows.filter({ hasText: clicked.subject })).toBeVisible();
    } else if (change === 'the user searches again') {
      const search = page.getByRole('searchbox');
      await search.fill('from:mira@example.net');
      await search.press('Enter');
      await expect(rows).toHaveCount(1);
    } else if (change === 'the result moves to Trash') {
      await service.updateThreads({ ids: [clicked.id], set: { folder: 'trash' } });
      await page.getByRole('button', { name: 'Retry search' }).click();
      await expect(rows.first()).toBeVisible();
      await expect(rows.filter({ hasText: clicked.subject })).toHaveCount(0);
    } else {
      restore = await switchMailbox(service);
      await page.getByRole('button', { name: 'Retry search' }).click();
      await expect(page.getByText('No conversations here.')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
    }
    if (change === 'the mailbox switches') {
      await restore();
      await expect(async () => {
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect(rows.filter({ hasText: clicked.subject })).toBeVisible({ timeout: 1_000 });
      }).toPass({ timeout: 5_000 });
    }
    await expect(refresh).toBeEnabled();
    await refresh.click();
    await expectRequestsToStop(page);
    await expect(heading).toHaveCount(0);
    await expectSaved();
  });
});

const sessionFailure = { status: 500, json: { type: 'about:blank', title: 'Session read failed', status: 500, code: 'internal' } };

function recordOpens(page: Page, id: string) {
  const opens: string[] = [];
  page.on('request', request => {
    if (changeIn(request)?.unread === false && request.postDataJSON().ids.includes(id)) opens.push(id);
  });
  return opens;
}

test.describe('a clicked search result whose mailbox check fails around a lost Archive reply', oncePerLayout, () => {
  test.slow();
  for (const paused of [false, true]) for (const order of ['after', 'before']) test(`opens once on retry and keeps the Archive error (${paused ? 'paused' : 'active'} search, check fails ${order} the reply is lost)`, async ({ page, browser, origins }) => {
    const { clicked, recovery, rows, alert, heading, releaseArchive, releaseRead, expectOpened, expectSaved } =
      await clickBeforeUnconfirmedArchive(page, browser, origins.appOrigin, { outcome: 'loses its reply', paused });
    recovery.active = false;
    const opens = recordOpens(page, clicked.id);
    if (order === 'after') {
      releaseArchive();
      await expect(alert).toBeVisible();
    }
    const failed = Promise.withResolvers<void>();
    await page.route('**/api/v1/session', async route => {
      await route.fulfill(sessionFailure);
      failed.resolve();
    }, { times: 1 });
    releaseRead();
    await failed.promise;
    if (order === 'before') {
      await expect(page.getByRole('alert').filter({ hasText: 'Session read failed' })).toBeVisible();
      releaseArchive();
    }
    await expect(alert).toBeVisible();
    await expectRequestsToStop(page);
    await expect(rows).toHaveCount(0);
    await expect(heading).toHaveCount(0);
    expect(opens).toEqual([]);
    await page.getByRole('button', { name: paused ? 'Retry search' : 'Refresh mail' }).click();
    await expectOpened();
    expect(opens).toHaveLength(1);
    await expectSaved();
  });
});

for (const outcome of unconfirmedOutcomes) test.describe(`a search Archive that ${outcome}, then a refused list`, oncePerLayout, () => {
  test.slow();
  async function refuseList(page: Page, browser: Browser, origin: string, readFails: boolean) {
    const context = await clickBeforeUnconfirmedArchive(page, browser, origin, { outcome });
    const { service, rows, heading, alert } = context;
    const session = await service.getSession();
    const mailbox = session.mailbox!;
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const giveBack = () => service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
    const opens = recordOpens(page, context.clicked.id);
    const refused = Promise.withResolvers<void>();
    let hidden = false;
    await page.route('**/api/v1/threads?*', async route => {
      if (hidden || !new URL(route.request().url()).searchParams.get('q')) return route.fallback();
      hidden = true;
      await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
      const response = await route.fetch();
      expect(response.status()).toBe(403);
      if (!readFails) await giveBack();
      await route.fulfill({ response });
      refused.resolve();
    });
    const failed = Promise.withResolvers<void>();
    let failing = readFails;
    await page.route('**/api/v1/session', async route => {
      if (!hidden || !failing) return route.fallback();
      failing = false;
      await route.fulfill(sessionFailure);
      failed.resolve();
    });
    void context.finish().catch(() => {});
    await refused.promise;
    if (readFails) {
      await failed.promise;
      await expectRequestsToStop(page);
      await expect(rows).toHaveCount(0);
      await expect(heading).toHaveCount(0);
      await expect(alert).toHaveCount(0);
      await expect(page.getByRole('searchbox')).toBeDisabled();
      await expect(page.getByRole('searchbox')).toHaveValue('');
    }
    const checkAgain = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
    return { ...context, session, mailbox, giveBack, opens, checkAgain };
  }

  for (const readFails of [false, true]) test(`opens the click once in the same mailbox and keeps the error (session read fails: ${readFails})`, async ({ page, browser, origins }) => {
    const { opens, giveBack, checkAgain, expectOpened, expectSaved } = await refuseList(page, browser, origins.appOrigin, readFails);
    if (readFails) {
      await giveBack();
      await checkAgain();
    }
    await expectOpened();
    await expect(page.getByRole('searchbox')).toHaveValue('from:mira@example.net');
    expect(opens).toHaveLength(1);
    await expectSaved();
  });

  for (const change of ['another mailbox is assigned', 'no mailbox is assigned', 'the user returns to Inbox', 'the result moves to Trash']) test(`does not open the click when ${change}`, async ({ page, browser, origins }) => {
    const { service, session, clicked, alert, heading, rows, opens, giveBack, checkAgain, expectSaved } = await refuseList(page, browser, origins.appOrigin, true);
    if (change === 'another mailbox is assigned') {
      const other = (await service.listMailboxes({})).items.find(box => box.ownerUserId !== session.user.id && box.id !== session.mailbox!.id)!;
      await service.updateMailbox(other.id, { ownerUserId: session.user.id });
      await checkAgain();
      await expect(page.getByText('No conversations here.')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
    } else if (change === 'no mailbox is assigned') {
      const checked = page.waitForResponse(response => response.url().endsWith('/api/v1/session'));
      await checkAgain();
      await (await checked).finished();
      await expectRequestsToStop(page);
      await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeVisible();
    } else if (change === 'the user returns to Inbox') await page.getByRole('link', { name: 'Riaklo Mail' }).click();
    await giveBack();
    if (change === 'the result moves to Trash') await service.updateThreads({ ids: [clicked.id], set: { folder: 'trash' } });
    await expect(async () => {
      await checkAgain();
      await expect(page.getByRole('searchbox')).toBeEnabled({ timeout: 1_000 });
      await expect(rows.first()).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expectRequestsToStop(page);
    await expect(heading).toHaveCount(0);
    expect(opens).toEqual([]);
    const searching = change === 'the result moves to Trash';
    await expect(page.getByRole('heading', { name: searching ? 'Search results' : 'Inbox' })).toBeVisible();
    await expect(alert).toHaveCount(searching ? 1 : 0);
    await expectSaved();
  });
});

for (const outcome of unconfirmedOutcomes) test.describe(`a clicked search result that is refused before the Archive ${outcome}`, oncePerLayout, () => {
  test.slow();
  async function refuseClick(page: Page, browser: Browser, origin: string, readFails: boolean) {
    const service = serviceAt(origin);
    const session = await service.getSession();
    const mailbox = session.mailbox!;
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const giveBack = () => service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
    const refused = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    let failing = false;
    const context = await clickBeforeUnconfirmedArchive(page, browser, origin, { outcome, holdRead: async page => {
      const reading = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let held = false;
      await page.route(/\/api\/v1\/threads\/[^/]+\?bound=1$/, async route => {
        if (held || route.request().method() !== 'GET') return route.fallback();
        held = true;
        reading.resolve();
        await release.promise;
        await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
        const response = await route.fetch();
        expect(response.status()).toBe(403);
        if (!readFails) await giveBack();
        failing = readFails;
        await route.fulfill({ response });
        refused.resolve();
      });
      return { reading: reading.promise, releaseOpen: release.resolve };
    } });
    await page.route('**/api/v1/session', async route => {
      if (!failing) return route.fallback();
      failing = false;
      await route.fulfill(sessionFailure);
      failed.resolve();
    });
    const opens = recordOpens(page, context.clicked.id);
    context.releaseRead();
    await refused.promise;
    async function expectHidden() {
      await expectRequestsToStop(page);
      await expect(page.getByRole('searchbox')).toBeDisabled();
      await expect(page.getByRole('searchbox')).toHaveValue('');
      await expect(context.rows).toHaveCount(0);
      await expect(context.heading).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(opens).toEqual([]);
    }
    if (readFails) {
      await failed.promise;
      await expectHidden();
    }
    const answerArchive = async () => {
      const isArchive = (request: Request) => changeIn(request)?.folder === 'archive';
      const answered = outcome === 'is refused' ? page.waitForEvent('requestfinished', isArchive) : page.waitForEvent('requestfailed', isArchive);
      context.releaseArchive();
      await answered;
    };
    const confirm = () => expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByRole('searchbox')).toBeEnabled({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    return { ...context, service, session, giveBack, opens, expectHidden, answerArchive, confirm };
  }

  test('opens the click once and keeps the error when the Archive ends before the mailbox is confirmed', async ({ page, browser, origins }) => {
    const { opens, giveBack, expectHidden, answerArchive, confirm, expectOpened, expectSaved } = await refuseClick(page, browser, origins.appOrigin, true);
    await giveBack();
    await answerArchive();
    await expectHidden();
    await confirm();
    await expectOpened();
    expect(opens).toHaveLength(1);
    await expectSaved();
  });

  test('opens the click once and keeps the error when the Archive ends after the mailbox is confirmed', async ({ page, browser, origins }) => {
    const { opens, heading, answerArchive, expectOpened, expectSaved } = await refuseClick(page, browser, origins.appOrigin, false);
    await expect(heading).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await answerArchive();
    await expectOpened();
    expect(opens).toHaveLength(1);
    await expectSaved();
  });

  for (const order of ['before', 'after']) for (const change of ['another mailbox is assigned', 'no mailbox is assigned', 'the user returns to Inbox', 'the result moves to Trash']) test(`does not open the click when ${change} (the Archive ends ${order} that)`, async ({ page, browser, origins }) => {
    const { service, session, clicked, rows, heading, alert, opens, giveBack, expectHidden, answerArchive, confirm, expectSaved } = await refuseClick(page, browser, origins.appOrigin, true);
    const other = (await service.listMailboxes({})).items.find(box => box.ownerUserId !== session.user.id && box.id !== session.mailbox!.id)!;
    const archive = async () => {
      // A refusal has to come from the original mailbox, not from the missing one.
      await giveBack();
      await answerArchive();
      if (change === 'no mailbox is assigned' || change === 'another mailbox is assigned') {
        const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
        await service.updateMailbox(session.mailbox!.id, { ownerUserId: next.id });
      }
    };
    if (order === 'before') {
      await archive();
      await expectHidden();
    }
    if (change === 'another mailbox is assigned') {
      await service.updateMailbox(other.id, { ownerUserId: session.user.id });
      await confirm();
      await expect(page.getByText('No conversations here.')).toBeVisible();
    } else if (change === 'no mailbox is assigned') {
      const checked = page.waitForResponse(response => response.url().endsWith('/api/v1/session'));
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await (await checked).finished();
      await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeVisible();
    } else {
      if (change === 'the user returns to Inbox') await page.getByRole('link', { name: 'Riaklo Mail' }).click();
      await giveBack();
      if (change === 'the result moves to Trash') await service.updateThreads({ ids: [clicked.id], set: { folder: 'trash' } });
      await confirm();
      await expect(rows.first()).toBeVisible();
    }
    const missing = change === 'the result moves to Trash';
    if (order === 'after') {
      if (change === 'another mailbox is assigned') await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
      await archive();
    }
    await expectRequestsToStop(page);
    await expect(heading).toHaveCount(0);
    expect(opens).toEqual([]);
    await expect(page.getByRole('alert')).toHaveCount(missing ? 1 : 0);
    await expect(alert).toHaveCount(missing ? 1 : 0);
    if (order === 'before' && change === 'another mailbox is assigned') await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
    await giveBack();
    await expectSaved();
  });
});

// An Archive sent after the click's own check hides the mailbox at once, and one session read follows.
// One sent before that check is refused late: Mail reads the session first and hides the mailbox
// when that read fails. The read that then follows has to fail too.
const refusedOrders = ['while the Archive checks its mailbox', 'after the Archive is sent'] as const;

for (const clicks of refusedOrders) test.describe(`a search Archive refused with its mailbox when another result is clicked ${clicks}`, oncePerLayout, () => {
  test.slow();
  async function refuseArchive(page: Page, origin: string) {
    const service = serviceAt(origin);
    const session = await service.getSession();
    const mailbox = session.mailbox!;
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const giveBack = () => service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
    const [archived, clicked] = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items;
    await service.updateThreads({ ids: [archived.id], set: { folder: 'inbox', unread: false } });
    await service.updateThreads({ ids: [clicked.id], set: { unread: true } });
    const { rows } = await searchTwoOfThreeMiraPages(page);
    const changes = recordChanges(page);
    const opens = recordOpens(page, clicked.id);
    const checksFirst = clicks === 'while the Archive checks its mailbox';
    const check = hold(request => request.url().endsWith('/api/v1/session'));
    if (checksFirst) await page.route('**/api/v1/session', check.handle);
    const archive = await holdArchive(page);
    const read = hold(isConversationRead);
    await page.route('**/api/v1/threads/*', read.handle);
    await archiveFromSearch(page, 'result', archived.subject);
    await (checksFirst ? check : archive).reached;
    await rows.filter({ hasText: clicked.subject }).click();
    await read.reached;
    check.release();
    await archive.reached;

    const heading = page.getByRole('heading', { name: clicked.subject });
    const archiveAlert = page.getByRole('alert').filter({ hasText: 'forbidden' });
    const retry = page.getByRole('button', { name: 'Try again', exact: true });
    async function expectUnconfirmed() {
      await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
      await expectRequestsToStop(page);
      await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toBeVisible();
      await expect(page.getByRole('searchbox')).toBeDisabled();
      await expect(page.getByRole('searchbox')).toHaveValue('');
      await expect(rows).toHaveCount(0);
      await expect(heading).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(opens).toEqual([]);
    }
    async function failNextReads(times: number) {
      const failed = Promise.withResolvers<void>();
      let left = times;
      await page.route('**/api/v1/session', async route => {
        await route.fulfill(sessionFailure);
        if (!--left) failed.resolve();
      }, { times });
      return { failed: failed.promise };
    }
    await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
    const { failed } = await failNextReads(checksFirst ? 1 : 2);
    const refused = page.waitForResponse(response => changeIn(response.request())?.folder === 'archive');
    archive.release();
    expect((await refused).status()).toBe(403);
    await failed;
    read.release();
    await expectUnconfirmed();

    async function expectNotArchived() {
      expect(changes).toEqual([{ folder: 'archive' }]);
      await page.reload();
      await expect(rows.filter({ hasText: archived.subject })).toBeVisible();
      expect((await service.getThread(archived.id)).thread.folders).toEqual(['inbox']);
      expect(changes).toEqual([{ folder: 'archive' }]);
    }
    return { service, session, clicked, rows, heading, archiveAlert, retry, opens, giveBack, failNextReads, expectUnconfirmed, expectNotArchived };
  }

  for (const failsAgain of [false, true]) test(`opens the click once and shows the Archive error when Try again finds the same mailbox (first retry fails: ${failsAgain})`, async ({ page, origins }) => {
    const { service, clicked, rows, heading, archiveAlert, retry, opens, giveBack, failNextReads, expectUnconfirmed, expectNotArchived } = await refuseArchive(page, origins.appOrigin);
    if (failsAgain) {
      const { failed } = await failNextReads(1);
      await retry.click();
      await failed;
      await expectUnconfirmed();
    }
    await giveBack();
    await retry.click();
    await expect(heading).toBeVisible();
    await expect.poll(async () => (await service.getThread(clicked.id)).thread.unread).toBe(false);
    await expectRequestsToStop(page);
    await expect(heading).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(1);
    await expect(archiveAlert).toBeVisible();
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    await expect(page.getByRole('searchbox')).toHaveValue('from:mira@example.net');
    expect(opens).toHaveLength(1);
    await page.getByRole('button', { name: 'Back to list' }).click();
    await expect(rows).toHaveCount(2);
    await expectNotArchived();
  });

  for (const outcome of ['another mailbox', 'no mailbox']) test(`drops the click and the error when Try again finds ${outcome}`, async ({ page, origins }) => {
    const { service, session, rows, heading, retry, opens, giveBack, expectNotArchived } = await refuseArchive(page, origins.appOrigin);
    const other = (await service.listMailboxes({})).items.find(box => box.ownerUserId !== session.user.id && box.id !== session.mailbox!.id)!;
    if (outcome === 'another mailbox') await service.updateMailbox(other.id, { ownerUserId: session.user.id });
    await retry.click();
    await expect(page.getByRole('heading', { name: outcome === 'no mailbox' ? 'No mailbox assigned' : 'Inbox' })).toBeVisible();
    if (outcome === 'another mailbox') await expect(page.getByText('No conversations here.')).toBeVisible();
    async function expectDropped() {
      await expectRequestsToStop(page);
      await expect(heading).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByRole('searchbox')).toHaveValue('');
      expect(opens).toEqual([]);
    }
    await expectDropped();
    await expect(rows).toHaveCount(0);

    if (outcome === 'another mailbox') await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
    await giveBack();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(rows.first()).toBeVisible();
    await expectDropped();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expectNotArchived();
  });
});

test.describe('a search Archive refused after a newer mailbox check', oncePerLayout, () => {
  async function sendArchive(page: Page, origin: string) {
    const service = serviceAt(origin);
    const [archived, clicked, other] = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items;
    await service.updateThreads({ ids: [archived.id], set: { folder: 'inbox', unread: false } });
    await service.updateThreads({ ids: [clicked.id], set: { unread: false } });
    await searchMira(page);
    const rows = page.locator('button.open-mail');
    await expect(rows).toHaveCount(3);
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    const changes = recordChanges(page);
    const sent = Promise.withResolvers<void>();
    const refusal = Promise.withResolvers<{ status: number; json: object } | undefined>();
    await page.route('**/api/v1/threads/update?bound=1', async route => {
      if (changeIn(route.request())?.folder !== 'archive') return route.fallback();
      sent.resolve();
      const answer = await refusal.promise;
      await (answer ? route.fulfill(answer) : route.continue());
    });
    await archiveFromSearch(page, 'result', archived.subject);
    await sent.promise;
    async function refuse(answer?: { status: number; json: object }) {
      const refused = page.waitForResponse(response => changeIn(response.request())?.folder === 'archive');
      refusal.resolve(answer);
      expect((await refused).status()).toBe(answer?.status ?? 403);
    }
    async function expectNotArchived() {
      await page.reload();
      await expect(rows.filter({ hasText: archived.subject })).toBeVisible();
      expect((await service.getThread(archived.id)).thread.folders).toEqual(['inbox']);
      expect(changes).toEqual([{ folder: 'archive' }]);
    }
    return { service, clicked, other, rows, refuse, expectNotArchived,
      heading: page.getByRole('heading', { name: clicked.subject }), alert: page.getByRole('alert').filter({ hasText: 'forbidden' }) };
  }

  for (const outcome of ['another mailbox is assigned', 'no mailbox is assigned', 'the session has expired']) test(`hides the open conversation when ${outcome}`, async ({ page, origins }) => {
    const { service, clicked, rows, refuse, heading, expectNotArchived } = await sendArchive(page, origins.appOrigin);
    await rows.filter({ hasText: clicked.subject }).click();
    await expect(heading).toBeVisible();
    await expectRequestsToStop(page);

    let restore = async () => {};
    let answer: { status: number; json: object } | undefined;
    if (outcome === 'the session has expired') {
      const expired = answer = { status: 401, json: { type: 'urn:kofra-mail:problem:unauthenticated', title: 'Mail session expired', status: 401, code: 'unauthenticated' } };
      await page.route('**/api/v1/session', route => route.fulfill(expired));
      restore = () => page.unrouteAll({ behavior: 'wait' });
    } else if (outcome === 'another mailbox is assigned') restore = await switchMailbox(service);
    else {
      const session = await service.getSession();
      const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
      await service.updateMailbox(session.mailbox!.id, { ownerUserId: next.id });
      restore = async () => { await service.updateMailbox(session.mailbox!.id, { ownerUserId: session.user.id }); };
    }
    await refuse(answer);
    await expect(heading).toHaveCount(0);
    await expect(rows).toHaveCount(0);
    if (outcome === 'another mailbox is assigned') await expect(page.getByText('No conversations here.')).toBeVisible();
    else await expect(page.getByRole('searchbox')).toBeDisabled();
    await expectRequestsToStop(page);
    await expect(heading).toHaveCount(0);
    await expect(rows).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await restore();
    await expectNotArchived();
  });

  for (const changed of [false, true]) test(`keeps the results and the newer click when the mailbox is the same (other mail changed: ${changed})`, async ({ page, origins }) => {
    const { service, clicked, other, rows, refuse, heading, alert, expectNotArchived } = await sendArchive(page, origins.appOrigin);
    const read = hold(isConversationRead);
    await page.route('**/api/v1/threads/*', read.handle);
    await rows.filter({ hasText: clicked.subject }).click();
    await read.reached;
    if (changed) await service.updateThreads({ ids: [other.id], set: { starred: !other.starred } });

    const check = hold(request => request.url().endsWith('/api/v1/session'));
    await page.route('**/api/v1/session', check.handle);
    await refuse({ status: 403, json: { type: 'urn:kofra-mail:problem:forbidden', title: 'forbidden', status: 403, code: 'forbidden' } });
    await expect(alert).toBeVisible();
    await check.reached;
    await expect(rows).toHaveCount(3);
    const checked = page.waitForResponse(response => response.url().endsWith('/api/v1/session'));
    check.release();
    await (await checked).finished();
    await expectRequestsToStop(page);
    await expect(rows).toHaveCount(3);
    read.release();
    await expect(heading).toBeVisible();
    await expectRequestsToStop(page);
    await expect(heading).toBeVisible();
    await expect(alert).toBeVisible();
    await expect(page.getByRole('searchbox')).toHaveValue('from:mira@example.net');
    await expectNotArchived();
  });

  test('hides mail and offers Try again when a late 401 refusal cannot confirm the session', async ({ page, origins }) => {
    const { clicked, rows, refuse, heading, expectNotArchived } = await sendArchive(page, origins.appOrigin);
    await rows.filter({ hasText: clicked.subject }).click();
    await expect(heading).toBeVisible();
    await expectRequestsToStop(page);

    let failedReads = 0;
    const failed = Promise.withResolvers<void>();
    await page.route('**/api/v1/session', async route => {
      if (failedReads < 2) {
        failedReads++;
        await route.fulfill(sessionFailure);
        if (failedReads === 2) failed.resolve();
        return;
      }
      await route.continue();
    });
    await refuse({ status: 401, json: { type: 'urn:kofra-mail:problem:unauthenticated', title: 'Mail session expired', status: 401, code: 'unauthenticated' } });
    await failed.promise;
    await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toBeVisible();
    await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
    await expect(heading).toHaveCount(0);
    await expect(rows).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('searchbox')).toBeDisabled();
    await expectRequestsToStop(page);

    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toHaveCount(0);
    await expectNotArchived();
  });

  test('runs a fresh recovery read after an active recovery when a late refusal recheck fails', async ({ page, origins }) => {
    const { clicked, rows, refuse, heading, expectNotArchived } = await sendArchive(page, origins.appOrigin);
    let openFailed = false;
    await page.route('**/api/v1/threads/*', async route => {
      if (!openFailed && isConversationRead(route.request())) {
        openFailed = true;
        await route.fulfill({ status: 401, json: { type: 'urn:kofra-mail:problem:unauthenticated', title: 'Mail session expired', status: 401, code: 'unauthenticated' } });
        return;
      }
      await route.fallback();
    });

    let sessionReads = 0;
    const activeRecovery = Promise.withResolvers<void>();
    const releaseActiveRecovery = Promise.withResolvers<void>();
    const recheckFailed = Promise.withResolvers<void>();
    const freshRecovery = Promise.withResolvers<void>();
    await page.route('**/api/v1/session', async route => {
      sessionReads++;
      if (sessionReads === 2) {
        activeRecovery.resolve();
        await releaseActiveRecovery.promise;
        await route.continue();
        return;
      }
      if (sessionReads === 3) {
        await route.fulfill(sessionFailure);
        recheckFailed.resolve();
        return;
      }
      if (sessionReads === 4) {
        freshRecovery.resolve();
        await route.continue();
        return;
      }
      await route.continue();
    });

    await rows.filter({ hasText: clicked.subject }).click();
    await activeRecovery.promise;
    await refuse({ status: 403, json: { type: 'urn:kofra-mail:problem:forbidden', title: 'forbidden', status: 403, code: 'forbidden' } });
    await recheckFailed.promise;
    await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toBeVisible();
    await expect(page.getByText('Checking your mailbox…')).toBeVisible();

    releaseActiveRecovery.resolve();
    await freshRecovery.promise;
    await expect(heading).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(0);
    await expectRequestsToStop(page);
    await expect(heading).toBeVisible();
    await expectNotArchived();
  });

  test('cancels a pending Create label submitted while the late refusal recheck sees another mailbox', async ({ page, origins }) => {
    const { service, clicked, rows, refuse, heading, expectNotArchived } = await sendArchive(page, origins.appOrigin);
    await rows.filter({ hasText: clicked.subject }).click();
    await expect(heading).toBeVisible();
    await expectRequestsToStop(page);

    const openCreate = page.getByRole('button', { name: 'Create label' });
    if (!(await openCreate.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
    await openCreate.click();
    await page.getByLabel('Label name').fill('Planning');

    const session = await service.getSession();
    const mailbox = session.mailbox!;
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const other = (await service.listMailboxes({})).items.find(box => box.id !== mailbox.id)!;
    let unassigned = false;
    let reassigned = false;
    try {
      await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
      unassigned = true;
      const check = hold(request => request.url().endsWith('/api/v1/session'));
      await page.route('**/api/v1/session', check.handle);
      const labelPosts: string[] = [];
      page.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/labels')) labelPosts.push(request.url());
      });
      await refuse();
      await check.reached;
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await expectRequestsToStop(page);
      await service.updateMailbox(other.id, { ownerUserId: session.user.id });
      reassigned = true;
      expect((await service.listLabels()).items).toHaveLength(0);
      check.release();
      await expect(page.getByText('No conversations here.')).toBeVisible();
      await expect(page.getByRole('dialog', { name: 'New label' })).toHaveCount(0);
      await expect(heading).toHaveCount(0);
      await expectRequestsToStop(page);
      expect(labelPosts).toEqual([]);
      expect((await service.listLabels()).items).toEqual([]);
    } finally {
      if (reassigned) await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
      if (unassigned) await service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
    }
    expect((await service.listLabels()).items.map(item => item.name)).not.toContain('Planning');
    await expectNotArchived();
  });
});

test('a late Archive reply keeps the notice and selection of a newer move after the mailbox is confirmed', oncePerLayout, async ({ page, origins }) => {
  test.slow();
  const service = serviceAt(origins.appOrigin);
  const session = await service.getSession();
  const mailbox = session.mailbox!;
  const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
  const [archived, clicked] = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items;
  await service.updateThreads({ ids: [archived.id], set: { folder: 'inbox', unread: false } });
  await searchMira(page);
  const archive = hold(request => changeIn(request)?.folder === 'archive', { saveFirst: true });
  await page.route('**/api/v1/threads/update?bound=1', archive.handle);
  await archiveFromSearch(page, 'result', archived.subject);
  await archive.reached;
  let refused = false;
  await page.route(/\/api\/v1\/threads\/[^/]+\?bound=1$/, async route => {
    if (refused || route.request().method() !== 'GET') return route.fallback();
    refused = true;
    await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
    const response = await route.fetch();
    await service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
    expect(response.status()).toBe(403);
    await route.fulfill({ response });
  });
  const rows = page.locator('button.open-mail');
  await rows.filter({ hasText: clicked.subject }).click();
  await expect(page.getByRole('heading', { name: clicked.subject })).toBeVisible();

  await openView(page, 'All mail');
  await page.getByRole('checkbox', { name: `Select ${archived.subject}` }).check();
  await page.getByRole('button', { name: 'Delete selected' }).click();
  await expect(page.getByText('Moved to Trash.')).toBeVisible();
  await expect(rows.filter({ hasText: archived.subject })).toHaveCount(0);
  const selected = page.getByRole('checkbox', { name: `Select ${clicked.subject}` });
  await selected.check();
  const answered = page.waitForEvent('requestfinished', request => changeIn(request)?.folder === 'archive');
  archive.release();
  await answered;
  await expectRequestsToStop(page);
  await expect(page.getByText('Moved to Trash.')).toBeVisible();
  await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
  await expect(selected).toBeChecked();
  expect((await service.getThread(archived.id)).thread.folders).toEqual(['trash']);
});

test('a click on the search result being archived does not reopen it', oncePerLayout, async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  await searchMira(page);
  const archive = await holdArchive(page);
  await archiveFromSearch(page, 'result', 'Floor plan revisions');
  await archive.reached;
  const { reading, releaseOpen } = await holdConversation(page);
  await page.getByRole('button', { name: planRow }).click();
  await reading;
  archive.release();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.locator('button.open-mail')).toHaveCount(3);
  releaseOpen();
  await expectRequestsToStop(page);
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
  expect((await service.listThreads({ view: 'all', q: 'floor' })).items.map(({ folders }) => folders)).toEqual([['archive']]);
});

async function openDuringArchiveCheck(page: Page, origin: string, { unread = true, selected = ['Floor plan revisions'] } = {}) {
  const service = serviceAt(origin);
  const items = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items;
  const moved = items.find(({ subject }) => subject === 'Floor plan revisions')!;
  const clicked = items.filter(({ subject }) => !selected.includes(subject)).at(-1)!;
  await service.updateThreads({ ids: items.map(({ id }) => id), set: { unread: false } });
  await service.updateThreads({ ids: [clicked.id], set: { unread } });
  await searchMira(page);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const changes = recordChanges(page);
  const check = hold(request => request.url().endsWith('/api/v1/session'));
  await page.route('**/api/v1/session', check.handle);
  for (const subject of selected) await page.getByRole('checkbox', { name: `Select ${subject}` }).check();
  await page.getByRole('button', { name: 'Archive selected' }).click();
  await check.reached;
  const heading = page.getByRole('heading', { name: clicked.subject });
  const click = () => page.locator('button.open-mail').filter({ hasText: clicked.subject }).click();
  const folders = async (id = moved.id) => (await service.getThread(id)).thread.folders;
  async function expectSaved(folder: 'archive' | 'trash') {
    await expect(heading).toBeVisible();
    await expectRequestsToStop(page);
    await expect(heading).toBeVisible();
    expect((await service.getThread(clicked.id)).thread).toMatchObject({ folders: clicked.folders, unread: false });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(await folders()).toEqual([folder]);
    expect(changes).toEqual([{ folder: 'archive' }]);
  }
  return { service, items, moved, clicked, changes, heading, click, folders, releaseCheck: check.release, expectSaved };
}

test.describe('opening another search result during the mailbox check of an Archive', oncePerLayout, () => {
  for (const unread of [false, true]) test(`archives once and opens the ${unread ? 'unread' : 'read'} result`, async ({ page, origins }) => {
    const { service, clicked, heading, click, releaseCheck, expectSaved } = await openDuringArchiveCheck(page, origins.appOrigin, { unread });
    await click();
    await expect(heading).toBeVisible();
    await expect.poll(async () => (await service.getThread(clicked.id)).thread.unread).toBe(false);
    releaseCheck();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expectSaved('archive');
  });

  test('archives once and opens the result when its read ends last', async ({ page, origins }) => {
    const { heading, click, releaseCheck, expectSaved } = await openDuringArchiveCheck(page, origins.appOrigin);
    const { reading, releaseOpen } = await holdConversation(page);
    await click();
    await reading;
    releaseCheck();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    releaseOpen();
    await expect(heading).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expectSaved('archive');
  });

  test('archives once after the user returns to the list', async ({ page, origins }) => {
    const { heading, click, releaseCheck, expectSaved } = await openDuringArchiveCheck(page, origins.appOrigin);
    await click();
    await expect(heading).toBeVisible();
    await page.getByRole('button', { name: 'Back to list' }).click();
    releaseCheck();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(heading).toHaveCount(0);
    await expect(page.locator('button.open-mail')).toHaveCount(3);
    await click();
    await expectSaved('archive');
  });

  for (const opened of [true, false]) test(`leaves a conversation another client moved to Trash and says so (already open: ${opened})`, async ({ page, browser, origins }) => {
    const { heading, click, releaseCheck, expectSaved } = await openDuringArchiveCheck(page, origins.appOrigin);
    const { reading, releaseOpen } = await holdConversation(page);
    await click();
    await reading;
    if (opened) {
      releaseOpen();
      await expect(heading).toBeVisible();
    }
    await trashInAnotherClient(browser, origins.appOrigin);
    releaseCheck();
    await expect(movedAlert(page)).toBeVisible();
    releaseOpen();
    await expect(heading).toBeVisible();
    await expect(movedAlert(page)).toBeVisible();
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    await expectSaved('trash');
  });

  for (const moves of [false, true]) test(`archives a selection ${moves ? 'not at all when one of it moved' : 'together'}`, async ({ page, origins }) => {
    const selected = ['Floor plan revisions', 'Project schedule'];
    const { service, items, moved, heading, click, folders, releaseCheck, expectSaved } = await openDuringArchiveCheck(page, origins.appOrigin, { selected });
    const second = items.find(({ subject }) => subject === 'Project schedule')!;
    await click();
    await expect(heading).toBeVisible();
    if (moves) await service.updateThreads({ ids: [moved.id], set: { folder: 'trash' } });
    releaseCheck();
    await expect(moves ? movedAlert(page) : page.getByText('Moved to Archive.')).toBeVisible();
    await expectSaved(moves ? 'trash' : 'archive');
    expect(await folders(second.id)).toEqual(moves ? second.folders : ['archive']);
  });

  test('archives the conversation once when the click was on it', async ({ page, origins }) => {
    const { changes, folders, releaseCheck } = await openDuringArchiveCheck(page, origins.appOrigin);
    const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
    await page.getByRole('button', { name: planRow }).click();
    await expect(heading).toBeVisible();
    releaseCheck();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expectRequestsToStop(page);
    await expect(heading).toHaveCount(0);
    expect(await folders()).toEqual(['archive']);
    expect(changes).toEqual([{ folder: 'archive' }]);
  });

  test('changes neither mailbox after a switch', async ({ page, origins }) => {
    const { service, items, heading, click, releaseCheck } = await openDuringArchiveCheck(page, origins.appOrigin, { unread: false });
    await click();
    await expect(heading).toBeVisible();
    const session = await service.getSession();
    const mailbox = session.mailbox!;
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const other = (await service.listMailboxes({})).items.find(box => box.id !== mailbox.id)!;
    const writes: { context?: string; status: number }[] = [];
    page.on('response', response => {
      if (changeIn(response.request())) writes.push({ context: response.request().headers()['x-mail-context'], status: response.status() });
    });
    await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
    await service.updateMailbox(other.id, { ownerUserId: session.user.id });
    const { state } = await service.getSession();
    releaseCheck();
    await expect(page.getByText('No conversations here.')).toBeVisible();
    await expectRequestsToStop(page);
    // The newest check, from opening the result, ended before the switch. The server refuses the original mailbox.
    const context = encodeURIComponent(JSON.stringify([session.user.id, session.workspace.id, mailbox.id]));
    expect(writes).toEqual([{ context, status: 403 }]);
    await expect(heading).toHaveCount(0);
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    expect((await service.getSession()).state).toBe(state);
    await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
    await service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
    for (const { id, folders } of items) expect((await service.getThread(id)).thread.folders).toEqual(folders);
  });
});
