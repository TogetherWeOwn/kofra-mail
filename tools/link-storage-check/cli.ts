import { readFileSync } from 'node:fs';
import { configuredLinkHost, deployCheck } from './check.ts';

const backendConfig = process.env.LINK_BACKEND_CONFIG ?? new URL('../../workers/mail-backend/wrangler.jsonc', import.meta.url).pathname;
let configHost: string | undefined;
try { configHost = configuredLinkHost(readFileSync(backendConfig, 'utf8')); }
catch {
  console.log(JSON.stringify({ config: 'invalid' }));
  process.exit(1);
}
const { ok, lines } = await deployCheck(process.env, undefined, configHost);
for (const line of lines) console.log(JSON.stringify(line));
if (lines.some(line => 'linkHost' in line && line.result === 'shared_domain_allowed')) {
  console.warn('LINK_HOST shares a registrable domain with the mail app or content origin (LINK_HOST_ALLOW_SHARED_DOMAIN=1): '
    + 'a Safe Browsing flag on one file link can block reading mail. Move links to a domain of their own.');
}
process.exitCode = ok ? 0 : 1;
