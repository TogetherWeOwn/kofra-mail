import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test as playwright } from '@playwright/test';

interface FileLinkFixture { path: string; name: string; senderName: string; senderEmail: string; size: number; sha256: string }
interface Origins { appOrigin: string; contentOrigin: string; fileLink?: FileLinkFixture }
function isOrigins(value: unknown): value is Origins {
  return !!value && typeof value === 'object' && 'appOrigin' in value && 'contentOrigin' in value
    && typeof value.appOrigin === 'string' && typeof value.contentOrigin === 'string';
}

/** Runs one mail app process for as long as `use` takes. */
export async function withMailApp(flags: string[], use: (origins: Origins) => Promise<void>) {
  const child = fork(fileURLToPath(new URL('./mail-app.mjs', import.meta.url)), flags, {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
  });
  const exited = once(child, 'exit');
  try {
    const origins = await Promise.race([
      once(child, 'message').then(([value]: unknown[]) => {
        if (!isOrigins(value)) throw new Error('Expected loopback Mail fixture origins.');
        return value;
      }),
      exited.then(([code, signal]) => { throw new Error(`Mail app exited before listening (${code ?? signal}).`); }),
    ]);
    await use(origins);
  } finally {
    if (child.connected) child.disconnect();
    await exited;
  }
}

export const test = playwright.extend<{ origins: Origins; contentOriginEnabled: boolean; realContent: boolean; inlineCids: boolean; fileLinks: boolean; sending: boolean; draftUploads: boolean; drive: boolean }>({
  contentOriginEnabled: [true, { option: true }],
  realContent: [false, { option: true }],
  inlineCids: [false, { option: true }],
  fileLinks: [false, { option: true }],
  sending: [false, { option: true }],
  draftUploads: [false, { option: true }],
  drive: [false, { option: true }],
  origins: async ({ contentOriginEnabled, realContent, inlineCids, fileLinks, sending, draftUploads, drive }, use) => {
    const flags = [...(contentOriginEnabled ? [] : ['--plain']), ...(realContent ? ['--real-content'] : []), ...(inlineCids ? ['--inline-cids'] : []),
      ...(fileLinks ? ['--file-links'] : []), ...(sending ? ['--sending'] : []), ...(draftUploads ? ['--draft-uploads'] : []), ...(drive ? ['--drive'] : [])];
    await withMailApp(flags, use);
  },
  baseURL: async ({ origins }, use) => { await use(origins.appOrigin); },
  // Playwright 1.65 can hide the replies to requests that start while the last route is removed,
  // as it is after `times: 1` or `unroute`. A page that uses routes therefore keeps one.
  page: async ({ page }, use) => {
    const route = page.route.bind(page);
    let kept: Promise<unknown> | undefined;
    page.route = async (...args) => {
      await (kept ??= route('**/__kept-route', (request) => request.fallback()));
      return route(...args);
    };
    await use(page);
  },
});

export { expect } from '@playwright/test';
