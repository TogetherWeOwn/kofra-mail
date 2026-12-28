import AxeBuilder from '@axe-core/playwright';
import { createHttpMailService } from '@riaklo/mail-contract';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/mail';

declare global { interface Window { lateClose?: () => void } }

// Saves a domain that will be refused, and lets Escape close the dialog meanwhile. The browser queues the dialog's
// close event, so it can arrive at any later moment. The test holds it back until it calls `lateClose`.
async function escapeDuringSave(page: Page) {
  const refusal = Promise.withResolvers<void>();
  await page.route('**/api/v1/admin/domains', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await refusal.promise;
    await route.fulfill({ status: 409, json: { type: 'urn:kofra-mail:problem:domain_exists', title: 'domain exists', status: 409, code: 'domain_exists' } });
  });
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  await page.evaluate(() => { location.hash = '#mail-admin'; });
  await page.getByRole('button', { name: 'Add domain', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add domain' });
  await dialog.getByLabel('Domain name').fill('taken.example.com');
  await dialog.getByRole('button', { name: 'Save domain' }).click();
  await page.evaluate(() => window.addEventListener('close', (event) => {
    event.stopImmediatePropagation();
    const { target } = event;
    window.lateClose = () => { target?.dispatchEvent(new Event('close')); };
  }, { capture: true, once: true }));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.lateClose);
  const refused = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/v1/admin/domains' && res.status() === 409);
  return { dialog, refuse: async () => { refusal.resolve(); await refused; } };
}

test('a refused save stays visible when the refusal arrives before the close event', async ({ page }) => {
  const { dialog, refuse } = await escapeDuringSave(page);
  await refuse();
  await expect(dialog.getByRole('alert')).toHaveText('domain exists');
  await page.evaluate(() => window.lateClose?.());
  await expect(dialog.getByLabel('Domain name')).toHaveValue('taken.example.com');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('going back during a save that Escape closed causes no page error', async ({ page }) => {
  const { dialog, refuse } = await escapeDuringSave(page);
  // Listen from here on. The development server reports its own closed WebSocket while the page loads.
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goBack();
  await expect(page.getByRole('button', { name: 'Back to mail' })).toHaveCount(0);
  await page.evaluate(() => window.lateClose?.());
  await refuse();
  await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a refused save stays visible when Escape is pressed twice while it runs', async ({ page, origins }) => {
  await page.goto('/#mail-admin');
  await page.getByRole('button', { name: 'Mailboxes and aliases', exact: true }).click();
  await page.getByRole('button', { name: 'Add mailbox', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add mailbox' });
  await dialog.getByLabel('Display name').fill('Jamie Ford');
  await dialog.getByLabel('Mailbox address').fill('jamie@example.com');
  await dialog.getByRole('combobox', { name: 'Workspace member' }).selectOption('invited');
  // Another administrator takes the address while this save is on its way.
  const saving = Promise.withResolvers<void>();
  await page.route('**/api/v1/admin/mailboxes', async (route) => {
    await saving.promise;
    const other = createHttpMailService({ baseUrl: `${origins.appOrigin}/api/v1`,
      fetch: (input, init) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), origin: origins.appOrigin } }) });
    await other.createMailbox({ displayName: 'Other', primaryAddress: 'jamie@example.com', ownerUserId: 'new-admin' },
      { idempotencyKey: crypto.randomUUID() });
    await route.continue();
  }, { times: 1 });
  await dialog.getByRole('button', { name: 'Save mailbox' }).click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  saving.resolve();
  await expect(dialog.getByRole('alert')).toHaveText('address taken');
  await expect(dialog.getByLabel('Mailbox address')).toHaveValue('jamie@example.com');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
});

test('admin adds a domain, assigns a mailbox to a workspace member and creates an alias', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  const historySize = await page.evaluate(() => history.length);
  const home = page.getByRole('link', { name: 'Riaklo Mail' });
  await home.click();
  expect(await page.evaluate(() => history.length)).toBe(historySize);
  const admin = page.getByRole('button', { name: 'Mail admin', exact: true });
  if (!(await admin.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await admin.click();
  await expect(page.getByRole('heading', { name: 'Domains', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add domain', exact: true }).click();
  await page.getByLabel('Domain name').fill('sales.example.com');
  await page.getByLabel('Domain type').selectOption('alias');
  await page.getByLabel('Alias target').selectOption('example.com');
  const domain = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/domains') && res.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save domain' }).click();
  expect((await domain).request().headers()['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  await expect(page.getByRole('row', { name: /sales\.example\.com.*Alias.*Pending/i })).toBeVisible();
  await page.getByRole('button', { name: 'Mailboxes and aliases', exact: true }).click();
  await page.getByRole('button', { name: 'Add mailbox', exact: true }).click();
  await page.getByLabel('Display name').fill('Jamie Ford');
  await page.getByLabel('Mailbox address').fill('jamie@example.com');
  await page.getByRole('combobox', { name: 'Workspace member' }).selectOption({ label: 'An invitee (invited@example.com)' });
  const mailbox = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/mailboxes') && res.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save mailbox' }).click();
  const added = await mailbox;
  expect(added.request().postDataJSON().ownerUserId).toBe('invited');
  const mailboxId = (await added.json()).id;
  await expect(page.getByRole('row', { name: /Jamie Ford.*jamie@example\.com/ })).toBeVisible();
  await page.getByRole('button', { name: 'Add alias', exact: true }).click();
  await page.getByRole('combobox', { name: 'Mailbox', exact: true }).selectOption(mailboxId);
  await page.getByLabel('Alias address').fill('sales@example.com');
  await page.getByRole('button', { name: 'Save alias' }).click();
  await expect(page.getByRole('row', { name: /Jamie Ford.*sales@example\.com/ })).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  await home.click();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await home.click();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Domains', exact: true })).toBeVisible();
});

test.describe('an administrator without a mailbox', () => {
  test.use({ draftUploads: true });

  for (const check of ['succeeds', 'fails']) test(`can use Mail right after creating their own mailbox when the session check ${check}`, async ({ page }) => {
    expect((await page.request.post('/__fixture/sign-in-new-admin')).status()).toBe(204);
    await page.goto('/');
    const unassigned = page.getByRole('heading', { name: 'No mailbox assigned' });
    await expect(unassigned).toBeVisible();
    const admin = page.getByRole('button', { name: 'Mail admin', exact: true });
    if (!(await admin.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
    await admin.click();
    await page.getByRole('button', { name: 'Mailboxes and aliases', exact: true }).click();
    await page.getByRole('button', { name: 'Add mailbox', exact: true }).click();
    await page.getByLabel('Display name').fill('New admin');
    await page.getByLabel('Mailbox address').fill('first-admin@example.com');
    await page.getByRole('combobox', { name: 'Workspace member' }).selectOption('new-admin');
    if (check === 'fails') await page.route('**/api/v1/session', (route) => route.abort(), { times: 1 });
    const checked = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/v1/session');
    const loaded = ['threads', 'labels', 'views'].map((name) => page.waitForResponse((res) => new URL(res.url()).pathname === `/api/v1/${name}`));
    await page.getByRole('button', { name: 'Save mailbox' }).click();
    const session = await (await checked).response();
    if (check === 'succeeds') expect((await session!.json()).mailbox.primaryAddress).toBe('first-admin@example.com');
    else expect(session).toBeNull();
    for (const response of await Promise.all(loaded)) expect(response.status()).toBe(200);
    await expect(page.getByRole('row', { name: /New admin.*first-admin@example\.com/ })).toBeVisible();
    await page.getByRole('button', { name: 'Back to mail' }).click();
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
    await expect(unassigned).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('sees the inbox after losing a mailbox and creating a new one while both session checks fail', async ({ page, origins }) => {
    const service = createHttpMailService({ baseUrl: `${origins.appOrigin}/api/v1`, fetch: (input, init) => {
      const request = new Request(input, init);
      if (request.method !== 'GET') request.headers.set('Origin', origins.appOrigin);
      return fetch(request);
    } });
    const { user, mailbox } = await service.getSession();
    const nextOwner = (await service.listMembers({})).items.find((member) => !member.hasMailbox)!;
    await page.goto('/');
    const star = page.getByRole('button', { name: 'Star Floor plan revisions' });
    await expect(star).toBeVisible();
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await service.updateMailbox(mailbox!.id, { ownerUserId: nextOwner.id });
    const failNextCheck = () => page.route('**/api/v1/session', (route) => route.abort(), { times: 1 });
    await failNextCheck();
    await star.click();
    const unconfirmed = page.getByRole('heading', { name: 'Mailbox not confirmed' });
    await expect(page.getByText('Your mail stays hidden until Mail can check your mailbox.')).toBeVisible();
    await expect(unconfirmed).toBeVisible();

    const admin = page.getByRole('button', { name: 'Mail admin', exact: true });
    if (!(await admin.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
    await admin.click();
    await page.getByRole('button', { name: 'Mailboxes and aliases', exact: true }).click();
    await page.getByRole('button', { name: 'Add mailbox', exact: true }).click();
    await page.getByLabel('Display name').fill('Second mailbox');
    await page.getByLabel('Mailbox address').fill('second@example.com');
    await page.getByRole('combobox', { name: 'Workspace member' }).selectOption(user.id);
    await failNextCheck();
    const checkFailed = page.waitForEvent('requestfailed', (request) => new URL(request.url()).pathname === '/api/v1/session');
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/threads');
    await page.getByRole('button', { name: 'Save mailbox' }).click();
    await checkFailed;
    expect((await loaded).status()).toBe(200);
    await page.getByRole('button', { name: 'Back to mail' }).click();
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
    await expect(unconfirmed).toHaveCount(0);
    await expect(page.getByText('No conversations here.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Compose', exact: true })).toBeEnabled();
  });
});
