import { createHttpMailService } from '@riaklo/mail-contract';
import type { Page, Request, Route } from '@playwright/test';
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

test.describe('Settings reads', () => {
  const reads = ['settings', 'identities'] as const;
  const endpoint = (read: typeof reads[number]) => `**/api/v1/${read}`;

  async function ready(page: Page) {
    await page.goto('/');
    await expect(page.getByRole('searchbox')).toBeEnabled();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  }

  async function clickSettings(page: Page) {
    if (!(await settingsLink(page).isVisible())) await page.getByRole('button', { name: 'Account menu' }).click();
    await settingsLink(page).click();
  }

  async function holdRead(page: Page, read: typeof reads[number]) {
    const pending = Promise.withResolvers<Route>();
    await page.route(endpoint(read), route => { pending.resolve(route); }, { times: 1 });
    return { arrived: pending.promise };
  }

  function canceledReads(page: Page) {
    const canceled: string[] = [];
    page.on('requestfailed', request => {
      const read = reads.find(read => request.url().endsWith(`/api/v1/${read}`));
      if (read && request.failure()?.errorText === 'net::ERR_ABORTED') canceled.push(read);
    });
    return canceled;
  }

  test('Back cancels both reads on successive reopen attempts', async ({ page }) => {
    await ready(page);
    const canceled = canceledReads(page);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const [settings, identities] = await Promise.all(reads.map(read => holdRead(page, read)));
      await clickSettings(page);
      await Promise.all([settings.arrived, identities.arrived]);
      await page.evaluate(() => history.back());
      await expect(page).not.toHaveURL(/#mail-settings$/);
      await expect.poll(() => canceled.length).toBe(attempt * reads.length);
      await expect(page.getByRole('heading', { name: 'Mail settings' })).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
    }
    await clickSettings(page);
    await expect(page.getByRole('heading', { name: 'Mail settings' })).toBeFocused();
  });

  async function letFirstSettingsReadFinish(page: Page) {
    // Let the first transport and its response body finish even after cancellation.
    await page.addInitScript(() => {
      const fetch = window.fetch;
      let first = true;
      window.fetch = async (input, init) => {
        if (input !== '/api/v1/settings' || !first) return fetch(input, init);
        first = false;
        init?.signal?.addEventListener('abort', () => { document.documentElement.dataset.lateSettingsRead = 'aborted'; }, { once: true });
        const response = await fetch(input, { ...init, signal: undefined });
        const json = response.json.bind(response);
        response.json = async () => {
          const value = await json();
          setTimeout(() => { document.documentElement.dataset.lateSettingsRead = 'finished'; }, 0);
          return value;
        };
        return response;
      };
    });
  }

  test('opening a conversation cancels both Settings reads on successive attempts', async ({ page }) => {
    await ready(page);
    const canceled = canceledReads(page);
    const row = page.getByRole('button', { name: planRow });
    const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
    for (let attempt = 1; attempt <= 2; attempt++) {
      const [settings, identities] = await Promise.all(reads.map(read => holdRead(page, read)));
      await clickSettings(page);
      await expect(page).toHaveURL(/#mail-settings$/);
      await Promise.all([settings.arrived, identities.arrived]);
      await row.press('Enter');
      await expect(heading).toBeFocused();
      await expect.poll(() => canceled.length).toBe(attempt * reads.length);
      await expect(page).toHaveURL(/#mail$/);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await page.getByRole('button', { name: 'Back to list' }).click();
      await expect(row).toBeFocused();
    }
    await clickSettings(page);
    await expect(page.getByRole('heading', { name: 'Mail settings' })).toBeFocused();
  });

  test('opening a conversation in the same browser task skips the pending Settings navigation', async ({ page }) => {
    await ready(page);
    const row = page.getByRole('button', { name: planRow });
    const rowId = await row.getAttribute('id');
    const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
    const settingsHeading = page.getByRole('heading', { name: 'Mail settings' });
    const historyLength = await page.evaluate(() => history.length);
    let settingsReads = 0;
    page.on('request', request => { if (request.url().endsWith('/api/v1/settings')) settingsReads++; });

    await page.getByRole('button', { name: 'Account menu' }).click();
    const settingsHash = await settingsLink(page).evaluate((link, id) => {
      if (!(link instanceof HTMLAnchorElement)) throw new Error('Expected the Mail settings link');
      link.click();
      const hash = location.hash;
      const button = document.getElementById(id!)!;
      button.focus();
      button.click();
      return hash;
    }, rowId);
    expect(settingsHash).toBe('#mail-settings');
    await expect.soft(heading).toBeFocused();
    await expect.soft(settingsHeading).toHaveCount(0);
    await expect.soft(page.getByRole('alert')).toHaveCount(0);
    await expect(page).toHaveURL(/#mail$/);
    expect(settingsReads).toBe(0);
    expect(await page.evaluate(() => history.length)).toBe(historyLength + 1);

    await clickSettings(page);
    await expect(settingsHeading).toBeFocused();
    await expect(page).toHaveURL(/#mail-settings$/);
    expect(settingsReads).toBe(1);
  });

  for (const outcome of ['success', 'failure'] as const) test(`an open conversation ignores a late Settings ${outcome}`, async ({ page }) => {
    await letFirstSettingsReadFinish(page);
    await ready(page);
    const identities = page.waitForResponse(endpoint('identities'));
    const held = await holdRead(page, 'settings');
    await clickSettings(page);
    const [stale] = await Promise.all([held.arrived, identities]);
    await expect(page).toHaveURL(/#mail-settings$/);
    const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
    await page.getByRole('button', { name: planRow }).press('Enter');
    await expect(heading).toBeFocused();

    if (outcome === 'success') await stale.continue();
    else await stale.fulfill({ status: 500, json: { type: 'about:blank', code: 'internal', title: 'Late failure', status: 500 } });
    await expect(page.locator('html')).toHaveAttribute('data-late-settings-read', 'finished');
    await expect.soft(heading).toBeFocused();
    await expect.soft(page.getByRole('heading', { name: 'Mail settings' })).toHaveCount(0);
    await expect.soft(page.getByRole('alert')).toHaveCount(0);
    await expect(page).toHaveURL(/#mail$/);
  });

  test('Compose abandons a pending Settings read and ignores its late success', async ({ page }) => {
    await letFirstSettingsReadFinish(page);
    await ready(page);
    const identities = page.waitForResponse(endpoint('identities'));
    const held = await holdRead(page, 'settings');
    await clickSettings(page);
    const [stale] = await Promise.all([held.arrived, identities]);
    await expect(page).toHaveURL(/#mail-settings$/);

    await page.getByRole('button', { name: 'Compose', exact: true }).click();
    const compose = page.getByRole('dialog', { name: 'New message' });
    const subject = compose.getByLabel('Subject');
    await subject.fill('Still composing');
    const html = page.locator('html');
    await expect.soft(html).toHaveAttribute('data-late-settings-read', 'aborted');

    await stale.continue();
    await expect(html).toHaveAttribute('data-late-settings-read', 'finished');
    await expect.soft(page.getByRole('heading', { name: 'Mail settings', includeHidden: true })).toHaveCount(0);
    await expect.soft(page).toHaveURL(/#mail$/);
    await expect(compose).toBeVisible();
    await expect(subject).toBeFocused();
    await expect(subject).toHaveValue('Still composing');
  });

  for (const outcome of ['success', 'failure'] as const) test(`Back to list ignores a late Settings ${outcome}`, async ({ page }) => {
    await letFirstSettingsReadFinish(page);
    await ready(page);
    const row = page.getByRole('button', { name: planRow });
    const heading = page.getByRole('heading', { name: 'Floor plan revisions' });
    const settingsHeading = page.getByRole('heading', { name: 'Mail settings' });
    await row.click();
    await expect(heading).toBeFocused();

    const historyLength = await page.evaluate(() => history.length);
    const identities = page.waitForResponse(endpoint('identities'));
    const held = await holdRead(page, 'settings');
    await clickSettings(page);
    const [stale] = await Promise.all([held.arrived, identities]);
    await expect(page).toHaveURL(/#mail-settings$/);
    await page.getByRole('button', { name: 'Back to list' }).click();
    await expect(row).toBeFocused();

    if (outcome === 'success') await stale.continue();
    else await stale.fulfill({ status: 500, json: { type: 'about:blank', code: 'internal', title: 'Late failure', status: 500 } });
    await expect(page.locator('html')).toHaveAttribute('data-late-settings-read', 'finished');
    await expect.soft(row).toBeFocused();
    await expect.soft(settingsHeading).toHaveCount(0);
    await expect.soft(page.getByRole('alert')).toHaveCount(0);
    await expect(page).toHaveURL(/#mail$/);
    expect(await page.evaluate(() => history.length)).toBe(historyLength + 1);

    await clickSettings(page);
    await expect(settingsHeading).toBeFocused();
    await expect(page).toHaveURL(/#mail-settings$/);
  });

  for (const withWarnings of [false, true]) test(`Back to list clears a displayed Settings failure${withWarnings ? ' and preserves mail warnings' : ''}`, async ({ page }) => {
    await ready(page);
    const row = page.getByRole('button', { name: planRow });
    await row.click();
    await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeFocused();

    const settingsFailure = page.getByRole('alert').filter({ hasText: 'Settings unavailable' });
    const mailboxWarning = page.getByRole('alert').filter({ hasText: 'Internal error' });
    const updateWarning = page.getByRole('alert').filter({ hasText: 'Archive unavailable' });
    if (withWarnings) {
      await page.route('**/api/v1/threads/update?bound=1', route => changeIn(route.request())?.folder === 'archive'
        ? route.fulfill({ status: 500, json: { type: 'about:blank', code: 'internal', title: 'Archive unavailable', status: 500 } })
        : route.fallback());
      await page.getByRole('button', { name: 'Archive', exact: true }).click();
      await expect(updateWarning).toBeVisible();
      const { reading, failRead } = await failNextSessionRead(page);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await reading;
      failRead();
      await expect(mailboxWarning).toBeVisible();
    }

    await page.route(endpoint('settings'), route => route.fulfill({
      status: 500,
      contentType: 'application/problem+json',
      json: { type: 'about:blank', code: 'internal', title: 'Settings unavailable', status: 500 }
    }), { times: 1 });
    const failed = page.waitForResponse(endpoint('settings'));
    await clickSettings(page);
    expect((await failed).status()).toBe(500);
    await expect(settingsFailure).toBeVisible();
    await expect(page).toHaveURL(/#mail-settings$/);

    await page.getByRole('button', { name: 'Back to list' }).click();
    await expect(row).toBeFocused();
    await expect(page).toHaveURL(/#mail$/);
    await expect.soft(settingsFailure).toHaveCount(0);
    if (withWarnings) {
      await expect.soft(mailboxWarning).toBeVisible();
      await expect.soft(updateWarning).toBeVisible();
    }

    const reopened = Promise.all(reads.map(read => page.waitForResponse(endpoint(read))));
    await clickSettings(page);
    expect((await reopened).map(response => response.status())).toEqual([200, 200]);
    await expect(page.getByRole('heading', { name: 'Mail settings' })).toBeFocused();
    await expect.soft(settingsFailure).toHaveCount(0);
    if (withWarnings) {
      await expect.soft(mailboxWarning).toBeVisible();
      await expect.soft(updateWarning).toBeVisible();
    }
  });

  test('Reply clears a displayed Settings failure and resets the Settings hash', async ({ page }) => {
    await ready(page);
    const row = page.getByRole('button', { name: planRow });
    await row.click();
    await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeFocused();

    const settingsFailure = page.getByRole('alert').filter({ hasText: 'Settings unavailable' });
    await page.route(endpoint('settings'), route => route.fulfill({
      status: 500,
      contentType: 'application/problem+json',
      json: { type: 'about:blank', code: 'internal', title: 'Settings unavailable', status: 500 }
    }), { times: 1 });
    const failed = page.waitForResponse(endpoint('settings'));
    await clickSettings(page);
    expect((await failed).status()).toBe(500);
    await expect(settingsFailure).toBeVisible();
    await expect(page).toHaveURL(/#mail-settings$/);

    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'New message' })).toBeVisible();
    await expect(page).toHaveURL(/#mail$/);
    await expect(settingsFailure).toHaveCount(0);
  });

  for (const outcome of ['success', 'failure'] as const) test(`reopening ignores a late ${outcome} after Back`, async ({ page }) => {
    await letFirstSettingsReadFinish(page);
    await ready(page);
    const identities = page.waitForResponse(endpoint('identities'));
    const first = await holdRead(page, 'settings');
    await clickSettings(page);
    const [stale] = await Promise.all([first.arrived, identities]);
    await expect(page).toHaveURL(/#mail-settings$/);
    await page.evaluate(() => history.back());
    await expect(page).not.toHaveURL(/#mail-settings$/);

    const second = await holdRead(page, 'settings');
    let reopenReads = 0;
    page.on('request', request => { if (request.url().endsWith('/api/v1/settings')) reopenReads++; });
    await clickSettings(page);
    await expect.poll(() => reopenReads).toBe(1);
    const current = await second.arrived;
    if (outcome === 'success') await stale.fulfill({ json: { displayName: 'Stale settings' } });
    else await stale.fulfill({ status: 500, json: { type: 'about:blank', code: 'internal', title: 'Late failure', status: 500 } });
    await expect(page.locator('html')).toHaveAttribute('data-late-settings-read', 'finished');
    const heading = page.getByRole('heading', { name: 'Mail settings' });
    await expect(heading).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await clickSettings(page);
    await current.continue();
    await expect(heading).toBeFocused();
    expect(reopenReads).toBe(1);
  });

  for (const failed of reads) test(`failure of ${failed} cancels the other read and permits retry`, async ({ page }) => {
    await ready(page);
    const other = failed === 'settings' ? 'identities' : 'settings';
    const canceled = canceledReads(page);
    const [failure, sibling] = await Promise.all([holdRead(page, failed), holdRead(page, other)]);
    await clickSettings(page);
    const [route] = await Promise.all([failure.arrived, sibling.arrived]);
    await route.fulfill({ status: 500, json: { type: 'about:blank', code: 'internal', title: `${failed} unavailable`, status: 500 } });
    await expect(page.getByRole('alert')).toHaveText(`${failed} unavailable`);
    await expect.poll(() => canceled).toEqual([other]);
    await clickSettings(page);
    await expect(page.getByRole('heading', { name: 'Mail settings' })).toBeFocused();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('unmount cancels both pending reads in the same document', async ({ page }) => {
    await ready(page);
    const documentElement = await page.locator('html').elementHandle();
    const canceled = canceledReads(page);
    const [settings, identities] = await Promise.all(reads.map(read => holdRead(page, read)));
    await clickSettings(page);
    await Promise.all([settings.arrived, identities.arrived]);

    // A failed SvelteKit navigation replaces the page in the existing JS context.
    await page.route('**/__data.json*', route => route.fulfill({ status: 500, json: { message: 'Page replaced' } }));
    await page.locator('#mail-content').evaluate(main => {
      // Remove the hash without firing hashchange so the reads are still pending at unmount.
      history.replaceState(history.state, '', '/');
      const link = document.createElement('a');
      link.href = '/';
      main.append(link);
      link.click();
    });
    await expect(page.getByRole('heading', { name: 'Page replaced' })).toBeVisible();
    expect(await documentElement!.evaluate(element => element === document.documentElement)).toBe(true);
    await expect.poll(() => [...canceled].sort()).toEqual(['identities', 'settings']);
  });
});
