import { readFileSync } from 'node:fs';
import { configuredLinkHost, deployCheck } from './check.ts';

const backendConfig = process.env.LINK_BACKEND_CONFIG ?? new URL('../../workers/mail-backend/wrangler.jsonc', import.meta.url).pathname;
let configHost: string | undefined;
try { configHost = configuredLinkHost(readFileSync(backendConfig, 'utf8')); }
catch {
  console.log(JSON.stringify({ config: 'invalid' }));
  process.exit(1);
}
// `once`: a second signal of the same kind ends the process at once. The next run then removes the probe.
const stop = new AbortController();
for (const [signal, number] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]] as const) {
  process.once(signal, () => { process.exitCode ??= 128 + number; stop.abort(); });
}
const { ok, lines } = await deployCheck(process.env, undefined, configHost, stop.signal);
for (const line of lines) console.log(JSON.stringify(line));
if (lines.some(line => 'linkHost' in line && line.result === 'shared_domain_allowed')) {
  console.warn('LINK_HOST shares a registrable domain with the mail app or content origin (LINK_HOST_ALLOW_SHARED_DOMAIN=1): '
    + 'a Safe Browsing flag on one file link can block reading mail. Move links to a domain of their own.');
}
process.exitCode ??= ok ? 0 : 1;
