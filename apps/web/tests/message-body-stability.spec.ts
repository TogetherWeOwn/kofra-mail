import type { Route } from '@playwright/test';
import { expect, test } from './fixtures/mail';

test('keeps buttons below a formatted message stationary and clickable while the body loads', async ({ page }) => {
  const bodyStarted = Promise.withResolvers<void>();
  const releaseBody = Promise.withResolvers<void>();
  await page.route('**/body-url?*', async (route) => {
    bodyStarted.resolve();
    await releaseBody.promise;
    await route.continue();
  }, { times: 1 });

  await page.goto('/');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await bodyStarted.promise;

  const download = page.getByRole('button', { name: 'Download floor-plan-notes.txt' });
  const saveToDrive = page.getByRole('button', { name: 'Save floor-plan-notes.txt to Drive' });
  const reply = page.getByRole('button', { name: 'Reply', exact: true });
  const forward = page.getByRole('button', { name: 'Forward', exact: true });

  const positions = async () => ({
    download: Math.round((await download.boundingBox())!.y),
    saveToDrive: Math.round((await saveToDrive.boundingBox())!.y),
    reply: Math.round((await reply.boundingBox())!.y),
    forward: Math.round((await forward.boundingBox())!.y),
  });

  const before = await positions();
  const box = (await download.boundingBox())!;
  const minted = page.waitForResponse((response) => /\/api\/v1\/messages\/[^/]+\/attachments\/\d+\/url\b/.test(new URL(response.url()).pathname));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  releaseBody.resolve();
  await expect(page.locator('iframe[title="Formatted message: Floor plan revisions"]')).toBeVisible();
  expect(await positions()).toEqual(before);
  await page.mouse.up();
  expect((await minted).ok()).toBe(true);
});

test('keeps Reply clickable when a press starts before the formatted body loads', async ({ page }) => {
  const bodyStarted = Promise.withResolvers<void>();
  const releaseBody = Promise.withResolvers<void>();
  await page.route('**/body-url?*', async (route) => {
    bodyStarted.resolve();
    await releaseBody.promise;
    await route.continue();
  }, { times: 1 });

  await page.goto('/');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await bodyStarted.promise;

  const reply = page.getByRole('button', { name: 'Reply', exact: true });
  const box = (await reply.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  releaseBody.resolve();
  await expect(page.locator('iframe[title="Formatted message: Floor plan revisions"]')).toBeVisible();
  await page.mouse.up();
  await expect(page.getByRole('dialog', { name: 'New message' })).toBeVisible();
});

test('keeps Reply clickable when the formatted body URL fails mid-press', async ({ page }) => {
  const body = Promise.withResolvers<Route>();
  await page.route('**/body-url?*', body.resolve, { times: 1 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  const route = await body.promise;

  await page.getByRole('button', { name: 'Reply', exact: true }).hover();
  await page.mouse.down();
  await route.fulfill({ status: 500 });
  await expect(page.getByText('Formatted message unavailable. Showing plain text.')).toBeVisible();
  await page.mouse.up();
  await expect(page.getByRole('dialog', { name: 'New message' })).toBeVisible();
});

test('falls back to plain text when the formatted body URL fails', async ({ page }) => {
  await page.route('**/body-url?*', (route) => route.fulfill({ status: 500 }), { times: 1 });
  await page.goto('/');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await expect(page.getByText('Formatted message unavailable. Showing plain text.')).toBeVisible();
  await expect(page.getByText(/I’ve attached the latest floor plan/)).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Show images' })).toHaveCount(0);
});
