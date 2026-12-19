import AxeBuilder from '@axe-core/playwright';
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
    const thread = (tab: Page) => tab.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ });
    const save = (tab: Page) => tab.getByRole('button', { name: 'Save floor-plan-notes.txt to Drive' });
    const saved = (tab: Page) => tab.waitForResponse(response => response.url().endsWith('/save-to-drive'));
    await page.goto('/');
    await thread(page).click();
    let lost: { driveFileId: string } | undefined;
    await page.route('**/save-to-drive', async route => {
      lost = await (await route.fetch()).json();
      await route.abort('connectionreset');
    }, { times: 1 });
    await save(page).click();
    await expect.poll(() => lost).toBeDefined();
    await page.evaluate(() => localStorage.clear());
    const tab = await page.context().newPage();
    await tab.goto('/');
    await thread(tab).click();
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
    await route.fulfill({ json: { ...session, mailbox: undefined } });
  });
  await page.getByRole('searchbox').fill('invoice');
  await page.getByRole('searchbox').press('Enter');
  await expect(page.getByRole('heading', { name: 'No mailbox assigned' })).toBeVisible();
  expect(requests).toBe(1);
  await expect(page.getByRole('searchbox')).toHaveValue('');
});
