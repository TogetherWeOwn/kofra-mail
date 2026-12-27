import AxeBuilder from '@axe-core/playwright';
import { mailboxContext, type Session } from '@riaklo/mail-contract';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/mail';

async function mailbox(page: Page, name: string) {
  if (!(await page.getByRole('button', { name, exact: true }).isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

async function accessible(page: Page) {
  const result = await new AxeBuilder({ page }).exclude('iframe').analyze();
  expect(result.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

test('reads a conversation, archives it and restores it from trash', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await accessible(page);
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
  await expect(page.getByText('Remote images blocked')).toBeVisible();
  await accessible(page);
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  await expect(page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ })).toHaveCount(0);
  await mailbox(page, 'All mail');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await page.getByRole('button', { name: 'Move to Inbox' }).click();
  await mailbox(page, 'Inbox');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await mailbox(page, 'Trash');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await page.getByRole('button', { name: 'Move to Inbox' }).click();
  await mailbox(page, 'Inbox');
  await expect(page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ })).toBeVisible();
});

test('a long unbroken label fits the actual viewport', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  const create = page.getByRole('button', { name: 'Create label' });
  if (!(await create.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await create.click();
  const longName = 'W'.repeat(72);
  await page.getByLabel('Label name').fill(longName);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('heading', { name: longName })).toBeVisible();
  await accessible(page);
});

test('downloads a message attachment through a signed content-origin URL', async ({ page, origins }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  // The message body moves the button when it loads.
  await expect(page.locator('iframe')).toBeVisible();
  const minted = page.waitForResponse((response) => /\/api\/v1\/messages\/[^/]+\/attachments\/\d+\/url$/.test(new URL(response.url()).pathname));
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download floor-plan-notes.txt' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('floor-plan-notes.txt');
  expect(new URL(file.url()).origin).toBe(origins.contentOrigin);
  expect((await minted).ok()).toBe(true);
  await expect(page.getByRole('button', { name: 'Save floor-plan-notes.txt to Drive' })).toBeDisabled();
});

test.describe('with Drive', () => {
  test.use({ drive: true });

  test('a save whose reply was lost keeps its one Drive file when retried in a new tab after the browser cleared its storage', async ({ page }) => {
    const open = async (tab: Page) => {
      await tab.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
      // The formatted body replaces the plain text and moves the attachments down, so an earlier click can land on it.
      await expect(tab.locator('iframe')).toBeVisible();
    };
    const save = (tab: Page) => tab.getByRole('button', { name: 'Save floor-plan-notes.txt to Drive' });
    const saved = (tab: Page) => tab.waitForResponse(response => response.url().endsWith('/save-to-drive?bound=1'));
    await page.goto('/');
    await open(page);
    let lost: { driveFileId: string } | undefined;
    await page.route('**/save-to-drive?bound=1', async route => {
      lost = await (await route.fetch()).json();
      await route.abort('connectionreset');
    }, { times: 1 });
    await save(page).click();
    await expect.poll(() => lost).toBeDefined();
    await page.evaluate(() => localStorage.clear());
    const tab = await page.context().newPage();
    await tab.goto('/');
    await open(tab);
    const retry = saved(tab);
    await save(tab).click();
    expect(await (await retry).json()).toEqual(lost);
    await expect(tab.getByText('floor-plan-notes.txt is already in Drive.')).toBeVisible();
    await accessible(tab);
    const again = saved(tab);
    await save(tab).click();
    expect((await (await again).json()).driveFileId).not.toBe(lost?.driveFileId);
  });
});

test('searches and can star the result', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('searchbox', { name: 'Search mail' }).fill('from:mira@example.net has:attachment');
  await page.getByRole('searchbox', { name: 'Search mail' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Search results' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Mira Chen.*Project schedule/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await mailbox(page, 'Starred');
  await expect(page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).first()).toBeVisible();
  await accessible(page);
});

for (const destination of ['view', 'search']) test(`a star on a search result survives opening another ${destination} during a slow mailbox check`, async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  const plan = page.locator('.mail-row').filter({ hasText: 'Floor plan revisions' });
  await search.fill('floor');
  await search.press('Enter');
  await expect(plan).toHaveCount(1);

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/session', async route => {
    started.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await plan.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await started.promise;
  if (destination === 'view') {
    await mailbox(page, 'Starred');
    await expect(page.getByText('No conversations here.')).toBeVisible();
  } else {
    await search.fill('from:mira@example.net');
    await search.press('Enter');
    await expect(page.locator('.mail-row').filter({ hasText: 'Project schedule' })).toBeVisible();
  }
  release.resolve();
  const unstar = plan.getByRole('button', { name: 'Unstar Floor plan revisions' });
  await expect(unstar).toBeVisible();

  await page.reload();
  await search.fill('floor');
  await search.press('Enter');
  await expect(unstar).toBeVisible();
  await accessible(page);
});

test('search waits for filename recovery and cancels superseded retries', async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const attempts: string[] = [];
  await page.route('**/api/v1/threads?*', async route => {
    const query = new URL(route.request().url()).searchParams.get('q');
    if (!query) return route.continue();
    attempts.push(query);
    if (attempts.length > 3) return route.continue();
    await route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:mailbox_restoring', title: 'Restoring', status: 503,
      code: 'mailbox_restoring', retryAfterSeconds: 1,
    } });
  });
  await search.fill('superseded');
  await search.press('Enter');
  await expect.poll(() => attempts.length).toBe(1);
  await search.fill('floor');
  await search.press('Enter');
  await expect.poll(() => attempts.length).toBeGreaterThanOrEqual(3);
  await expect(page.getByText('No conversations match your search.')).toHaveCount(0);
  await expect(page.locator('button.open-mail').filter({ hasText: 'Floor plan revisions' })).toBeVisible();
  expect(attempts).toEqual(['superseded', 'floor', 'floor', 'floor']);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await accessible(page);
});

test('search retries stay in the original mailbox', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  let requests = 0;
  await page.route('**/api/v1/threads?*', async route => {
    if (!new URL(route.request().url()).searchParams.has('q')) return route.continue();
    requests++;
    await route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:mailbox_restoring', title: 'Restoring', status: 503,
      code: 'mailbox_restoring', retryAfterSeconds: 1,
    } });
  });
  await page.route('**/api/v1/session', async route => {
    const session = await (await route.fetch()).json();
    await route.fulfill({ json: requests ? { ...session, mailbox: undefined } : session });
  });
  await page.getByRole('searchbox').fill('invoice');
  await page.getByRole('searchbox').press('Enter');
  await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeVisible();
  expect(requests).toBe(1);
  await expect(page.getByRole('searchbox')).toHaveValue('');
});

test('stalled search pauses until retry, keeping the submitted query and page', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  const content = page.locator('#mail-content');
  await expect(content).toHaveAttribute('aria-busy', 'false');
  const search = page.getByRole('searchbox');
  const requests: string[] = [];
  let stalled = true;
  await page.route('**/api/v1/threads?*', async route => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has('q')) return route.continue();
    requests.push(url.search);
    if (!stalled) {
      url.searchParams.set('limit', '1');
      return route.continue({ url: url.href });
    }
    await route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:mailbox_restoring', title: 'Restoring', status: 503,
      code: 'mailbox_restoring', retryAfterSeconds: 1,
    } });
  });
  const results = page.locator('button.open-mail');
  let firstId: string | null = null;
  await search.fill('from:mira@example.net');
  await search.press('Enter');
  for (const more of [false, true]) {
    const retry = page.getByRole('button', { name: more ? 'Retry loading more' : 'Retry search' });
    await expect.poll(async () => {
      await page.clock.fastForward(1100);
      return retry.isVisible();
    }, { intervals: [100] }).toBe(true);
    await expect(retry).toBeEnabled();
    await expect(content).toHaveAttribute('aria-busy', 'false');
    await expect(content.getByRole('status')).toContainText('recovery');
    await expect(page.getByText('No conversations match your search.')).toHaveCount(0);
    await expect(results).toHaveCount(more ? 1 : 0);
    await search.fill('unsent edits');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.clock.fastForward(60_000);
    await accessible(page);
    expect(requests).toEqual(Array(5).fill(requests[0]));
    const params = new URLSearchParams(requests[0]);
    expect(params.get('q')).toBe('from:mira@example.net');
    expect(params.has('cursor')).toBe(more);
    stalled = false;
    await retry.click();
    await expect(results).toHaveCount(more ? 2 : 1);
    expect(requests).toEqual(Array(6).fill(requests[0]));
    if (!more) {
      firstId = await results.first().getAttribute('id');
      stalled = true;
      requests.length = 0;
      await page.getByRole('button', { name: 'Load more' }).click();
    }
  }
  expect(firstId).toBeTruthy();
  expect(await results.first().getAttribute('id')).toBe(firstId);
  expect(await results.last().getAttribute('id')).not.toBe(firstId);
});

// A simulated second session needs its own Inbox. The fixture server only
// serves the original assignment and will reject the new session's context.
async function emptyInbox(page: Page, session: Session) {
  const context = mailboxContext(session.user.id, session.workspace.id, session.mailbox!.id);
  await page.route(/\/api\/v1\/(threads|labels|views)\?/, route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.headers()['x-mail-context'] !== context || url.searchParams.get('bound') !== '1') return route.fallback();
    if (url.pathname.endsWith('/threads') && (url.searchParams.get('view') !== 'inbox' || url.searchParams.has('q'))) return route.fallback();
    return route.fulfill({ json: { state: session.state, items: [], drafts: 0, nextCursor: null } });
  });
}

test('retry checks for a user, workspace or mailbox switch before resending a search', async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  const queries: string[] = [];
  await page.route('**/api/v1/threads?*', async route => {
    const query = new URL(route.request().url()).searchParams.get('q');
    if (!query) return route.continue();
    queries.push(query);
    await route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:mailbox_restoring', title: 'Restoring', status: 503,
      code: 'mailbox_restoring', retryAfterSeconds: 60,
    } });
  });
  const session = await (await page.request.get('/api/v1/session')).json();
  await page.route('**/api/v1/session', route => route.fulfill({ json: session }));
  for (const field of ['user', 'workspace', 'mailbox']) {
    // Each simulated switch starts from the fixture's actual mailbox.
    if (field !== 'user') {
      Object.assign(session, await (await page.request.get('/api/v1/session')).json());
      await page.reload();
      await expect(search).toBeEnabled();
    }
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await search.fill(field);
    await search.press('Enter');
    const retry = page.getByRole('button', { name: 'Retry search' });
    await expect(retry).toBeEnabled();
    session[field].id += '-changed';
    await emptyInbox(page, session);
    await retry.click();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect(search).toHaveValue('');
  }
  expect(queries).toEqual(['user', 'workspace', 'mailbox']);
});

test('moving a search result invalidates a paused page and its in-flight retry', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  const search = page.getByRole('searchbox');
  const results = page.locator('button.open-mail');
  const more = page.getByRole('button', { name: 'Retry loading more' });
  const retry = page.getByRole('button', { name: 'Retry search' });
  const query = 'from:mira@example.net';
  const pages: URLSearchParams[] = [];
  const release = Promise.withResolvers<void>();
  let restoring = false;
  await page.route('**/api/v1/threads?*', async route => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has('q')) return route.continue();
    pages.push(url.searchParams);
    if (restoring) return route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:mailbox_restoring', title: 'Restoring', status: 503,
      code: 'mailbox_restoring', retryAfterSeconds: 60,
    } });
    url.searchParams.set('limit', '1');
    const response = await route.fetch({ url: url.href });
    if (url.searchParams.has('cursor')) await release.promise;
    await route.fulfill({ response });
  });
  await search.fill(query);
  await search.press('Enter');
  await expect(results).toHaveCount(1);
  const moved = await results.getAttribute('id');
  restoring = true;
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(more).toBeEnabled();
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();
  const remove = page.getByRole('button', { name: 'Delete selected' });
  await page.route('**/threads/update?bound=1', route => route.fulfill({ status: 503, json: {
    type: 'urn:kofra-mail:problem:unavailable', title: 'Unavailable', status: 503, code: 'unavailable',
  } }), { times: 1 });
  await remove.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(more).toBeEnabled();
  await expect(results).toHaveAttribute('id', moved!);
  restoring = false;
  await more.click();
  await expect.poll(() => pages.length).toBe(3);
  expect(pages[2].get('cursor')).toBe(pages[1].get('cursor'));
  await remove.click();
  await expect(page.getByText('Moved to Trash.')).toBeVisible();
  const late = page.waitForResponse(response => new URL(response.url()).searchParams.has('cursor'));
  release.resolve();
  await late;
  await expect(retry).toBeEnabled();
  await expect(results).toHaveCount(0);
  await expect(remove).toHaveCount(0);
  await expect(more).toHaveCount(0);
  await search.fill('not submitted');
  restoring = true;
  await retry.click();
  await expect(retry).toBeEnabled();
  await page.clock.fastForward(60_000);
  await expect(page.getByText('No conversations match your search.')).toHaveCount(0);
  await accessible(page);
  expect(pages).toHaveLength(4);
  restoring = false;
  await retry.click();
  await expect(results).toHaveCount(1);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(results).toHaveCount(2);
  expect(pages.map(page => page.has('cursor'))).toEqual([false, true, true, false, false, true]);
  expect(pages.every(page => page.get('q') === query)).toBe(true);
  const ids = await results.evaluateAll(buttons => buttons.map(button => button.id));
  expect(ids).not.toContain(moved);
  expect(new Set(ids).size).toBe(2);
});

test('search only extends a selection with pages from the same mailbox state', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  const search = page.getByRole('searchbox');
  const selected = page.getByRole('button', { name: 'Delete selected' });
  const session = await (await page.request.get('/api/v1/session')).json();
  const labels = await (await page.request.get('/api/v1/labels')).json();
  const { items } = await (await page.request.get('/api/v1/threads?view=all')).json();
  const [old, later, newest] = items;
  const results = page.locator('button.open-mail');
  const ids = () => results.evaluateAll(buttons => buttons.map(button => button.id));
  const cursors: (string | null)[] = [];
  const views = await (await page.request.get('/api/v1/views')).json();
  let state = 'initial';
  await page.route('**/api/v1/views?bound=1', route => route.fulfill({ json: { ...views, state } }));
  await page.route('**/api/v1/labels?bound=1', route => route.fulfill({ json: { ...labels, state } }));
  await page.route('**/api/v1/session', route => route.fulfill({ json: { ...session, state } }));
  await page.route('**/api/v1/threads?*', async route => {
    const params = new URL(route.request().url()).searchParams;
    const query = params.get('q');
    if (!query) return route.continue();
    cursors.push(params.get('cursor'));
    if (cursors.length === 1) {
      return route.fulfill({ json: { state, items: [old], nextCursor: 'next' } });
    }
    if (cursors.length === 2 && query !== 'ordinary') {
      if (query === 'session') state = 'changed';
      return route.fulfill({ status: 503, json: {
        type: 'urn:kofra-mail:problem:mailbox_restoring', title: 'Restoring', status: 503,
        code: 'mailbox_restoring', retryAfterSeconds: 1,
      } });
    }
    if (query !== 'unchanged') state = 'changed';
    await route.fulfill({ json: { state, items: params.has('cursor') ? [later] : [newest, later], nextCursor: null } });
  });

  for (const query of ['unchanged', 'ordinary', 'session', 'page']) {
    state = 'initial';
    cursors.length = 0;
    await search.fill(query);
    await search.press('Enter');
    await expect(results).toHaveCount(1);
    await page.getByRole('checkbox', { name: 'Select all conversations' }).check();
    await search.fill('unsent edits');
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect.poll(async () => {
      await page.clock.fastForward(1100);
      return results.count();
    }, { intervals: [100] }).toBe(2);
    const same = query === 'unchanged';
    expect(await ids()).toEqual([same ? 'open-' + old.id : 'open-' + newest.id, 'open-' + later.id]);
    await expect(selected).toHaveCount(same ? 1 : 0);
    expect(cursors).toEqual(same ? [null, 'next', 'next'] :
      query === 'page' ? [null, 'next', 'next', null] : [null, 'next', null]);
  }
  await accessible(page);
});

test('a search refresh discards a split revision before displaying any of its pages', async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  const results = page.locator('button.open-mail');
  const { items } = await (await page.request.get('/api/v1/threads?view=all')).json();
  const views = await (await page.request.get('/api/v1/views')).json();
  const session = await (await page.request.get('/api/v1/session')).json();
  const labels = await (await page.request.get('/api/v1/labels')).json();
  let state = 'first';
  const pages: (string | null)[] = [];
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/labels?bound=1', route => route.fulfill({ json: { ...labels, state } }));
  await page.route('**/api/v1/session', route => route.fulfill({ json: { ...session, state } }));
  await page.route('**/api/v1/views?bound=1', route => route.fulfill({ json: { ...views, state } }));
  await page.route('**/api/v1/threads?*', async route => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has('q')) return route.continue();
    expect(params.get('q')).toBe('floor');
    const cursor = params.get('cursor');
    pages.push(cursor);
    if (state === 'second' && !cursor) await release.promise;
    if (cursor === 'second') state = 'third';
    const item = state === 'third' ? items[2] : items[cursor ? 1 : 0];
    const nextCursor = cursor || state === 'third' ? null : state;
    await route.fulfill({ json: { state, items: [item], nextCursor } });
  });
  await search.fill('floor');
  await search.press('Enter');
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(results).toHaveCount(2);
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();
  await search.fill('unsent');
  state = 'second';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => pages.length).toBe(3);
  await expect(page.getByRole('button', { name: 'Delete selected' })).toHaveCount(0);
  await expect(results).toHaveCount(0);
  await expect(page.getByText('Loading conversations…')).toBeVisible();
  release.resolve();
  await expect(results).toHaveCount(1);
  await expect(results).toHaveAttribute('id', 'open-' + items[2].id);
  expect(pages).toEqual([null, 'first', null, 'second', null]);
});

test('search pauses on repeated count conflicts and ignores a late page after a failed refresh', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  const search = page.getByRole('searchbox');
  const results = page.locator('button.open-mail');
  const refresh = page.getByRole('button', { name: 'Refresh mail' });
  const remove = page.getByRole('button', { name: 'Delete selected' });
  const retry = page.getByRole('button', { name: 'Retry search' });
  await search.fill('floor');
  await search.press('Enter');
  await expect(results).toHaveCount(1);
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(remove).toBeEnabled();
  await search.fill('unsent');
  const views = await (await page.request.get('/api/v1/views')).json();
  let conflicts = 0;
  await page.route('**/api/v1/views?bound=1', route => route.fulfill({ json: { ...views, state: 'other-' + ++conflicts } }));
  await refresh.click();
  await expect(retry).toBeEnabled();
  await expect(results).toHaveCount(0);
  await expect(remove).toHaveCount(0);
  await expect(page.getByText('No conversations match your search.')).toHaveCount(0);
  await page.clock.fastForward(60_000);
  expect(conflicts).toBe(2);
  await page.unroute('**/api/v1/views?bound=1');
  await retry.click();
  await expect(results).toHaveCount(1);
  await expect(remove).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/threads?*', async route => {
    started.resolve();
    await release.promise;
    await route.continue();
  });
  await page.route('**/api/v1/labels?bound=1', async route => {
    await started.promise;
    await route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:unavailable', title: 'Unavailable', status: 503, code: 'unavailable',
    } });
  });
  await refresh.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(remove).toHaveCount(0);
  const late = page.waitForResponse(response => response.url().includes('/threads?'));
  release.resolve();
  await late;
  await expect(results).toHaveCount(0);
  await expect(page.getByText('No conversations match your search.')).toHaveCount(0);
  await accessible(page);
});

for (const action of ['open', 'refresh', 'more']) test(`a search waits for the current mailbox during ${action}`, async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  const results = page.locator('button.open-mail');
  const session = await (await page.request.get('/api/v1/session')).json();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const queries: string[] = [];
  await page.route('**/api/v1/threads?*', route => {
    const url = new URL(route.request().url());
    const query = url.searchParams.get('q');
    if (query) queries.push(query);
    url.searchParams.set('limit', '1');
    return route.continue({ url: url.href });
  });
  const query = 'from:mira@example.net';
  await search.fill(query);
  await search.press('Enter');
  await expect(results).toHaveCount(1);
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();
  const detail = Promise.withResolvers<void>();
  if (action === 'open') {
    const reading = Promise.withResolvers<void>();
    await page.route('**/api/v1/threads/*', async route => {
      const current = await (await route.fetch()).json();
      reading.resolve();
      await detail.promise;
      await route.fulfill({ json: { ...current, state: 'changed' } });
    }, { times: 1 });
    await results.click();
    await reading.promise;
  }
  const replacement = { ...session, user: { ...session.user, id: 'different' } };
  await emptyInbox(page, replacement);
  await page.route('**/api/v1/session', async route => {
    started.resolve();
    await release.promise;
    await route.fulfill({ json: replacement });
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await started.promise;
  const refresh = page.getByRole('button', { name: 'Refresh mail' });
  if (action === 'open') {
    const response = page.waitForResponse(r => r.url().includes('/threads/'));
    detail.resolve();
    await (await response).finished();
  } else {
    await page.getByRole('button', { name: action === 'more' ? 'Load more' : 'Refresh mail' }).click();
  }
  release.resolve();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await expect(refresh).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Delete selected' })).toHaveCount(0);
  expect(queries).toEqual([query]);
  await accessible(page);
});

test('a search result arriving after a mailbox switch is discarded even at the same revision', async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('floor');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(1);

  const session = await (await page.request.get('/api/v1/session')).json();
  let switched = false;
  const replacement = { ...session, mailbox: { ...session.mailbox, id: 'other' } };
  await emptyInbox(page, replacement);
  await page.route('**/api/v1/session', route => route.fulfill({ json: switched ? replacement : session }));
  await page.route('**/api/v1/threads?*', async route => {
    const response = await route.fetch();
    switched = true;
    await route.fulfill({ response });
  }, { times: 1 });
  const refresh = page.getByRole('button', { name: 'Refresh mail' });
  await refresh.click();
  await expect.poll(() => switched).toBe(true);
  await expect(refresh).toBeEnabled();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await accessible(page);
});

for (const action of ['refresh', 'delete']) test(`a delayed session change retires search state during ${action}`, async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  const refresh = page.getByRole('button', { name: 'Refresh mail' });
  const remove = page.getByRole('button', { name: 'Delete selected' });
  await search.fill('floor');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(1);
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();
  await expect(remove).toBeEnabled();

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const session = await (await page.request.get('/api/v1/session')).json();
  const replacement = { ...session, user: { ...session.user, id: 'other' } };
  await emptyInbox(page, replacement);
  await page.route('**/api/v1/session', async route => {
    started.resolve();
    await release.promise;
    await route.fulfill({ json: replacement });
  });
  const requests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/v1/threads/update' || url.searchParams.has('q')) requests.push(url.pathname);
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await started.promise;
  if (action === 'refresh') {
    await page.route('**/api/v1/labels?bound=1', route => route.fulfill({ status: 503, json: {
      type: 'urn:kofra-mail:problem:unavailable', title: 'Unavailable', status: 503, code: 'unavailable',
    } }), { times: 1 });
    await refresh.click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(remove).toHaveCount(0);
  } else {
    await remove.click();
  }
  release.resolve();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await expect(remove).toHaveCount(0);
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect(refresh).toBeEnabled();
  expect(requests).toEqual([]);
  await accessible(page);
});

for (const action of ['refresh', 'delete']) test(`a search ${action} cannot borrow an earlier focus check`, async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('searchbox');
  await search.fill('floor');
  await search.press('Enter');
  await expect(page.locator('button.open-mail')).toHaveCount(1);
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const session = await (await page.request.get('/api/v1/session')).json();
  const replacement = { ...session, user: { ...session.user, id: 'other' } };
  await emptyInbox(page, replacement);
  let first = true;
  await page.route('**/api/v1/session', async route => {
    if (first) {
      first = false;
      started.resolve();
      await release.promise;
      return route.fulfill({ json: session });
    }
    await route.fulfill({ json: replacement });
  });
  const sent: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.searchParams.has('q') || url.pathname.endsWith('/threads/update')) sent.push(url.pathname);
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await started.promise;
  await page.getByRole('button', { name: action === 'refresh' ? 'Refresh mail' : 'Delete selected' }).click();
  await expect(search).toHaveValue('');
  const late = page.waitForResponse(response => response.url().endsWith('/session'));
  release.resolve();
  await (await late).finished();
  const refresh = page.getByRole('button', { name: 'Refresh mail' });
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete selected' })).toHaveCount(0);
  expect(sent).toEqual([]);
  await accessible(page);
});
