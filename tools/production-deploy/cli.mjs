import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import baseline from '../../workers/mail-backend/wrangler.do-migrations.json' with { type: 'json' };
import { verifyProductionNamespaces } from '../production-config/production-namespaces.ts';
import { reconcileTriggers } from './triggers.mjs';
import { verifyMailWebDns } from './web-dns.mjs';
import { staffDirectoryBatch } from './staff-inbox.mjs';
import { senderFiles, verifySender } from './sender.mjs';
import { deployProduction, rollbackProduction, prepareMigrations, rollbackWithWrangler, checkUploadResult, uploadArgs,
  verifyDomainMappings, productionTarget, DeployError, TemporaryReadError, readAfterWrite, versionId, WORKERS } from './deploy.mjs';

const root = new URL('../../', import.meta.url);
const configDirs = { observability: 'workers/mail-observability', backend: 'workers/mail-backend',
  content: 'workers/mail-content', web: 'apps/web', send: 'workers/mail-send' };
const configPath = role => fileURLToPath(new URL(`${configDirs[role]}/wrangler.production.generated.json`, root));
const readConfig = role => JSON.parse(readFileSync(configPath(role), 'utf8'));
const staffScopeKeys = ['MAIL_STAFF_WORKSPACE_ID', 'MAIL_STAFF_MAILBOX_ID'];
const appHost = 'mail.riaklo.com';
const contentHost = 'content.watchmy.movie';
const migrationsDir = new URL('workers/mail-backend/migrations/', root);

export function deploymentInputs(phase = process.env.DEPLOY_PHASE, read = readConfig) {
  if (!['s2', 'bootstrap', 'verified'].includes(phase)) throw new DeployError('Invalid deployment phase');
  const roles = phase === 's2' ? ['observability', 'backend', 'web'] : ['observability', 'backend', 'content', 'web'];
  const configs = Object.fromEntries(roles.map(role => [role, read(role)]));
  for (const [role, config] of Object.entries(configs)) {
    if (config.name !== WORKERS[role] || config.workers_dev !== false || config.preview_urls !== false ||
        ['route', 'routes', 'env', 'unsafe', 'build'].some(key => Object.hasOwn(config, key))) {
      throw new DeployError(`${role}: deploy config must not manage routes or override bindings`);
    }
  }
  const matches = configs.backend.d1_databases?.filter(entry => entry?.binding === 'DIRECTORY' || entry?.database_name === 'DIRECTORY') ?? [];
  if (matches.length !== 1) throw new DeployError('Missing or ambiguous DIRECTORY database binding');
  const [directory] = matches;
  if (directory.binding !== 'DIRECTORY' || !versionId.test(directory.database_id) ||
      ['migrations_dir', 'migrations_pattern', 'migrations_table'].some(key => Object.hasOwn(directory, key))) {
    throw new DeployError('Unexpected deployment migration settings');
  }
  const domains = {};
  const staff = configs.web.vars.MAIL_STAFF_INBOX_ENABLED === 'on';
  if (staff !== (configs.backend.vars?.MAIL_STAFF_INBOX_ENABLED === 'on') || (staff && phase !== 's2') ||
      staffScopeKeys.some(name => configs.backend.vars?.[name] !== configs.web.vars[name])) {
    throw new DeployError('Staff inbox requires matching inbound-only deployment configs');
  }
  if (phase === 's2') {
    if (configs.web.vars.MAIL_CONTENT_ORIGIN !== undefined || configs.web.vars.MAIL_CONTENT_ENABLED !== 'off') {
      throw new DeployError('Content must stay off before an S3 phase');
    }
    if (staff) domains[appHost] = WORKERS.web;
  } else {
    const { web, content } = configs;
    if (web.vars.MAIL_CONTENT_ORIGIN !== `https://${contentHost}` || content.vars.CONTENT_ORIGIN !== `https://${contentHost}` ||
        content.vars.CONTENT_ZONE !== 'watchmy.movie') throw new DeployError('Unexpected content origin');
    domains[appHost] = WORKERS.web;
    domains[contentHost] = WORKERS.content;
    const links = configs.backend.vars.LINK_HOST;
    if (links !== undefined && links !== 'files.riaklo.com') throw new DeployError('Unexpected link host');
    domains['files.riaklo.com'] = WORKERS.content;
  }
  return { phase, roles, domains, configs, directoryId: directory.database_id, tags: configs.backend.migrations.map(entry => entry.tag) };
}

export function runtime(work, domains = {}, directoryId, {
  environment = process.env, wrangler = fileURLToPath(new URL('node_modules/wrangler/bin/wrangler.js', root)),
  accessIssuer, staffBatch, staffScope,
} = {}) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = environment;
  if (!/^[a-f0-9]{32}$/i.test(account ?? '') || !token || !/^[\w-]{20,256}$/.test(token)) throw new DeployError('Cloudflare credentials unavailable');
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;
  const env = { PATH: environment.PATH, HOME: work, XDG_CONFIG_HOME: work, TMPDIR: work, CI: 'true',
    CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(work, 'wrangler.log') };

  function run(role, args, extra = {}, config = configPath(role), cwd = fileURLToPath(root)) {
    return spawnSync(process.execPath, [wrangler, ...args, '--config', config], {
      cwd, env: { ...env, ...extra }, encoding: 'utf8', input: '', timeout: 240_000, maxBuffer: 2 * 1024 * 1024,
    });
  }
  async function get(path, mayNotExist = false, envelope = false) {
    const endpoint = path.split('?')[0].replaceAll(account, '[account]').replaceAll(token, '[token]');
    const failure = `Cloudflare GET ${endpoint} failed`;
    let response;
    try {
      response = await fetch(base + path, {
        headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new TemporaryReadError(`${failure} (no HTTP response)`);
    }
    const body = await response.json().catch(() => null);
    if (mayNotExist && response.status === 404 && body?.success === false && Array.isArray(body.errors) &&
        body.errors.length === 1 && [10007, 10090, 10092].includes(body.errors[0]?.code)) return null;
    if (!response.ok || body?.success !== true || body.result == null) {
      const { status } = response;
      const ErrorType = [404, 408, 429].includes(status) || status >= 500 ? TemporaryReadError : DeployError;
      throw new ErrorType(`${failure} (HTTP ${status})`);
    }
    return envelope ? body : body.result;
  }
  async function write(method, path, payload) {
    const response = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    const reply = await response.json();
    if (!response.ok || reply?.success !== true) throw new DeployError('Cloudflare trigger update failed');
  }
  const script = role => `/workers/scripts/${WORKERS[role]}`;
  const statePath = join(work, 'state.json');
  const mainCheck = fileURLToPath(new URL('tools/sender-allowlist/check-main.sh', root));
  const verifyMappings = () => verifyDomainMappings(domains, hostname =>
    get(`/workers/domains?${new URLSearchParams({ hostname })}`));
  async function verifyStaffAccess() {
    const response = await fetch(`https://${appHost}/api/v1/session`, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const redirect = URL.parse(response.headers.get('location') ?? '');
    await response.body?.cancel();
    if (response.status !== 302 || redirect?.origin !== accessIssuer || !redirect.pathname.startsWith('/cdn-cgi/access/login/')) {
      throw new DeployError('Mail-web Access sign-in redirect not verified');
    }
    console.log('Mail-web Access sign-in redirect: PASS');
  }
  const ports = {
    statePath,
    assertCurrent() {
      const check = spawnSync('bash', [mainCheck], { cwd: fileURLToPath(root), stdio: 'ignore', timeout: 20_000,
        env: { PATH: environment.PATH, GITHUB_SHA: environment.GITHUB_SHA } });
      if (check.status === 1) throw new DeployError('Current main advanced; this run will not deploy another commit');
      if (check.status !== 0) throw new DeployError('Checkout could not be verified as current main');
    },
    verifySender: () => verifySender(get, senderFiles(work, wrangler), readConfig('send').vars?.MAIL_SEND_CONFIG_SHA256),
    async verifyRoutePreflight() {
      await verifyMappings();
      const webHost = Object.keys(domains).find(host => domains[host] === WORKERS.web);
      if (!webHost) throw new DeployError('Mail-web custom-domain mapping is missing from the release');
      await verifyMailWebDns(webHost);
      console.log('Mail-web public DNS: PASS');
      if (accessIssuer) await verifyStaffAccess();
    },
    directory: args => run('backend', args),
    async provisionStaffDirectory() {
      const response = await fetch(`${base}/d1/database/${directoryId}/query`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ batch: staffBatch }), redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      const reply = await response.json();
      if (!response.ok || reply?.success !== true || !Array.isArray(reply.result) || reply.result.length !== staffBatch.length ||
          reply.result.some(entry => entry.success !== true)) throw new DeployError('Staff directory provisioning failed');
      console.log('Staff directory placement: PASS');
    },
    async snapshot(role) {
      // This is the same service metadata Wrangler consults before applying DO migrations.
      const service = await get(`/workers/services/${WORKERS[role]}`, true);
      if (service === null) return { version: null, ...(role === 'backend' ? { tag: null } : {}) };
      const metadata = service.default_environment?.script;
      if (!metadata || (role === 'backend' && typeof metadata.migration_tag !== 'string')) throw new DeployError(`${role}: service metadata verification failed`);
      const { deployments } = await get(`${script(role)}/deployments`);
      const versions = deployments?.[0]?.versions;
      if (!Array.isArray(versions) || versions.length !== 1 || versions[0]?.percentage !== 100 ||
          !versionId.test(versions[0]?.version_id)) throw new DeployError(`${role}: expected one active version at 100%`);
      const version = versions[0].version_id;
      const detail = await get(`${script(role)}/versions/${version}`);
      const bindings = detail.resources?.bindings;
      if (directoryId && (role === 'backend' || role === 'web')) {
        const directories = Array.isArray(bindings) ? bindings.filter(binding => binding?.name === 'DIRECTORY') : [];
        if (directories.length !== 1 || directories[0].type !== 'd1' || directories[0].id !== directoryId) {
          throw new DeployError(`${role}: existing directory binding does not match the release`);
        }
      }
      const staffPlacement = role === 'backend' && staffScope && Array.isArray(bindings) && staffScopeKeys.every(name => {
        const [binding, duplicate] = bindings.filter(entry => entry?.name === name);
        return staffScope[name] && !duplicate && binding?.type === 'plain_text' && binding.text === staffScope[name];
      });
      return { version, annotation: detail.annotations?.['workers/message'],
        ...(role === 'backend' ? { tag: metadata.migration_tag, staffPlacement: staffPlacement === true } : {}) };
    },
    save(state) {
      const temporary = `${statePath}.next`;
      writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, statePath);
    },
    async upload(role, message) {
      const output = join(work, `${role}-output.jsonl`);
      const result = run(role, uploadArgs(message, environment.GITHUB_SHA), { WRANGLER_OUTPUT_FILE_PATH: output });
      checkUploadResult(role, result);
      const reports = readFileSync(output, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
      const deployments = reports.filter(line => line?.type === 'deploy');
      const [entry] = deployments;
      if (deployments.length !== 1 || entry.worker_name !== WORKERS[role] || entry.version !== 1 || !versionId.test(entry.version_id)) {
        throw new DeployError(`${role}: Wrangler upload report invalid`);
      }
      return entry.version_id;
    },
    async ensureTriggers(role, version) {
      await reconcileTriggers(WORKERS[role], readConfig(role), { get: path => readAfterWrite(() => get(path)), write, async assertCurrent() {
        if ((await ports.snapshot(role)).version !== version) throw new DeployError(`${role}: active version changed during trigger verification`);
        ports.assertCurrent();
      } });
    },
    ownsVersion: async (role, version, message) =>
      (await get(`${script(role)}/versions/${version}`)).annotations?.['workers/message'] === message,
    async verifyClasses() {
      try {
        await verifyProductionNamespaces(query => get(`/workers/durable_objects/namespaces?${query}`, false, true),
          ['Mailbox', 'Sweeper', 'SendQuota']);
      } catch { throw new DeployError('Backend Durable Object verification failed'); }
      console.log('Backend Durable Objects: PASS');
    },
    async verifyRoutes() {
      await verifyMappings();
      if (accessIssuer) return verifyStaffAccess();
      const probe = path => fetch(path, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
      const web = await probe(`https://${appHost}/api/v1/session`);
      if (web.status !== 401 || !web.headers.get('content-type')?.startsWith('application/problem+json') ||
          (await web.json())?.code !== 'unauthenticated') throw new DeployError('Web session verification failed');
      for (const host of [contentHost, 'files.riaklo.com']) {
        const content = await probe(`https://${host}/`);
        if (content.status !== 404 || !/;\s*includeSubDomains(?:\s*;|\s*$)/i.test(content.headers.get('strict-transport-security') ?? '')) {
          throw new DeployError('Content route verification failed');
        }
        await content.body?.cancel();
      }
      console.log('Web and content routes: PASS');
    },
    rollback(role, version, message) {
      if (!Object.hasOwn(WORKERS, role)) throw new DeployError('Invalid rollback Worker');
      const config = join(work, `${role}-rollback.json`);
      // Do not pass the failed release's configuration or project directory:
      // versions deploy can patch non-versioned settings from its config.
      writeFileSync(config, JSON.stringify({ name: WORKERS[role] }), { mode: 0o600, flag: 'wx' });
      rollbackWithWrangler(args => run(role, args, {}, config, work), version, message);
    },
    log: console.log,
  };
  return ports;
}

export async function applyProduction(work, message, { environment = process.env, read = readConfig, makePorts = runtime } = {}) {
  const { phase, roles, domains, tags, configs, directoryId } = deploymentInputs(environment.DEPLOY_PHASE, read);
  const staff = configs.web.vars.MAIL_STAFF_INBOX_ENABLED === 'on';
  const sending = configs.backend.vars?.MAIL_SEND_ENABLED === 'on';
  const staffBatch = staffDirectoryBatch(configs.backend.vars ?? {}, environment.MAIL_STAFF_DIRECTORY);
  const files = Object.fromEntries(readdirSync(migrationsDir).map(name => [name, readFileSync(new URL(name, migrationsDir), 'utf8')]));
  const target = productionTarget(environment.GITHUB_SHA, phase, configs);
  await deployProduction({ phase, roles, migrations: prepareMigrations(files), baseline, tags, message, target, staff, sending },
    makePorts(work, domains, directoryId, { environment, staffBatch, staffScope: staff ? configs.backend.vars : undefined,
      accessIssuer: staff ? configs.web.vars.MAIL_ACCESS_ISSUER : undefined }));
}

if (import.meta.main) {
  try {
    const mode = process.argv[2];
    if (mode === 'validate') deploymentInputs();
    else {
      if (!['apply', 'rollback'].includes(mode) || process.argv.length !== 3 || !process.env.GITHUB_REF?.startsWith('refs/tags/production-') ||
          !process.env.RUNNER_TEMP) throw new DeployError('Deployment is only allowed from a production- tag');
      const work = join(process.env.RUNNER_TEMP, 'mail-production-deploy');
      if (mode === 'rollback' && !existsSync(join(work, 'state.json'))) console.log('No Worker changes recorded');
      else {
        if (mode === 'apply') mkdirSync(work, { mode: 0o700 });
        const message = `mail-ci-${process.env.GITHUB_RUN_ID}.${process.env.GITHUB_RUN_ATTEMPT}`;
        if (mode === 'apply') await applyProduction(work, message);
        else {
          const ports = runtime(work);
          const state = JSON.parse(readFileSync(ports.statePath, 'utf8'));
          if (state.message !== message) throw new DeployError('Rollback state belongs to another run');
          if (!await rollbackProduction(state, ports)) process.exitCode = 1;
        }
      }
    }
  } catch (error) {
    console.error(error instanceof DeployError ? error.message : 'Production deployment step failed');
    process.exitCode = 1;
  }
}
