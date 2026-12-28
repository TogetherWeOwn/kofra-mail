import { expect, test } from './fixtures/mail';

test.skip(({ isMobile }) => !isMobile, 'Desktop keeps navigation open.');

test('opens mobile navigation when tapped before the page finishes hydrating', async ({ page }) => {
  await page.route('**/src/routes/+page.svelte*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  await page.goto('/');
  const drafts = page.getByRole('button', { name: 'Drafts', exact: true });
  if (!(await drafts.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await drafts.click();
  await expect(page.getByRole('heading', { name: 'Drafts', exact: true })).toBeVisible();
  await expect(page.getByText('No drafts.')).toBeVisible();
});

test('keeps mobile navigation open through initial session load and closes it on session expiry', async ({ page }) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/v1/session', async (route) => {
    started.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });

  await page.goto('/');
  await started.promise;
  await page.getByRole('button', { name: 'Navigation menu' }).click();
  const drafts = page.getByRole('button', { name: 'Drafts', exact: true });
  await expect(drafts).toBeVisible();
  await expect(drafts).toBeDisabled();
  release.resolve();
  await drafts.click();
  await expect(page.getByRole('heading', { name: 'Drafts', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Navigation menu' }).click();
  await expect(drafts).toBeVisible();
  await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
  await page.route('**/api/v1/session', (route) => route.fulfill({
    status: 401,
    json: { type: 'urn:kofra-mail:problem:unauthenticated', title: 'Mail session expired', status: 401, code: 'unauthenticated' },
  }), { times: 1 });
  const rejected = page.waitForResponse((response) => response.url().endsWith('/api/v1/session') && response.status() === 401);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await rejected;
  await expect(drafts).toBeHidden();
});
