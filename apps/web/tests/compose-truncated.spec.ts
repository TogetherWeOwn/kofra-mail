import AxeBuilder from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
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

for (const [action, prefix] of [['Forward', 'Fwd'], ['Reply', 'Re']]) {
  test(`${action} clears the truncation warning only when the entire quote is removed`, async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('searchbox')).toBeEnabled();
    await folder(page, 'All mail');
    await page.getByRole('button', { name: /^Mira Chen.*Long plain message/ }).click();
    await page.getByRole('button', { name: action, exact: true }).click();

    const compose = page.getByRole('dialog', { name: 'New message' });
    const body = compose.getByLabel('Message body');
    const notice = compose.getByText(truncatedNotice, { exact: true });
    const send = compose.getByRole('button', { name: 'Send', exact: true });
    await expect(notice).toBeVisible();
    await body.fill('My own words\n> Preview of long plain message');
    await expect(notice).toBeVisible();
    await expect(send).toHaveAccessibleDescription(/quoted text was cut off/i);

    await body.fill('My own words');
    await expect(notice).toHaveCount(0);
    await expect(send).not.toHaveAccessibleDescription(/cut off/i);
    await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(compose).toBeHidden();
    await folder(page, 'Drafts');
    await page.getByRole('button', { name: `Open draft ${prefix}: Long plain message` }).click();
    await expect(body).toHaveValue('My own words');
    await expect(notice).toHaveCount(0);
    await expect(send).not.toHaveAccessibleDescription(/cut off/i);
  });
}

test('warns in Compose when quoted text is truncated and stays silent for short messages', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();

  await folder(page, 'All mail');
  const unread = page.locator('#count-all');
  const beforeOpen = await unread.innerText();
  await page.getByRole('button', { name: /^Mira Chen.*Long plain message/ }).click();
  await expect(unread).not.toHaveText(beforeOpen);
  await page.getByRole('button', { name: 'Forward', exact: true }).click();

  const compose = page.getByRole('dialog', { name: 'New message' });
  const notice = compose.getByText(truncatedNotice, { exact: true });
  const send = compose.getByRole('button', { name: 'Send', exact: true });
  await expect(notice).toBeVisible();
  await expect(send).toHaveAccessibleDescription(/quoted text was cut off/i);
  await expect(compose.getByLabel('Message body')).not.toHaveValue(/Unique tail after the preview/);
  await noSeriousIssues(page);

  // Marking the message read left the list stale. Focus checks views once,
  // then refreshes the list. Hold that second response until we see it busy.
  const refreshViews = Promise.withResolvers<Route>();
  let views = 0;
  await page.route('**/api/v1/views?bound=1', route => {
    if (++views === 1) return route.continue();
    refreshViews.resolve(route);
  }, { times: 2 });
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new Event('focus'));
  });
  const route = await refreshViews.promise;
  const response = await route.fetch();
  expect(response.ok()).toBe(true);
  const content = page.locator('#mail-content');
  await expect(content).toHaveAttribute('aria-busy', 'true');
  await route.fulfill({ response });
  await expect(content).toHaveAttribute('aria-busy', 'false');
  await expect(content.locator('[role="alert"]')).toHaveCount(0);
  await expect(notice).toBeVisible();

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
