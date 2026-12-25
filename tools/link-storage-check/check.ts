import {
  checkLinkLocation, credentialSecret, deploymentLocations, linkSecretViolations, refusedZones,
  type Fetcher, type LinkWorkerRole,
} from '../../packages/link-storage/src/index.ts';
import ts from 'typescript';
import { separateOrigins } from '../../workers/mail-content/src/origins.ts';

export type CheckLine =
  | { location: string; result: 'ok' | 'missing_credentials' | 'interrupted' | string }
  | { worker: string; result: 'ok' | 'forbidden_secrets' | 'unavailable'; names?: string[] }
  | { linkHost: string; result: 'ok' | 'invalid' | 'not_first' | 'mismatch' | 'shared_domain' | 'shared_domain_allowed' }
  | { config: 'invalid' };

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const dnsName = (value: string) => value.length <= 253 && value.split('.').length >= 2 && value.split('.').every(part => label.test(part));
const registrable = (host: string) => host.split('.').slice(-2).join('.');

export function linkHostCheck(env: Record<string, string | undefined>): CheckLine | undefined {
  const host = env.LINK_HOST;
  const listed = env.LINK_HOSTS;
  if (host === undefined && listed === undefined) return undefined;
  let hosts: string[] | undefined;
  if (listed !== undefined) {
    hosts = listed.toLowerCase().split(/[\s,]+/).filter(Boolean);
    if (!hosts.length || !hosts.every(entry => /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/.test(entry))) {
      return { linkHost: 'LINK_HOSTS', result: 'invalid' };
    }
  }
  if (host === undefined) return { linkHost: 'LINK_HOSTS', result: 'ok' };
  if (!dnsName(host)) return { linkHost: 'LINK_HOST', result: 'invalid' };
  if (!hosts) return { linkHost: 'LINK_HOSTS', result: 'invalid' };
  if (hosts[0] !== host) return { linkHost: host, result: 'not_first' };
  let origins: string[];
  try {
    const { content, app } = separateOrigins({ contentOrigin: env.CONTENT_ORIGIN ?? '', appOrigin: env.MAIL_APP_ORIGIN ?? '' });
    origins = [app.hostname, content.hostname];
  } catch {
    return { linkHost: 'origins', result: 'invalid' };
  }
  if (!origins.every(dnsName)) return { linkHost: 'origins', result: 'invalid' };
  if (!origins.some(other => registrable(other) === registrable(host))) return { linkHost: host, result: 'ok' };
  return { linkHost: host, result: env.LINK_HOST_ALLOW_SHARED_DOMAIN === '1' ? 'shared_domain_allowed' : 'shared_domain' };
}

const API = 'https://api.cloudflare.com/client/v4';
const ID = /^[a-z0-9_-]{1,64}$/i;
const DEFAULT_WORKERS: Record<LinkWorkerRole, string> = { content: 'mail-content', web: 'kofra-mail-web', backend: 'mail-backend' };

async function secretNames(env: Record<string, string | undefined>, script: string, request: Fetcher, signal?: AbortSignal): Promise<string[] | undefined> {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = env;
  if (!account || !ID.test(account) || !token?.trim() || !ID.test(script)) return undefined;
  try {
    const response = await request(new Request(`${API}/accounts/${account}/workers/scripts/${script}/secrets`, {
      headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(15_000), ...signal ? [signal] : []]),
    }));
    if (!response.ok) { await response.body?.cancel(); return undefined; }
    const body = await response.json() as { success?: unknown; result?: unknown };
    if (body.success !== true || !Array.isArray(body.result)) return undefined;
    return body.result.map(entry => (entry as { name?: unknown }).name).filter((name): name is string => typeof name === 'string');
  } catch {
    return undefined;
  }
}

export function configuredLinkHost(jsonc: string): string | undefined {
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', jsonc);
  if (error || !config || typeof config !== 'object') throw new Error('Invalid Wrangler config');
  const host = (config as { vars?: Record<string, unknown> }).vars?.LINK_HOST;
  if (host !== undefined && typeof host !== 'string') throw new Error('Invalid Wrangler config');
  return host;
}

/** Once `signal` is aborted, this removes the probe of the location it is checking and starts nothing else. */
export async function deployCheck(env: Record<string, string | undefined>, request: Fetcher = r => fetch(r), configHost?: string, signal?: AbortSignal):
  Promise<{ ok: boolean; lines: CheckLine[] }> {
  if (configHost !== undefined && env.LINK_HOST !== undefined && env.LINK_HOST !== configHost) {
    return { ok: false, lines: [{ linkHost: 'LINK_HOST', result: 'mismatch' }] };
  }
  if (configHost !== undefined && env.LINK_HOST === undefined) env = { ...env, LINK_HOST: configHost };
  const locations = deploymentLocations(env.LINK_LOCATIONS);
  const read = credentialSecret(env.LINK_READ_CREDENTIALS);
  const write = credentialSecret(env.LINK_WRITE_CREDENTIALS);
  const host = linkHostCheck(env);
  if (!locations || !read || !write) return { ok: false, lines: [{ config: 'invalid' }, ...host ? [host] : []] };
  const lines: CheckLine[] = [];
  const zones = refusedZones([]);
  for (const [id, fields] of locations.locations) {
    const readKey = read.get(id);
    const writeKey = write.get(id);
    if (!readKey || !writeKey) { lines.push({ location: id, result: 'missing_credentials' }); continue; }
    const verdict = await checkLinkLocation(fields, { read: readKey, write: writeKey }, zones, { fetch: request, fixedProbe: true, signal });
    // A stop ends the check as `network`. Any other reason is a finding, even if a signal arrived while it was cleaning up.
    const interrupted = !verdict.ok && verdict.reason === 'network' && signal?.aborted;
    lines.push({ location: id, result: verdict.ok ? 'ok' : interrupted ? 'interrupted' : verdict.reason });
    if (signal?.aborted) return { ok: false, lines };
  }
  if (env.CLOUDFLARE_API_TOKEN) {
    let workers = DEFAULT_WORKERS;
    try { if (env.LINK_WORKERS) workers = { ...DEFAULT_WORKERS, ...JSON.parse(env.LINK_WORKERS) }; } catch { return { ok: false, lines: [...lines, { config: 'invalid' }] }; }
    for (const role of Object.keys(DEFAULT_WORKERS) as LinkWorkerRole[]) {
      const names = await secretNames(env, workers[role], request, signal);
      if (signal?.aborted) return { ok: false, lines };
      if (!names) { lines.push({ worker: workers[role], result: 'unavailable' }); continue; }
      const extra = linkSecretViolations(role, names);
      lines.push(extra.length ? { worker: workers[role], result: 'forbidden_secrets', names: extra } : { worker: workers[role], result: 'ok' });
    }
  }
  if (host) lines.push(host);
  return { ok: lines.every(line => 'result' in line && (line.result === 'ok' || line.result === 'shared_domain_allowed')), lines };
}

