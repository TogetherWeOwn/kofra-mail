import { createHttpMailService } from '@riaklo/mail-contract';
import type { Page, Request } from '@playwright/test';
import { expect, test } from './fixtures/mail';

function serviceAt(origin: string) {
  return createHttpMailService({ baseUrl: `${origin}/api/v1`, fetch: (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'GET') request.headers.set('Origin', origin);
    return fetch(request);
  } });
}

const planRow = /^Mira Chen.*Floor plan revisions/;

const changeIn = (request: Request) => request.url().includes('/threads/update') ? request.postDataJSON().set : undefined;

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

async function failNextSessionRead(page: Page) {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/session', async route => {
    reading.resolve();
    await release.promise;
    await route.fulfill({ status: 500, json: { type: 'about:blank', title: 'Internal error', status: 500, code: 'internal' } });
  }, { times: 1 });
  return { reading: reading.promise, failRead: release.resolve };
}

async function expectMailboxHidden(page: Page) {
  await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Mailbox not confirmed' })).toBeVisible();
  await expect(page.locator('button.open-mail')).toHaveCount(0);
  await expect(page.locator('#mail-content')).not.toContainText('Floor plan revisions');
  await expect(page.getByRole('searchbox')).toBeDisabled();
  await expect(page.getByRole('searchbox')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeDisabled();
}

const retryMailbox = (page: Page) => page.getByRole('button', { name: 'Try again', exact: true });

for (const view of ['Inbox', 'search']) for (const action of ['Archive', 'star']) for (const outcome of ['another mailbox', 'the original mailbox', 'no mailbox']) {
  test(`a delayed ${action} from ${view} is not replayed when a failed session read is retried and finds ${outcome}`, async ({ page, origins }) => {
    const service = serviceAt(origins.appOrigin);
    const session = await service.getSession();
    const mailbox = session.mailbox!;
    const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
    const other = (await service.listMailboxes({})).items.find(box => box.id !== mailbox.id)!;
    const plan = (await service.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions')!;
    await page.goto('/');
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    if (view === 'search') {
      await page.getByRole('searchbox').fill('floor');
      await page.getByRole('searchbox').press('Enter');
      await expect(page.locator('button.open-mail')).toHaveCount(1);
    }
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    const writes: { set: unknown; status: number }[] = [];
    page.on('response', response => {
      const set = changeIn(response.request());
      if (set) writes.push({ set, status: response.status() });
    });
    const write = await holdUpdate(page);
    if (action === 'star') await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
    else {
      await page.getByRole('checkbox', { name: 'Select Floor plan revisions' }).check();
      await page.getByRole('button', { name: 'Archive selected' }).click();
    }
    await write.arrived;

    await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
    if (outcome === 'another mailbox') await service.updateMailbox(other.id, { ownerUserId: session.user.id });
    const { reading, failRead } = await failNextSessionRead(page);
    let reads = 0;
    page.on('request', request => { if (request.url().endsWith('/api/v1/session')) reads++; });
    write.release();
    await reading;
    await expectMailboxHidden(page);
    await expect(page.getByText('Checking your mailbox…')).toBeVisible();
    failRead();
    await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
    await expectMailboxHidden(page);
    expect(reads).toBe(1);
    const rejected = [{ set: action === 'star' ? { starred: true } : { folder: 'archive' }, status: 403 }];
    expect(writes).toEqual(rejected);

    if (outcome === 'the original mailbox') await service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
    await retryMailbox(page).click();
    if (outcome === 'no mailbox') {
      await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeFocused();
      await expect(page.getByRole('searchbox')).toBeDisabled();
    } else {
      await expect(page.getByRole('heading', { name: 'Inbox' })).toBeFocused();
      await expect(page.getByRole('searchbox')).toBeEnabled();
    }
    if (outcome === 'the original mailbox') await expect(page.getByRole('button', { name: 'Star Floor plan revisions' })).toBeVisible();
    else await expect(page.getByRole('button', { name: planRow })).toHaveCount(0);
    if (outcome === 'another mailbox') await expect(page.getByText('No conversations here.')).toBeVisible();
    await expect(retryMailbox(page)).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(reads).toBe(2);

    if (outcome === 'another mailbox') {
      expect((await service.listThreads({ view: 'all' })).items).toEqual([]);
      await service.updateMailbox(other.id, { ownerUserId: other.ownerUserId });
    }
    if (outcome !== 'the original mailbox') await service.updateMailbox(mailbox.id, { ownerUserId: session.user.id });
    await page.reload();
    await expect(page.getByRole('button', { name: 'Star Floor plan revisions' })).toBeVisible();
    expect((await service.getThread(plan.id)).thread).toMatchObject({ folders: ['inbox'], starred: false });
    expect(writes).toEqual(rejected);
  });
}

test('a mailbox retry that fails can be used again', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const mailbox = (await service.getSession()).mailbox!;
  const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
  await page.goto('/');
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
  const failure = page.getByText('Your mail stays hidden until Mail can check your mailbox.');
  const first = await failNextSessionRead(page);
  await page.getByRole('button', { name: 'Star Floor plan revisions' }).click();
  await first.reading;
  first.failRead();
  await expect(failure).toBeVisible();

  const second = await failNextSessionRead(page);
  let reads = 0;
  page.on('request', request => { if (request.url().endsWith('/api/v1/session')) reads++; });
  await retryMailbox(page).focus();
  await page.keyboard.press('Enter');
  await second.reading;
  await expect(page.getByText('Checking your mailbox…')).toBeVisible();
  await page.keyboard.press('Enter');
  second.failRead();
  await expect(failure).toBeVisible();
  await expect(retryMailbox(page)).toBeFocused();
  await expectMailboxHidden(page);
  expect(reads).toBe(1);

  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeFocused();
  expect(reads).toBe(2);
});

test('a refused settings read does not claim that no mailbox is assigned until a session read says so', async ({ page, origins }) => {
  const service = serviceAt(origins.appOrigin);
  const mailbox = (await service.getSession()).mailbox!;
  const next = (await service.listMembers({})).items.find(member => !member.hasMailbox)!;
  await page.goto('/');
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await service.updateMailbox(mailbox.id, { ownerUserId: next.id });
  const { reading, failRead } = await failNextSessionRead(page);
  await page.evaluate(() => { location.hash = '#mail-settings'; });
  await reading;
  failRead();
  await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
  await expectMailboxHidden(page);
  await retryMailbox(page).click();
  await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeFocused();
});

const settingsLink = (page: Page) => page.getByRole('link', { name: 'Mail settings' });

for (const refusal of [
  { status: 403, code: 'forbidden', title: 'Refused' },
  { status: 500, code: 'internal', title: 'Internal error' },
]) {
  test(`one click opens settings after a settings read failed with ${refusal.status}`, async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await page.route('**/api/v1/settings', route => route.fulfill({ status: refusal.status, json: { type: 'about:blank', ...refusal } }), { times: 1 });
    const sessionRead = page.waitForResponse('**/api/v1/session');
    const refused = page.waitForResponse('**/api/v1/settings');
    await page.getByRole('button', { name: 'Account menu' }).click();
    await settingsLink(page).click();
    expect((await refused).status()).toBe(refusal.status);
    if (refusal.status === 403) await sessionRead;
    else {
      sessionRead.catch(() => {});
      await expect(page.getByRole('alert')).toBeVisible();
    }
    await expect(page.getByRole('button', { name: planRow })).toBeVisible();
    await expect(page.getByRole('searchbox')).toBeEnabled();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');

    const release = Promise.withResolvers<void>();
    let reads = 0;
    await page.route('**/api/v1/settings', async route => {
      reads++;
      await release.promise;
      await route.continue();
    });
    // The account menu is still open from the first click.
    await settingsLink(page).click();
    await expect.poll(() => reads).toBe(1);
    // Clicking again while settings load must not read them twice.
    await settingsLink(page).click();
    release.resolve();
    await expect(page.getByRole('heading', { name: 'Mail settings' })).toBeFocused();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(reads).toBe(1);
  });
}

test('a second click that arrives before hashchange does not read settings twice', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: planRow })).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  let reads = 0;
  page.on('request', request => { if (request.url().endsWith('/api/v1/settings')) reads++; });
  await page.evaluate(() => {
    location.hash = '#mail-settings';
    document.querySelector<HTMLAnchorElement>('a[href="#mail-settings"]')!.click();
  });
  await expect(page.getByRole('heading', { name: 'Mail settings' })).toBeFocused();
  expect(reads).toBe(1);
});

for (const outcome of ['success', 'failure'] as const) test(`reopening settings ignores a late ${outcome} after Back`, async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  const firstSettled = Promise.withResolvers<void>();
  let reads = 0;
  await page.route('**/api/v1/settings', async route => {
    if (++reads !== 1) {
      second.resolve();
      await releaseSecond.promise;
      return route.continue();
    }
    first.resolve();
    await releaseFirst.promise;
    try {
      if (outcome === 'success') await route.continue();
      else await route.fulfill({ status: 500, json: { type: 'about:blank', code: 'internal', title: 'Late failure', status: 500 } });
    } catch { /* Leaving settings can abort this request. */ }
    finally { firstSettled.resolve(); }
  });

  async function clickSettings() {
    if (!(await settingsLink(page).isVisible())) await page.getByRole('button', { name: 'Account menu' }).click();
    await settingsLink(page).click();
  }
  const heading = page.getByRole('heading', { name: 'Mail settings' });
  try {
    await clickSettings();
    await first.promise;
    await page.evaluate(() => history.back());
    await expect(page).not.toHaveURL(/#mail-settings$/);
    await clickSettings();
    await second.promise;
    releaseFirst.resolve();
    await firstSettled.promise;
    await expect(heading).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await clickSettings();
    releaseSecond.resolve();
    await expect(heading).toBeFocused();
    expect(reads).toBe(2);
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
  }
});

test('a failed settings load cancels its pending identities request', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  const firstIdentities = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/settings', async route => {
    await firstIdentities.promise;
    await route.fulfill({ status: 500, json: { type: 'about:blank', code: 'internal', title: 'Settings unavailable', status: 500 } });
  }, { times: 1 });
  await page.route('**/api/v1/identities', async route => {
    firstIdentities.resolve();
    await release.promise;
    await route.abort().catch(() => { /* The browser already canceled this request. */ });
  }, { times: 1 });
  const cancelled = page.waitForEvent('requestfailed', { predicate: request => request.url().endsWith('/api/v1/identities') });

  try {
    if (!(await settingsLink(page).isVisible())) await page.getByRole('button', { name: 'Account menu' }).click();
    await settingsLink(page).click();
    await expect(page.getByRole('alert')).toHaveText('Settings unavailable');
    await cancelled;
    await settingsLink(page).click();
    await expect(page.getByRole('heading', { name: 'Mail settings' })).toBeFocused();
  } finally { release.resolve(); }
});
