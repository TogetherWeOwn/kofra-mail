import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/mail';

test.use({ realContent: true });

async function openRealBody(page: Page) {
  const contentResponse = page.waitForResponse(response => new URL(response.url()).pathname.startsWith('/v1/body/'));
  const appResponse = await page.goto('/');
  await page.getByRole('button', { name: /Floor plan revisions/ }).filter({ hasText: 'Floor plan revisions' }).click();
  const frame = page.locator('iframe[title="Formatted message: Floor plan revisions"]');
  await expect(frame).toBeVisible();
  const response = await contentResponse;
  expect(response.status()).toBe(200);
  return { frame, response, appResponse };
}

test('renders a real signed body issued over RPC in the app sandboxed iframe', async ({ page, origins }) => {
  const { frame, response, appResponse } = await openRealBody(page);
  expect(appResponse?.headers()['referrer-policy']).toBe('no-referrer');
  expect(response.headers()['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
  expect(response.headers()['content-security-policy']).toContain(`frame-ancestors ${origins.appOrigin}`);
  expect(new URL(response.url()).origin).toBe(origins.contentOrigin);
  await expect(frame).toHaveAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
  await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(frame.contentFrame().getByText('Kitchen measurements revised.')).toBeVisible();
  expect(await frame.evaluate((node: HTMLIFrameElement) => node.contentDocument === null)).toBe(true);
});

test.describe('inline CID browser burst', () => {
  test.use({ inlineCids: true });
  test('six images load without retries in the actual sandboxed iframe with one shared CID read', async ({ page, request, origins }) => {
    await page.goto('/');
    const count = `${origins.contentOrigin}/__fixture/raw-reads`;
    expect(await (await request.get(count)).json()).toBe(0);
    await page.getByRole('button', { name: /Six local inline images/ }).filter({ hasText: 'Six local inline images' }).click();
    const frame = page.locator('iframe[title="Formatted message: Six local inline images"]');
    await expect(frame).toHaveAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
    const images = frame.contentFrame().locator('img');
    await expect(images).toHaveCount(6);
    await expect.poll(() => images.evaluateAll(elements => elements.map(image => (image as HTMLImageElement).naturalWidth)))
      .toEqual(Array(6).fill(1));
    const rawReads = await (await request.get(count)).json();
    expect(rawReads).toBe(1 + 1);
  });
});

test('direct-open of a signed body has an opaque origin and runs no message script', async ({ page, context }) => {
  const { response } = await openRealBody(page);
  const direct = await context.newPage();
  try {
    const result = await direct.goto(response.url());
    expect(result?.status()).toBe(200);
    expect(result?.headers()['content-security-policy']).toContain('sandbox allow-popups allow-popups-to-escape-sandbox');
    expect(await direct.evaluate(() => globalThis.origin)).toBe('null');
    await expect(direct.getByText('Kitchen measurements revised.')).toBeVisible();
    await expect(direct.locator('script')).toHaveCount(0);
    expect(await direct.evaluate(() => Object.hasOwn(globalThis, 'messageScriptRan'))).toBe(false);
  } finally { await direct.close(); }
});

test('a refused download keeps Mail open and says so, and the next click downloads the file', async ({ page, origins }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  const click = () => page.getByRole('button', { name: 'Download floor-plan-notes.txt' }).click();
  const alert = page.getByRole('alert');
  const failed = 'floor-plan-notes.txt could not be downloaded. Try again.';
  // The Worker answers 404 to a link whose signature does not match.
  await page.route('**/attachments/1/url?*', async route => {
    const response = await route.fetch();
    const link = await response.json();
    await route.fulfill({ response, json: { ...link, url: link.url.slice(0, -4) + 'AAAA' } });
  }, { times: 1 });
  const refused = page.waitForResponse(response => response.url().startsWith(`${origins.contentOrigin}/v1/att/`));
  await click();
  expect((await refused).status()).toBe(404);
  await expect(alert).toHaveText(failed);
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();

  // It answers 503 while it has no room for another message.
  await page.route(`${origins.contentOrigin}/v1/att/**`, route => route.fulfill({ status: 503, headers: { 'retry-after': '1' } }), { times: 1 });
  await click();
  await expect(alert).toHaveText(failed);
  expect(page.url()).toBe(`${origins.appOrigin}/`);

  const downloading = page.waitForEvent('download');
  await click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('floor-plan-notes.txt');
  expect(await readFile((await download.path())!, 'utf8')).toBe('Kitchen measurements revised.');
  await expect(alert).toHaveCount(0);
});
