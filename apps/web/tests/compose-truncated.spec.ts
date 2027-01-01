import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/mail';

test.use({ sending: true });

const truncatedNotice = 'The quoted text was cut off. The end of the original message is not included.';

async function noSeriousIssues(page: Page) {
  expect((await new AxeBuilder({ page }).exclude('iframe').analyze()).violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

async function folder(page: Page, name: 'Inbox' | 'Drafts' | 'All mail') {
  const button = page.getByRole('button', { name, exact: true });
  if (!(await button.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await button.click();
}

async function forwardLongMessage(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();

  await folder(page, 'All mail');
  await page.getByRole('button', { name: /^Mira Chen.*Long plain message/ }).click();
  await page.getByRole('button', { name: 'Forward', exact: true }).click();
  return page.getByRole('dialog', { name: 'New message' });
}

async function hideAndFocus(page: Page, persisted: boolean) {
  const views = page.waitForResponse('**/api/v1/views?bound=1');
  await page.evaluate((persisted) => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted }));
    window.dispatchEvent(new Event('focus'));
  }, persisted);
  // The focus check applies the session before requesting the mailbox views.
  expect((await views).ok()).toBe(true);
}

test('warns in Compose when quoted text is truncated and stays silent for short messages', async ({ page }) => {
  const compose = await forwardLongMessage(page);
  const notice = compose.getByText(truncatedNotice, { exact: true });
  const send = compose.getByRole('button', { name: 'Send', exact: true });
  await expect(notice).toBeVisible();
  await expect(send).toHaveAccessibleDescription(/quoted text was cut off/i);
  await expect(compose.getByLabel('Message body')).not.toHaveValue(/Unique tail after the preview/);
  await noSeriousIssues(page);

  await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(compose).toBeHidden();
  await folder(page, 'Drafts');
  await page.getByRole('button', { name: 'Open draft Fwd: Long plain message' }).click();
  await expect(notice).toBeVisible();
  await compose.getByRole('button', { name: 'Discard draft' }).click();
  await expect(compose).toBeHidden();

  await folder(page, 'All mail');
  await page.getByRole('button', { name: /^Mira Chen.*Long plain message/ }).click();
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(notice).toBeVisible();
  await compose.getByRole('button', { name: 'Discard draft' }).click();
  await expect(compose).toBeHidden();

  await folder(page, 'Inbox');
  await page.getByRole('button', { name: /^Mira Chen.*Project schedule/ }).click();
  await page.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(compose).toBeVisible();
  await expect(notice).toHaveCount(0);
  await expect(send).not.toHaveAccessibleDescription(/cut off/i);

  await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(compose).toBeHidden();
  await folder(page, 'Drafts');
  await page.getByRole('button', { name: 'Open draft Fwd: Project schedule' }).click();
  await expect(compose).toBeVisible();
  await expect(notice).toHaveCount(0);
  await compose.getByRole('button', { name: 'Discard draft' }).click();
  await expect(compose).toBeHidden();

  await folder(page, 'Inbox');
  await page.getByRole('button', { name: /^Mira Chen.*Project schedule/ }).click();
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(compose).toBeVisible();
  await expect(notice).toHaveCount(0);
  await compose.getByRole('button', { name: 'Discard draft' }).click();
});

test('keeps the Compose quote warning after persisted pagehide and focus', async ({ page }) => {
  const compose = await forwardLongMessage(page);
  const notice = compose.getByText(truncatedNotice, { exact: true });
  await expect(notice).toBeVisible();

  await hideAndFocus(page, true);
  await expect(notice).toBeVisible();

  await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(compose).toBeHidden();
  await folder(page, 'Drafts');
  await page.getByRole('button', { name: 'Open draft Fwd: Long plain message' }).click();
  await expect(notice).toBeVisible();
});

test('clears the Compose quote warning after uncached pagehide and focus', async ({ page }) => {
  const compose = await forwardLongMessage(page);
  const notice = compose.getByText(truncatedNotice, { exact: true });
  await expect(notice).toBeVisible();

  await hideAndFocus(page, false);
  await expect(compose).toBeVisible();
  await expect(notice).toHaveCount(0);
});
