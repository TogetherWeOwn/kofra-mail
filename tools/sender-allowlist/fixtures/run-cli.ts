import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../cli.ts';

const [origin, mode, directory, wranglerMode, staleAt] = process.argv.slice(2);
let checks = 0;
const fakeWrangler = fileURLToPath(new URL('./wrangler.ts', import.meta.url));
const generated = wranglerMode === 'generated' || wranglerMode === 'generated-observability';
process.exitCode = await runCli(mode, { ...process.env, RUNNER_TEMP: directory }, {
  ...(generated ? {} : { configPath: join(directory, 'wrangler.jsonc') }),
  request: ((input, options) => {
    const url = new URL(String(input));
    return fetch(origin + url.pathname + url.search, options);
  }) as typeof fetch,
  checkMain() { if (++checks === Number(staleAt)) throw new Error('Fixture stale tip'); },
  wrangler: [process.execPath, fakeWrangler, wranglerMode],
});
