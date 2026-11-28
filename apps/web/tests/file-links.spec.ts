import AxeBuilder from '@axe-core/playwright';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from './fixtures/mail';

// A recipient's view of a revocable file link (M3-13): the page served by the
// real content Worker on the link host, with the file in a local fake S3 bucket.
test.use({ realContent: true, fileLinks: true });

const BIDI = /[\p{Bidi_Control}]/u;

test('compose switches a large attachment to a downloadable link', async ({ page, origins }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  await page.getByRole('textbox', { name: 'To', exact: true }).fill('friend@example.net');
  const bytes = Buffer.alloc(4 * 1024 * 1024, 91);
  const picker = page.getByLabel('Upload attachments');
  await expect(picker).toBeEnabled();
  let partAttempts = 0;
  await page.route('**/api/v1/link-uploads/*/parts/1', async route => {
    if (++partAttempts !== 1) return route.continue();
    await route.fulfill({ status: 503, contentType: 'application/problem+json', json: {
      type: 'urn:kofra-mail:problem:unavailable', title: 'unavailable', status: 503, code: 'unavailable', retryAfterSeconds: 0,
    } });
  });
  await picker.setInputFiles({ name: 'large.bin', mimeType: 'application/octet-stream', buffer: bytes });
  await expect(page.getByText('large.bin (download link)')).toBeVisible();
  expect(partAttempts).toBe(2);
  await expect(page.getByText('Files that do not fit are shared as download links.')).toBeVisible();
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  const release = await page.request.post(`${origins.appOrigin}/__fixture/release-upload`);
  expect(release.status()).toBe(200);
  const { path } = await release.json();
  expect((await page.goto(`${origins.contentOrigin}${path}`))?.status()).toBe(200);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download' }).click()]);
  expect(createHash('sha256').update(await readFile((await download.path())!)).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
});

test('compose keeps a small attachment inline when file links are enabled', async ({ page, origins }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const picker = page.getByLabel('Upload attachments');
  await expect(picker).toBeEnabled();
  await picker.setInputFiles({ name: 'small.txt', mimeType: 'text/plain', buffer: Buffer.from('small file') });
  await expect(page.getByText('small.txt', { exact: true })).toBeVisible();
  await expect(page.getByText('Files that do not fit are shared as download links.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  const response = await page.request.get(`${origins.appOrigin}/api/v1/drafts`);
  expect(response.status()).toBe(200);
  expect((await response.json()).items[0].attachments).toEqual([expect.objectContaining({ kind: 'upload', name: 'small.txt' })]);
});

test('a recipient downloads a linked file from its page, and hostile names render as text', async ({ page, origins }) => {
  const link = origins.fileLink!;
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  const response = await page.goto(`${origins.contentOrigin}${link.path}`);
  expect(response?.status()).toBe(200);
  const headers = response!.headers();
  expect(headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['cache-control']).toBe('private, no-store');
  await expect(page.getByRole('heading', { name: 'Shared file' })).toBeVisible();
  // The names are shown as the text they are, without their bidi controls.
  await expect(page.locator('.file')).toHaveText(link.name.replace(BIDI, ''));
  await expect(page.getByText(`${link.senderName.replace(BIDI, '')} <${link.senderEmail}>`)).toBeVisible();
  expect(await page.locator('main img, main script').count()).toBe(0);
  expect(await page.evaluate(() => (globalThis as { pwned?: unknown }).pwned)).toBeUndefined();
  expect(BIDI.test(await page.locator('main').innerText())).toBe(false);
  await expect(page.getByRole('button', { name: 'Report abuse' })).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Download' }).click()]);
  const bytes = await readFile((await download.path())!);
  expect(bytes.byteLength).toBe(link.size);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(link.sha256);
  expect(BIDI.test(download.suggestedFilename())).toBe(false);
  expect(dialogs).toEqual([]);
  expect(await page.evaluate(() => (globalThis as { pwned?: unknown }).pwned)).toBeUndefined();
});
