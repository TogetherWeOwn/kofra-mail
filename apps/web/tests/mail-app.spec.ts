import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, withMailApp } from './fixtures/mail.ts';

test.skip(({ colorScheme, isMobile }) => colorScheme === 'dark' || isMobile, 'This test opens no page.');

const shared = fileURLToPath(new URL('../node_modules/$app', import.meta.url));

async function sharedFiles() {
  const entries = await readdir(shared, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const file = join(entry.parentPath, entry.name);
    return [file.slice(shared.length + 1), { modified: (await stat(file)).mtimeMs, text: await readFile(file, 'utf8') }] as const;
  })));
}

// Parallel tests share these generated files. A rewrite empties the file first, so another mail app can read it empty.
test('starting a mail app leaves the shared SvelteKit files alone', async ({ origins }) => {
  expect(origins.appOrigin).toBeTruthy();
  const before = await sharedFiles();
  expect(Object.keys(before)).toContain('tsconfig.json');
  await withMailApp([], async () => { expect(await sharedFiles()).toEqual(before); });
});
