import { createHttpMailService } from '@riaklo/mail-contract';
import type { Browser, Page, Request, Route } from '@playwright/test';
import { expect, test } from './fixtures/mail';

function serviceAt(origin: string) {
  return createHttpMailService({ baseUrl: `${origin}/api/v1`, fetch: (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'GET') request.headers.set('Origin', origin);
    return fetch(request);
  } });
}

const planRow = /^Mira Chen.*Floor plan revisions/;

function hold(matches: (request: Request) => boolean) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  return {
    reached: reached.promise,
    release: release.resolve,
    handle: async (route: Route) => {
      if (held || !matches(route.request())) return route.fallback();
      held = true;
      reached.resolve();
      await release.promise;
      await route.continue();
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

for (const entry of ['result', 'conversation'] as const) test.describe(`Archive from a search ${entry}`, () => {
  async function prepare(page: Page, origin: string) {
    const service = serviceAt(origin);
    const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
    await service.updateThreads({ ids: [plan.id], set: { unread: false } });
    await page.goto('/');
    await page.getByRole('searchbox').fill('floor');
    await page.getByRole('searchbox').press('Enter');
    await expect(page.locator('button.open-mail')).toHaveCount(1);
    const main = page.locator('#mail-content');
    await expect(main).toHaveAttribute('aria-busy', 'false');
    if (entry === 'result') await page.getByRole('checkbox', { name: 'Select all conversations' }).check();
    else {
      await page.getByRole('button', { name: planRow }).click();
      await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
    }
    const writes: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.endsWith('/threads/update')) writes.push(request.postData()!);
    });
    const archive = entry === 'result' ? page.getByRole('button', { name: 'Archive selected' })
      : main.getByRole('button', { name: 'Archive', exact: true });
    const folders = async () => (await service.getThread(plan.id)).messages.map(({ folder }) => folder);
    return { service, plan, writes, archive, folders };
  }

  async function hold(page: Page, url: string) {
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(url, async route => {
      arrived.resolve();
      await release.promise;
      await route.continue();
    }, { times: 1 });
    return { arrived: arrived.promise, release: release.resolve };
  }

  test('leaves a conversation in Trash when another client moved it after the revision check', async ({ page, browser, origins }) => {
    const { writes, archive, folders } = await prepare(page, origins.appOrigin);
    const update = await hold(page, '**/api/v1/threads/update?bound=1');
    await archive.click();
    await update.arrived;
    await trashInAnotherClient(browser, origins.appOrigin);
    expect(new Set(await folders())).toEqual(new Set(['trash']));
    const answered = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/threads/update'));
    update.release();
    await (await answered).finished();
    expect(new Set(await folders())).toEqual(new Set(['trash']));
    await expect(page.getByRole('alert')).toContainText('try again');
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    await expect(page.getByText('No conversations match your search.')).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(new Set(await folders())).toEqual(new Set(['trash']));
    expect(writes).toHaveLength(1);
  });

  test('sends nothing when another client moved the conversation before the revision check', async ({ page, browser, origins }) => {
    const { writes, archive, folders } = await prepare(page, origins.appOrigin);
    const check = await hold(page, '**/api/v1/session');
    await archive.click();
    await check.arrived;
    await trashInAnotherClient(browser, origins.appOrigin);
    check.release();
    await expect(page.locator('button.open-mail')).toHaveCount(0);
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    expect(writes).toEqual([]);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(new Set(await folders())).toEqual(new Set(['trash']));
  });

  for (const meanwhile of ['nothing changes', 'another client stars the conversation']) test(`archives once when ${meanwhile}`, async ({ page, origins }) => {
    const { service, plan, writes, archive, folders } = await prepare(page, origins.appOrigin);
    const update = await hold(page, '**/api/v1/threads/update?bound=1');
    await archive.click();
    await update.arrived;
    const starred = meanwhile !== 'nothing changes';
    if (starred) await service.updateThreads({ ids: [plan.id], set: { starred } });
    update.release();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(new Set(await folders())).toEqual(new Set(['archive']));
    expect((await service.getThread(plan.id)).thread.starred).toBe(starred);
    expect(writes).toHaveLength(1);
  });
});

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

test.describe('a refused Archive after a successful one', () => {
  test.use({ drive: true });

  for (const entry of ['result', 'conversation', 'waiting conversation', 'conversation with a newer Drive notice'] as const) test(`does not keep the earlier success (${entry})`, async ({ page, browser, origins }) => {
    const service = serviceAt(origins.appOrigin);
    const items = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items;
    const idOf = (subject: string) => items.find(item => item.subject === subject)!.id;
    const [plan, schedule] = [idOf('Floor plan revisions'), idOf('Project schedule')];
    await service.updateThreads({ ids: [plan, schedule], set: { unread: false } });
    await searchMira(page);
    const changes = recordChanges(page);
    const success = page.getByText('Moved to Archive.');
    const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
    let stale: Awaited<ReturnType<typeof holdArchive>>;
    if (entry === 'waiting conversation') {
      const first = await holdArchive(page);
      await archiveFromSearch(page, 'result', 'Project schedule');
      await first.reached;
      await archiveFromSearch(page, 'conversation', 'Floor plan revisions');
      expect(changes).toHaveLength(1);
      stale = await holdArchive(page);
      first.release();
    } else {
      const kind = entry === 'result' ? 'result' : 'conversation';
      await archiveFromSearch(page, kind, 'Project schedule');
      await expect(success).toBeVisible();
      await expect(page.locator('button.open-mail')).toHaveCount(3);
      await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
      stale = await holdArchive(page);
      await archiveFromSearch(page, kind, 'Floor plan revisions');
    }
    await stale.reached;
    const newer = page.getByText('Saved floor-plan-notes.txt to Drive.');
    if (entry === 'conversation with a newer Drive notice') {
      await page.getByRole('button', { name: 'Save floor-plan-notes.txt to Drive' }).click();
      await expect(newer).toBeVisible();
    }
    await trashInAnotherClient(browser, origins.appOrigin);
    stale.release();
    await expect(movedAlert(page)).toBeVisible();
    await expect(heading).toHaveCount(0);
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await expect(success).toHaveCount(0);
    await expect(movedAlert(page)).toBeVisible();
    await expect(newer).toHaveCount(entry === 'conversation with a newer Drive notice' ? 1 : 0);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    expect((await service.getThread(plan)).thread.folders).toEqual(['trash']);
    expect((await service.getThread(schedule)).thread.folders).toEqual(['archive']);
    expect(changes).toEqual([{ folder: 'archive' }, { folder: 'archive' }]);
  });
});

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

async function archiveFromInbox(page: Page, entry: 'selection' | 'conversation', subject: string) {
  if (entry === 'selection') {
    await page.getByRole('checkbox', { name: `Select ${subject}` }).check();
    return page.getByRole('button', { name: 'Archive selected' }).click();
  }
  await page.locator('button.open-mail').filter({ hasText: subject }).click();
  await expect(page.getByRole('heading', { name: subject })).toBeVisible();
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
}

async function holdUpdate(page: Page) {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/threads/update?bound=1', async (route) => {
    arrived.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  return { arrived: arrived.promise, release: release.resolve };
}

const discardedAlert = (page: Page, place: string) => page.getByRole('alert').filter({ hasText: `This conversation was moved to ${place}` });

async function replyToPlan(page: Page) {
  await page.getByRole('button', { name: planRow }).click();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeFocused();
  // The message frame pushes Reply down when it is inserted.
  await expect(page.frameLocator('iframe[title="Formatted message: Floor plan revisions"]').locator('body')).toBeVisible();
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'New message' });
  await editor.getByLabel('Message body').fill('Looks good.');
  await editor.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(editor).toHaveCount(0);
}

async function openTrash(page: Page) {
  const trash = page.locator('#mail-nav').getByRole('button', { name: 'Trash', exact: true });
  await expect(page.getByRole('searchbox')).toBeEnabled();
  if (!(await trash.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await trash.click();
  await expect(page.getByRole('heading', { name: 'Trash' })).toBeVisible();
}

for (const entry of ['selection', 'conversation'] as const) test.describe(`Archive from an Inbox ${entry}`, () => {
  test('leaves a conversation in Trash when another client moved it first', async ({ page, browser, origins }) => {
    const { plan, writes, folders } = await openInbox(page, origins.appOrigin);
    const update = await holdUpdate(page);
    await archiveFromInbox(page, entry, 'Floor plan revisions');
    await update.arrived;
    await trashInAnotherClient(browser, origins.appOrigin);
    expect(await folders(plan)).toEqual(['trash']);
    const answered = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/threads/update'));
    update.release();
    await (await answered).finished();
    expect(await folders(plan)).toEqual(['trash']);
    await expect(movedAlert(page)).toBeVisible();
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    await openTrash(page);
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    expect(await folders(plan)).toEqual(['trash']);
    expect(writes).toEqual(['archive']);
  });

  test('does not show an earlier success beside the refusal', async ({ page, browser, origins }) => {
    const { plan, schedule, folders } = await openInbox(page, origins.appOrigin);
    await archiveFromInbox(page, entry, 'Project schedule');
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toHaveCount(0);
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    const update = await holdUpdate(page);
    await archiveFromInbox(page, entry, 'Floor plan revisions');
    await update.arrived;
    await trashInAnotherClient(browser, origins.appOrigin);
    update.release();
    await expect(movedAlert(page)).toBeVisible();
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    expect(await folders(plan)).toEqual(['trash']);
    expect(await folders(schedule)).toEqual(['archive']);
  });

  for (const starred of [false, true]) test(`archives once ${starred ? 'when another client stars the conversation' : 'when nothing else changes'}`, async ({ page, origins }) => {
    const { service, plan, writes, folders } = await openInbox(page, origins.appOrigin);
    const update = await holdUpdate(page);
    await archiveFromInbox(page, entry, 'Floor plan revisions');
    await update.arrived;
    if (starred) await service.updateThreads({ ids: [plan], set: { starred } });
    update.release();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(await folders(plan)).toEqual(['archive']);
    expect((await service.getThread(plan)).thread.starred).toBe(starred);
    expect(writes).toEqual(['archive']);
  });

  test('can still be undone on purpose from Trash', async ({ page, origins }) => {
    const { service, plan, folders } = await openInbox(page, origins.appOrigin);
    await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
    await page.reload();
    await openTrash(page);
    if (entry === 'selection') {
      await page.getByRole('checkbox', { name: 'Select Floor plan revisions' }).check();
      await page.getByRole('button', { name: 'Move selected to Inbox' }).click();
    } else {
      await page.getByRole('button', { name: planRow }).click();
      await page.getByRole('button', { name: 'Move to Inbox' }).click();
    }
    await expect(page.getByText('Moved to Inbox.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    expect(await folders(plan)).toEqual(['inbox']);
  });
});

test('an Inbox batch changes nothing when one conversation moved, and the rest can be archived again', async ({ page, browser, origins }) => {
  const { plan, schedule, writes, folders } = await openInbox(page, origins.appOrigin);
  await page.getByRole('checkbox', { name: 'Select Floor plan revisions' }).check();
  const update = await holdUpdate(page);
  await archiveFromInbox(page, 'selection', 'Project schedule');
  await update.arrived;
  await trashInAnotherClient(browser, origins.appOrigin);
  update.release();
  await expect(movedAlert(page)).toBeVisible();
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeChecked();
  expect(await folders(plan)).toEqual(['trash']);
  expect(await folders(schedule)).toEqual(['inbox']);
  await page.getByRole('button', { name: 'Archive selected' }).click();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('No conversations here.')).toBeVisible();
  expect(await folders(plan)).toEqual(['trash']);
  expect(await folders(schedule)).toEqual(['archive']);
  expect(writes).toEqual(['archive', 'archive']);
});

test('an open Inbox conversation closes once it is found in Trash', async ({ page, browser, origins }) => {
  const { plan, writes, folders } = await openInbox(page, origins.appOrigin);
  await page.getByRole('button', { name: planRow }).click();
  const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
  await expect(heading).toBeVisible();
  await trashInAnotherClient(browser, origins.appOrigin);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(heading).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  expect(await folders(plan)).toEqual(['trash']);
  expect(writes).toEqual([]);
});

test.describe('after a reply is sent', () => {
  test.use({ sending: true });

  test('the open Inbox conversation can be archived before it reloads', async ({ page, origins }) => {
    const { service, plan, folders } = await openInbox(page, origins.appOrigin);
    await replyToPlan(page);
    const [{ id }] = (await service.listSends({})).items;
    const released = await fetch(`${origins.appOrigin}/__fixture/release-send`, { method: 'POST', body: JSON.stringify({ id, outcome: 'sent' }) });
    expect(released.ok).toBe(true);
    expect(await folders(plan)).toEqual(['inbox', 'archive']);
    await page.getByRole('button', { name: 'Archive', exact: true }).click();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await folders(plan)).toEqual(['archive']);
  });
});

test('a search batch changes nothing when one conversation moved', async ({ page, browser, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const items = (await service.listThreads({ view: 'all', q: 'from:mira@example.net' })).items;
  const plan = items.find(({ subject }) => subject === 'Floor plan revisions')!;
  const before = new Map(items.map(item => [item.id, item.folders]));
  await searchMira(page);
  const changes = recordChanges(page);
  await page.getByRole('checkbox', { name: 'Select all conversations' }).check();
  const archive = await holdArchive(page);
  await page.getByRole('button', { name: 'Archive selected' }).click();
  await archive.reached;
  await trashInAnotherClient(browser, origins.appOrigin);
  archive.release();
  await expect(movedAlert(page)).toBeVisible();
  await expect(page.locator('button.open-mail')).toHaveCount(2);
  await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('button.open-mail').filter({ hasText: 'Project schedule' })).toBeVisible();
  for (const [id, folders] of before) expect((await service.getThread(id)).thread.folders).toEqual(id === plan.id ? ['trash'] : folders);
  expect(changes).toEqual([{ folder: 'archive' }]);
});

test.describe('when a reply is sent during an Archive', () => {
  test.use({ sending: true });

  for (const where of ['Inbox', 'search']) test(`the open conversation is archived from ${where}`, async ({ page, origins }) => {
    const { service, plan, writes, folders } = await openInbox(page, origins.appOrigin);
    if (where === 'search') await searchMira(page);
    await replyToPlan(page);
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    const archive = await holdArchive(page);
    await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
    await archive.reached;
    const [{ id }] = (await service.listSends({})).items;
    await fetch(`${origins.appOrigin}/__fixture/release-send`, { method: 'POST', body: JSON.stringify({ id, outcome: 'sent' }) });
    expect(await folders(plan)).toEqual(['inbox', 'archive']);
    archive.release();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(await folders(plan)).toEqual(['archive']);
    expect(writes).toEqual(['archive']);
  });
});

for (const [folder, place] of [['trash', 'Trash'], ['spam', 'Spam']] as const) test(`an Inbox row that has moved to ${place} does not open, and can still be restored from ${place}`, async ({ page, origins }) => {
  const { service, plan, writes, folders } = await openInbox(page, origins.appOrigin);
  const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
  await service.updateThreads({ ids: [plan], set: { folder } });
  await page.getByRole('button', { name: planRow }).click();
  await expect(discardedAlert(page, place)).toBeVisible();
  await expect(heading).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeFocused();
  expect(writes).toEqual([]);

  await openView(page, place);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: planRow }).click();
  await expect(heading).toBeVisible();
  expect(await folders(plan)).toEqual([folder]);
  await page.getByRole('button', { name: folder === 'trash' ? 'Move to Inbox' : 'Not spam' }).first().click();
  await expect(page.getByText('Moved to Inbox.')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  expect(await folders(plan)).toEqual(['inbox']);
  expect(writes).toEqual(['inbox']);
});

for (const during of ['read', 'list refresh']) test(`a newer Inbox click wins over a row found in Trash (clicked during its ${during})`, async ({ page, origins }) => {
  const { service, plan, writes, folders } = await openInbox(page, origins.appOrigin);
  await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
  const pending = hold(request => during === 'read' ? new URL(request.url()).pathname === `/api/v1/threads/${plan}`
    : new URL(request.url()).searchParams.get('view') === 'inbox');
  await page.route('**/api/v1/threads**', pending.handle);
  await page.getByRole('button', { name: planRow }).click();
  await pending.reached;
  if (during === 'list refresh') await expect(discardedAlert(page, 'Trash')).toBeVisible();
  const answered = page.waitForEvent('requestfinished', request => new URL(request.url()).pathname.startsWith('/api/v1/threads') &&
    (during === 'read' ? request.url().includes(plan) : new URL(request.url()).searchParams.get('view') === 'inbox'));
  await page.locator('button.open-mail').filter({ hasText: 'Project schedule' }).click();
  const heading = page.getByRole('heading', { name: 'Project schedule' });
  await expect(heading).toBeVisible();
  pending.release();
  await answered;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(heading).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: 'Archive', exact: true }).last().click();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  expect(await folders(plan)).toEqual(['trash']);
  expect(writes).toEqual(['archive']);
});

async function showAllMail(page: Page) {
  await expect(page.getByRole('searchbox')).toBeEnabled();
  await openView(page, 'All mail');
  await expect(page.getByRole('heading', { name: 'All mail' })).toBeFocused();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
}

async function openAllMail(page: Page, origin: string) {
  const mail = await openInbox(page, origin);
  await showAllMail(page);
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  return mail;
}

async function actFromAllMail(page: Page, entry: 'selection' | 'conversation', action: 'Archive' | 'Delete', subject: string) {
  if (entry === 'selection') {
    await page.getByRole('checkbox', { name: `Select ${subject}` }).check();
    return page.getByRole('button', { name: `${action} selected` }).click();
  }
  await page.locator('button.open-mail').filter({ hasText: subject }).click();
  await expect(page.getByRole('heading', { name: subject })).toBeVisible();
  await page.getByRole('button', { name: action, exact: true }).click();
}

for (const entry of ['selection', 'conversation'] as const) test.describe(`a move from an All mail ${entry}`, () => {
  test('leaves a conversation in Trash when another client moved it before the Archive arrived', async ({ page, browser, origins }) => {
    const { plan, schedule, writes, folders } = await openAllMail(page, origins.appOrigin);
    await actFromAllMail(page, entry, 'Archive', 'Project schedule');
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    const update = await holdUpdate(page);
    await actFromAllMail(page, entry, 'Archive', 'Floor plan revisions');
    await update.arrived;
    await trashInAnotherClient(browser, origins.appOrigin);
    expect(await folders(plan)).toEqual(['trash']);
    const answered = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/threads/update'));
    update.release();
    await (await answered).finished();
    expect(await folders(plan)).toEqual(['trash']);
    await expect(movedAlert(page)).toBeVisible();
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);

    await page.reload();
    await showAllMail(page);
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    await openTrash(page);
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    expect(await folders(plan)).toEqual(['trash']);
    expect(await folders(schedule)).toEqual(['archive']);
    expect(writes).toEqual(['archive', 'archive']);
  });

  test('archives once when nothing else changes', async ({ page, origins }) => {
    const { plan, writes, folders } = await openAllMail(page, origins.appOrigin);
    await actFromAllMail(page, entry, 'Archive', 'Floor plan revisions');
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(await folders(plan)).toEqual(['archive']);
    expect(writes).toEqual(['archive']);
  });

  test('deletes even after another client archived it, and can be restored from Trash', async ({ page, origins }) => {
    const { service, plan, writes, folders } = await openAllMail(page, origins.appOrigin);
    const update = await holdUpdate(page);
    await actFromAllMail(page, entry, 'Delete', 'Floor plan revisions');
    await update.arrived;
    await service.updateThreads({ ids: [plan], set: { folder: 'archive' } });
    update.release();
    await expect(page.getByText('Moved to Trash.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await folders(plan)).toEqual(['trash']);

    await page.reload();
    await openTrash(page);
    if (entry === 'selection') {
      await page.getByRole('checkbox', { name: 'Select Floor plan revisions' }).check();
      await page.getByRole('button', { name: 'Move selected to Inbox' }).click();
    } else {
      await page.getByRole('button', { name: planRow }).click();
      await page.getByRole('button', { name: 'Move to Inbox' }).click();
    }
    await expect(page.getByText('Moved to Inbox.')).toBeVisible();
    await page.reload();
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    expect(await folders(plan)).toEqual(['inbox']);
    expect(writes).toEqual(['trash', 'inbox']);
  });
});

test('an All mail batch changes nothing when one conversation moved, and the rest can be archived again', async ({ page, browser, origins }) => {
  const { plan, schedule, writes, folders } = await openAllMail(page, origins.appOrigin);
  await page.getByRole('checkbox', { name: 'Select Floor plan revisions' }).check();
  const update = await holdUpdate(page);
  await actFromAllMail(page, 'selection', 'Archive', 'Project schedule');
  await update.arrived;
  await trashInAnotherClient(browser, origins.appOrigin);
  update.release();
  await expect(movedAlert(page)).toBeVisible();
  await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeChecked();
  expect(await folders(plan)).toEqual(['trash']);
  expect(await folders(schedule)).toEqual(['inbox']);
  await page.getByRole('button', { name: 'Archive selected' }).click();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.reload();
  await showAllMail(page);
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  expect(await folders(plan)).toEqual(['trash']);
  expect(await folders(schedule)).toEqual(['archive']);
  expect(writes).toEqual(['archive', 'archive']);
});

test('a delayed Move to Inbox from All mail leaves a conversation in Trash', async ({ page, origins }) => {
  const { service, plan, writes, folders } = await openAllMail(page, origins.appOrigin);
  await service.updateThreads({ ids: [plan], set: { folder: 'archive' } });
  await page.getByRole('button', { name: planRow }).click();
  const update = await holdUpdate(page);
  await page.getByRole('button', { name: 'Move to Inbox' }).click();
  await update.arrived;
  await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
  update.release();
  await expect(movedAlert(page)).toBeVisible();
  await expect(page.getByText('Moved to Inbox.')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  expect(await folders(plan)).toEqual(['trash']);
  expect(writes).toEqual(['inbox']);
});

test('an open All mail conversation closes once it is found in Trash', async ({ page, browser, origins }) => {
  const { plan, writes, folders } = await openAllMail(page, origins.appOrigin);
  await page.getByRole('button', { name: planRow }).click();
  const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
  await expect(heading).toBeVisible();
  await trashInAnotherClient(browser, origins.appOrigin);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(heading).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  expect(await folders(plan)).toEqual(['trash']);
  expect(writes).toEqual([]);
});

for (const [folder, place] of [['trash', 'Trash'], ['spam', 'Spam']] as const) test(`an All mail row that has moved to ${place} does not open`, async ({ page, origins }) => {
  const { service, plan, writes, folders } = await openAllMail(page, origins.appOrigin);
  await service.updateThreads({ ids: [plan], set: { folder } });
  await page.getByRole('button', { name: planRow }).click();
  await expect(discardedAlert(page, place)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'All mail' })).toBeFocused();
  await openView(page, place);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  expect(await folders(plan)).toEqual([folder]);
  expect(writes).toEqual([]);
});

async function showStarred(page: Page) {
  await expect(page.getByRole('searchbox')).toBeEnabled();
  await openView(page, 'Starred');
  await expect(page.getByRole('heading', { name: 'Starred' })).toBeFocused();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
}

async function openStarred(page: Page, origin: string) {
  const mail = await openInbox(page, origin);
  await mail.service.updateThreads({ ids: [mail.plan, mail.schedule], set: { starred: true } });
  await showStarred(page);
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
  const isStarred = async (id: string) => (await mail.service.getThread(id)).thread.starred;
  return { ...mail, isStarred };
}

for (const entry of ['selection', 'conversation'] as const) test.describe(`a move from a Starred ${entry}`, () => {
  test('leaves a conversation in Trash when another client moved it before the Archive arrived', async ({ page, browser, origins }) => {
    const { plan, schedule, writes, folders, isStarred } = await openStarred(page, origins.appOrigin);
    await actFromAllMail(page, entry, 'Archive', 'Project schedule');
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    const update = await holdUpdate(page);
    await actFromAllMail(page, entry, 'Archive', 'Floor plan revisions');
    await update.arrived;
    await trashInAnotherClient(browser, origins.appOrigin);
    expect(await folders(plan)).toEqual(['trash']);
    const answered = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/threads/update'));
    update.release();
    await (await answered).finished();
    expect(await folders(plan)).toEqual(['trash']);
    await expect(movedAlert(page)).toBeVisible();
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);

    await page.reload();
    await showStarred(page);
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    await openTrash(page);
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    expect(await folders(plan)).toEqual(['trash']);
    expect(await folders(schedule)).toEqual(['archive']);
    expect(await isStarred(plan)).toBe(true);
    expect(writes).toEqual(['archive', 'archive']);
  });

  test('archives once and stays in Starred when nothing else changes', async ({ page, origins }) => {
    const { plan, writes, folders, isStarred } = await openStarred(page, origins.appOrigin);
    await actFromAllMail(page, entry, 'Archive', 'Floor plan revisions');
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(await folders(plan)).toEqual(['archive']);
    expect(await isStarred(plan)).toBe(true);
    expect(writes).toEqual(['archive']);
  });

  test('archives a conversation that another client unstarred first', async ({ page, origins }) => {
    const { service, plan, writes, folders, isStarred } = await openStarred(page, origins.appOrigin);
    const update = await holdUpdate(page);
    await actFromAllMail(page, entry, 'Archive', 'Floor plan revisions');
    await update.arrived;
    await service.updateThreads({ ids: [plan], set: { starred: false } });
    update.release();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(await folders(plan)).toEqual(['archive']);
    expect(await isStarred(plan)).toBe(false);
    expect(writes).toEqual(['archive']);
  });

  test('deletes even after another client archived it, and returns to Starred when restored from Trash', async ({ page, origins }) => {
    const { service, plan, writes, folders } = await openStarred(page, origins.appOrigin);
    const update = await holdUpdate(page);
    await actFromAllMail(page, entry, 'Delete', 'Floor plan revisions');
    await update.arrived;
    await service.updateThreads({ ids: [plan], set: { folder: 'archive' } });
    update.release();
    await expect(page.getByText('Moved to Trash.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(await folders(plan)).toEqual(['trash']);

    await page.reload();
    await openTrash(page);
    if (entry === 'selection') {
      await page.getByRole('checkbox', { name: 'Select Floor plan revisions' }).check();
      await page.getByRole('button', { name: 'Move selected to Inbox' }).click();
    } else {
      await page.getByRole('button', { name: planRow }).click();
      await page.getByRole('button', { name: 'Move to Inbox' }).click();
    }
    await expect(page.getByText('Moved to Inbox.')).toBeVisible();
    await page.reload();
    await showStarred(page);
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    expect(await folders(plan)).toEqual(['inbox']);
    expect(writes).toEqual(['trash', 'inbox']);
  });
});

test('a Starred batch changes nothing when one conversation moved, and the rest can be archived again', async ({ page, browser, origins }) => {
  const { plan, schedule, writes, folders } = await openStarred(page, origins.appOrigin);
  await page.getByRole('checkbox', { name: 'Select Floor plan revisions' }).check();
  const update = await holdUpdate(page);
  await actFromAllMail(page, 'selection', 'Archive', 'Project schedule');
  await update.arrived;
  await trashInAnotherClient(browser, origins.appOrigin);
  update.release();
  await expect(movedAlert(page)).toBeVisible();
  await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeChecked();
  expect(await folders(plan)).toEqual(['trash']);
  expect(await folders(schedule)).toEqual(['inbox']);
  await page.getByRole('button', { name: 'Archive selected' }).click();
  await expect(page.getByText('Moved to Archive.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.reload();
  await showStarred(page);
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  expect(await folders(plan)).toEqual(['trash']);
  expect(await folders(schedule)).toEqual(['archive']);
  expect(writes).toEqual(['archive', 'archive']);
});

test('a delayed Move to Inbox from Starred leaves a conversation in Trash', async ({ page, origins }) => {
  const { service, plan, writes, folders } = await openStarred(page, origins.appOrigin);
  await service.updateThreads({ ids: [plan], set: { folder: 'archive' } });
  await page.getByRole('button', { name: planRow }).click();
  const update = await holdUpdate(page);
  await page.getByRole('button', { name: 'Move to Inbox' }).click();
  await update.arrived;
  await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
  update.release();
  await expect(movedAlert(page)).toBeVisible();
  await expect(page.getByText('Moved to Inbox.')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  expect(await folders(plan)).toEqual(['trash']);
  expect(writes).toEqual(['inbox']);
});

test('an open Starred conversation closes once it is found in Trash', async ({ page, browser, origins }) => {
  const { plan, writes, folders } = await openStarred(page, origins.appOrigin);
  await page.getByRole('button', { name: planRow }).click();
  const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
  await expect(heading).toBeVisible();
  await trashInAnotherClient(browser, origins.appOrigin);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(heading).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  expect(await folders(plan)).toEqual(['trash']);
  expect(writes).toEqual([]);
});

for (const [folder, place] of [['trash', 'Trash'], ['spam', 'Spam']] as const) test(`a Starred row that has moved to ${place} does not open`, async ({ page, origins }) => {
  const { service, plan, writes, folders } = await openStarred(page, origins.appOrigin);
  await service.updateThreads({ ids: [plan], set: { folder } });
  await page.getByRole('button', { name: planRow }).click();
  await expect(discardedAlert(page, place)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Starred' })).toBeFocused();
  await openView(page, place);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  expect(await folders(plan)).toEqual([folder]);
  expect(writes).toEqual([]);
});

for (const folder of ['inbox', 'trash'] as const) test(`removing a star in Starred leaves the conversation in ${folder}`, async ({ page, origins }) => {
  const { service, plan, folders, isStarred } = await openStarred(page, origins.appOrigin);
  if (folder === 'trash') await service.updateThreads({ ids: [plan], set: { folder } });
  const changes = recordChanges(page);
  await page.getByRole('button', { name: 'Unstar Floor plan revisions' }).click();
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.reload();
  await showStarred(page);
  await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
  await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
  expect(await isStarred(plan)).toBe(false);
  expect(await folders(plan)).toEqual([folder]);
  expect(changes).toEqual([{ starred: false }]);
});

test.describe('when a sent reply stays outside Trash', () => {
  test.use({ sending: true });

  // All mail still lists this conversation. Starred does not, because its starred message is in Trash.
  test('a delayed Archive from Starred is refused and the row is removed', async ({ page, origins }) => {
    const { service, plan, writes, folders } = await openStarred(page, origins.appOrigin);
    await replyToPlan(page);
    await showStarred(page);
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    const update = await holdUpdate(page);
    await actFromAllMail(page, 'selection', 'Archive', 'Floor plan revisions');
    await update.arrived;
    await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
    const [{ id }] = (await service.listSends({})).items;
    const released = await fetch(`${origins.appOrigin}/__fixture/release-send`, { method: 'POST', body: JSON.stringify({ id, outcome: 'sent' }) });
    expect(released.ok).toBe(true);
    expect(await folders(plan)).toEqual(['archive', 'trash']);
    update.release();
    await expect(movedAlert(page)).toBeVisible();
    await expect(page.getByText('Moved to Archive.')).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Select Project schedule' })).toBeVisible();
    await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    expect(await folders(plan)).toEqual(['archive', 'trash']);
    expect(writes).toEqual(['archive']);
  });
});

const partlyTrashedAlert = (page: Page) => page.getByRole('alert').filter({ hasText: 'Nothing was moved because a conversation has messages in Trash.' });

const mixedViews = {
  Inbox: { open: openInbox, show: async (page: Page) => {
    await expect(page.getByRole('searchbox')).toBeEnabled();
    await openView(page, 'Inbox');
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  } },
  Starred: { open: openStarred, show: showStarred },
  'All mail': { open: openAllMail, show: showAllMail },
};

test.describe('retrying a move after part of the conversation went to Trash', () => {
  test.use({ sending: true });

  async function savedFolders(service: ReturnType<typeof serviceAt>, id: string) {
    return Object.fromEntries((await service.getThread(id)).messages.map((message) => [message.id, message.folder]));
  }

  async function deliverReply(origin: string, inReplyTo: string) {
    const delivered = await fetch(`${origin}/__fixture/deliver-reply`, { method: 'POST', body: JSON.stringify({ inReplyTo }) });
    expect(delivered.status, await delivered.clone().text()).toBe(200);
  }

  async function finishSend(service: ReturnType<typeof serviceAt>, origin: string) {
    const [{ id }] = (await service.listSends({})).items;
    const released = await fetch(`${origin}/__fixture/release-send`, { method: 'POST', body: JSON.stringify({ id, outcome: 'sent' }) });
    expect(released.ok).toBe(true);
  }

  for (const [view, { open, show }] of Object.entries(mixedViews)) for (const arrival of ['incoming message', 'sent reply'] as const) for (const entry of ['conversation', 'selection'] as const) {
    // A conversation whose only message outside Trash is in Archive is not in Inbox, so it has no row to select.
    if (view === 'Inbox' && arrival === 'sent reply' && entry === 'selection') continue;
    test(`keeps the original in Trash (${view} ${entry}, ${arrival})`, async ({ page, origins }) => {
      test.slow();
      const { service, plan, writes } = await open(page, origins.appOrigin);
      const [original] = (await service.getThread(plan)).messages;
      if (arrival === 'sent reply') {
        await replyToPlan(page);
        await show(page);
      }
      const row = page.getByRole('button', { name: /Floor plan revisions/ }).and(page.locator('.open-mail'));
      await expect(row).toBeVisible();
      const update = await holdUpdate(page);
      await actFromAllMail(page, entry, 'Archive', 'Floor plan revisions');
      await update.arrived;

      await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
      if (arrival === 'sent reply') await finishSend(service, origins.appOrigin);
      else await deliverReply(origins.appOrigin, original.id);
      // Starred lists only starred messages outside Trash, so a row there needs a star on the new message.
      if (view === 'Starred' && entry === 'selection') await service.updateThreads({ ids: [plan], set: { starred: true } });
      const mixed = await savedFolders(service, plan);
      expect(mixed[original.id]).toBe('trash');
      expect(Object.values(mixed).sort()).toEqual([arrival === 'sent reply' ? 'archive' : 'inbox', 'trash']);
      update.release();
      await expect(movedAlert(page)).toBeVisible();
      await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
      expect(await savedFolders(service, plan)).toEqual(mixed);

      const moveToInbox = entry === 'conversation' && arrival === 'sent reply';
      if (entry === 'selection') await expect(page.getByRole('checkbox', { name: /Select .*Floor plan revisions/ })).toBeChecked();
      const retry = page.getByRole('button', { name: entry === 'selection' ? 'Archive selected' : moveToInbox ? 'Move to Inbox' : 'Archive', exact: true });
      for (let click = 0; click < 2; click++) {
        const answered = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/threads/update'));
        await retry.click();
        await (await answered).finished();
        expect(await savedFolders(service, plan)).toEqual(mixed);
        await expect(partlyTrashedAlert(page)).toBeVisible();
        await expect(movedAlert(page)).toHaveCount(0);
        await expect(page.getByText(/^Moved to /)).toHaveCount(0);
        await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
        await expect(retry).toBeEnabled();
      }

      await page.reload();
      await show(page);
      expect(await savedFolders(service, plan)).toEqual(mixed);
      const next = moveToInbox ? 'inbox' : 'archive';
      expect(writes).toEqual(['archive', next, next]);

      await openTrash(page);
      await expect(row).toBeVisible();
      if (entry === 'selection') {
        await page.getByRole('checkbox', { name: /Select .*Floor plan revisions/ }).check();
        await page.getByRole('button', { name: 'Move selected to Inbox' }).click();
      } else {
        await row.click();
        await page.getByRole('button', { name: 'Move to Inbox' }).click();
      }
      await expect(page.getByText('Moved to Inbox.')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(new Set(Object.values(await savedFolders(service, plan)))).toEqual(new Set(['inbox']));
    });
  }

  for (const [view, { open, show }] of Object.entries(mixedViews)) test(`refuses a whole ${view} batch until the conversation with messages in Trash is left out`, async ({ page, origins }) => {
    const { service, plan, schedule, folders } = await open(page, origins.appOrigin);
    const [original] = (await service.getThread(plan)).messages;
    await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
    await deliverReply(origins.appOrigin, original.id);
    await service.updateThreads({ ids: [plan], set: { starred: true } });
    await page.reload();
    await show(page);
    const mixed = await savedFolders(service, plan);
    const partlyTrashed = page.getByRole('checkbox', { name: /Select .*Floor plan revisions/ });
    await partlyTrashed.check();
    await page.getByRole('checkbox', { name: 'Select Project schedule' }).check();
    const answered = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/threads/update'));
    await page.getByRole('button', { name: 'Archive selected' }).click();
    await (await answered).finished();
    expect(await savedFolders(service, plan)).toEqual(mixed);
    expect(await folders(schedule)).toEqual(['inbox']);
    await expect(partlyTrashedAlert(page)).toBeVisible();

    await partlyTrashed.uncheck();
    await page.getByRole('button', { name: 'Archive selected' }).click();
    await expect(page.getByText('Moved to Archive.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.reload();
    await show(page);
    expect(await savedFolders(service, plan)).toEqual(mixed);
    expect(await folders(schedule)).toEqual(['archive']);
  });

  for (const [action, folder, place] of [['Delete', 'trash', 'Trash'], ['Report spam', 'spam', 'Spam']] as const) test(`${action} still moves a whole conversation that has messages in Trash`, async ({ page, origins }) => {
    const { service, plan, folders } = await openInbox(page, origins.appOrigin);
    const [original] = (await service.getThread(plan)).messages;
    await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
    await deliverReply(origins.appOrigin, original.id);
    await page.reload();
    await page.locator('button.open-mail').filter({ hasText: 'Floor plan revisions' }).click();
    await page.getByRole('button', { name: action, exact: true }).click();
    await expect(page.getByText(`Moved to ${place}.`)).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await folders(plan)).toEqual([folder]);
  });

  test('Not spam still restores a conversation that also has a message in Inbox', async ({ page, origins }) => {
    const { service, plan, folders } = await openInbox(page, origins.appOrigin);
    const [original] = (await service.getThread(plan)).messages;
    await service.updateThreads({ ids: [plan], set: { folder: 'spam' } });
    await deliverReply(origins.appOrigin, original.id);
    expect(await folders(plan)).toEqual(['inbox', 'spam']);
    await page.reload();
    await page.locator('button.open-mail').filter({ hasText: 'Floor plan revisions' }).click();
    await page.getByRole('button', { name: 'Not spam' }).click();
    await expect(page.getByText('Moved to Inbox.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await folders(plan)).toEqual(['inbox']);
  });
});

// These views lay out the same in both colours, so each case runs once on desktop and once on a phone.
test.describe('a delayed move from a label, Sent, Spam or Trash', { tag: '@once-per-layout' }, () => {
  test.use({ sending: true });

  const planMail = (page: Page) => page.locator('button.open-mail').filter({ hasText: 'Floor plan revisions' });
  const planTitle = (page: Page) => page.getByRole('heading', { name: /Floor plan revisions/ });
  const anyMoveNotice = (page: Page) => page.getByText(/^Moved to /);

  async function show(page: Page, view: string) {
    await expect(page.getByRole('searchbox')).toBeEnabled();
    await openView(page, view);
    await expect(page.getByRole('heading', { name: view, exact: true })).toBeFocused();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  }

  async function openPlanIn(page: Page, origin: string, view: string) {
    const mail = await openInbox(page, origin);
    const { service, plan } = mail;
    if (view === 'Projects') {
      const label = (await service.listLabels()).items.find(({ name }) => name === view)!;
      await service.updateThreads({ ids: [plan], set: { addLabelIds: [label.id] } });
    } else if (view === 'Sent') {
      await replyToPlan(page);
      const [{ id }] = (await service.listSends({})).items;
      const released = await fetch(`${origin}/__fixture/release-send`, { method: 'POST', body: JSON.stringify({ id, outcome: 'sent' }) });
      expect(released.ok).toBe(true);
    } else await service.updateThreads({ ids: [plan], set: { folder: view === 'Spam' ? 'spam' : 'trash' } });
    await show(page, view);
    await expect(planMail(page)).toBeVisible();
    return mail;
  }

  async function act(page: Page, action: string) {
    if (action.includes('selected')) await page.getByRole('checkbox', { name: /Select .*Floor plan revisions/ }).check();
    else {
      await planMail(page).click();
      await expect(planTitle(page)).toBeVisible();
    }
    await page.getByRole('button', { name: action, exact: true }).click();
  }

  async function notSpamInAnotherClient(browser: Browser, origin: string) {
    const context = await browser.newContext({ baseURL: origin });
    try {
      const page = await context.newPage();
      await page.goto('/');
      await show(page, 'Spam');
      await act(page, 'Not spam');
      await expect(page.getByText('Moved to Inbox.')).toBeVisible();
    } finally { await context.close(); }
  }

  const moves = [
    ['Projects', 'Archive selected', 'archive'], ['Projects', 'Archive', 'archive'],
    ['Sent', 'Archive selected', 'archive'], ['Sent', 'Archive', 'archive'],
    ['Spam', 'Move selected to Inbox', 'inbox'], ['Spam', 'Move to Inbox', 'inbox'], ['Spam', 'Not spam', 'inbox'],
  ] as const;

  for (const [view, action, folder] of moves) {
    test(`${action} from ${view} leaves a conversation in Trash when another client moved it first`, async ({ page, browser, origins }) => {
      const { plan, writes, folders } = await openPlanIn(page, origins.appOrigin, view);
      const update = await holdUpdate(page);
      await act(page, action);
      await update.arrived;
      if (view === 'Spam') await notSpamInAnotherClient(browser, origins.appOrigin);
      await trashInAnotherClient(browser, origins.appOrigin);
      expect(await folders(plan)).toEqual(['trash']);
      const answered = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/threads/update'));
      update.release();
      await (await answered).finished();
      expect(await folders(plan)).toEqual(['trash']);
      await expect(movedAlert(page)).toBeVisible();
      await expect(anyMoveNotice(page)).toHaveCount(0);
      await expect(planTitle(page)).toHaveCount(0);
      await expect(planMail(page)).toHaveCount(0);
      await page.reload();
      await show(page, 'Trash');
      await expect(planMail(page)).toBeVisible();
      expect(await folders(plan)).toEqual(['trash']);
      expect(writes.filter(Boolean)).toEqual([folder]);
    });

    test(`${action} from ${view} still works when nothing else changes`, async ({ page, origins }) => {
      const { plan, writes, folders } = await openPlanIn(page, origins.appOrigin, view);
      await act(page, action);
      await expect(page.getByText(folder === 'inbox' ? 'Moved to Inbox.' : 'Moved to Archive.')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(await folders(plan)).toEqual([folder]);
      expect(writes.filter(Boolean)).toEqual([folder]);
    });
  }

  test('Not spam succeeds when another client already did it', async ({ page, browser, origins }) => {
    const { plan, folders } = await openPlanIn(page, origins.appOrigin, 'Spam');
    const update = await holdUpdate(page);
    await act(page, 'Not spam');
    await update.arrived;
    await notSpamInAnotherClient(browser, origins.appOrigin);
    update.release();
    await expect(page.getByText('Moved to Inbox.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(await folders(plan)).toEqual(['inbox']);
  });

  for (const action of ['Move selected to Inbox', 'Move to Inbox']) {
    test(`${action} from Trash leaves the rest of the conversation in Trash when another client moved it there`, async ({ page, origins }) => {
      const { service, plan, folders } = await openPlanIn(page, origins.appOrigin, 'Trash');
      const [original] = (await service.getThread(plan)).messages;
      const delivered = await fetch(`${origins.appOrigin}/__fixture/deliver-reply`, { method: 'POST', body: JSON.stringify({ inReplyTo: original.id }) });
      expect(delivered.ok).toBe(true);
      // Opening unread mail sends its own update, which would be held in place of the move.
      await service.updateThreads({ ids: [plan], set: { unread: false } });
      expect(await folders(plan)).toEqual(['inbox', 'trash']);
      await page.reload();
      await show(page, 'Trash');
      const update = await holdUpdate(page);
      await act(page, action);
      await update.arrived;
      const reply = page.getByRole('button', { name: 'Reply', exact: true });
      await expect(reply).toHaveCount(action === 'Move to Inbox' ? 1 : 0);
      await service.updateThreads({ ids: [plan], set: { folder: 'trash' } });
      const answered = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/threads/update'));
      update.release();
      await (await answered).finished();
      expect(await folders(plan)).toEqual(['trash']);
      await expect(movedAlert(page)).toBeVisible();
      await expect(anyMoveNotice(page)).toHaveCount(0);

      await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
      // The alert shows before the open conversation is read again. Mail in Trash has no Reply.
      await expect(reply).toHaveCount(0);
      await page.getByRole('button', { name: action, exact: true }).click();
      await expect(page.getByText('Moved to Inbox.')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      expect(await folders(plan)).toEqual(['inbox']);
    });
  }

  for (const [view, folder, place] of [['Projects', 'trash', 'Trash'], ['Projects', 'spam', 'Spam'], ['Sent', 'trash', 'Trash'], ['Spam', 'trash', 'Trash']] as const) {
    test(`a ${view} row that has moved to ${place} does not open`, async ({ page, origins }) => {
      const { service, plan, writes, folders } = await openPlanIn(page, origins.appOrigin, view);
      await service.updateThreads({ ids: [plan], set: { folder } });
      await planMail(page).click();
      await expect(discardedAlert(page, place)).toBeVisible();
      await expect(planTitle(page)).toHaveCount(0);
      await expect(planMail(page)).toHaveCount(0);
      expect(await folders(plan)).toEqual([folder]);
      expect(writes.filter(Boolean)).toEqual([]);
    });
  }

  for (const [view, closes] of [['Projects', true], ['Sent', true], ['Spam', true], ['Trash', false]] as const) {
    test(`an open ${view} conversation ${closes ? 'closes once it is found in Trash' : 'stays open when it is starred elsewhere'}`, async ({ page, origins }) => {
      const { service, plan } = await openPlanIn(page, origins.appOrigin, view);
      await planMail(page).click();
      await expect(planTitle(page)).toBeVisible();
      await service.updateThreads({ ids: [plan], set: closes ? { folder: 'trash' } : { starred: true } });
      const read = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith(`/threads/${plan}`));
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await (await read).finished();
      await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
      await expect(planTitle(page)).toHaveCount(closes ? 0 : 1);
    });
  }
});
