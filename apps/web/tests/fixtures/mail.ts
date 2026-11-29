import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test as playwright } from '@playwright/test';

// `fileLink`: a sent file link (M3-13) on the content bridge, with the values its page must show.
interface FileLinkFixture { path: string; name: string; senderName: string; senderEmail: string; size: number; sha256: string }
interface Origins { appOrigin: string; contentOrigin: string; fileLink?: FileLinkFixture }
function isOrigins(value: unknown): value is Origins {
  return !!value && typeof value === 'object' && 'appOrigin' in value && 'contentOrigin' in value
    && typeof value.appOrigin === 'string' && typeof value.contentOrigin === 'string';
}

export const test = playwright.extend<{ origins: Origins; contentOriginEnabled: boolean; realContent: boolean; inlineCids: boolean; fileLinks: boolean; sending: boolean; draftUploads: boolean }>({
  contentOriginEnabled: [true, { option: true }],
  realContent: [false, { option: true }],
  inlineCids: [false, { option: true }],
  fileLinks: [false, { option: true }],
  sending: [false, { option: true }],
  draftUploads: [false, { option: true }],
  origins: async ({ contentOriginEnabled, realContent, inlineCids, fileLinks, sending, draftUploads }, use) => {
    const flags = [...(contentOriginEnabled ? [] : ['--plain']), ...(realContent ? ['--real-content'] : []), ...(inlineCids ? ['--inline-cids'] : []),
      ...(fileLinks ? ['--file-links'] : []), ...(sending ? ['--sending'] : []), ...(draftUploads ? ['--draft-uploads'] : [])];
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
  },
  baseURL: async ({ origins }, use) => { await use(origins.appOrigin); },
});

export { expect } from '@playwright/test';
