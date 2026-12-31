import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liveRelease } from '../production-config/live-commit.ts';
import { DeployError } from './deploy.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const config = join(root, 'workers/mail-send/wrangler.jsonc');

// Every file that Wrangler puts into mail-send, and its config.
export function senderFiles(work, wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js')) {
  const metafile = join(work, 'sender-files.json');
  const bundle = spawnSync(process.execPath, [wrangler, 'deploy', '--dry-run', '--outdir', join(work, 'sender'), '--metafile', metafile, '--config', config], {
    cwd: root, stdio: 'ignore', timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: work, TMPDIR: work, CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(work, 'sender.log') },
  });
  if (bundle.status !== 0) throw new DeployError('mail-send: its files could not be listed');
  const files = Object.keys(JSON.parse(readFileSync(metafile, 'utf8')).inputs).map(file => relative(root, resolve(dirname(config), file)));
  return [relative(root, config), ...files.map(file => file.startsWith('node_modules/') ? 'package-lock.json' : file)];
}

export async function verifySender(read, files, configHash, cwd = root) {
  const release = await liveRelease('mail-send', read);
  if (!release) throw new DeployError('mail-send: the live version does not name its commit');
  const { status } = spawnSync('git', ['diff', '--quiet', release.commit, 'HEAD', '--', ...files], { cwd, stdio: 'ignore', timeout: 20_000 });
  if (status === 1) throw new DeployError('mail-send: the live version is older than its code. Release the sender first, see docs/operations/02_production_deploy.md');
  if (status !== 0) throw new DeployError('mail-send: the live commit could not be compared');
  if (typeof configHash !== 'string' || !/^[a-f0-9]{64}$/.test(configHash)) throw new DeployError('mail-send: generated config mark is missing or invalid');
  if (release.text('MAIL_SEND_CONFIG_SHA256') !== configHash) {
    throw new DeployError('mail-send: the live version does not match the generated config. Release the sender first, see docs/operations/02_production_deploy.md');
  }
}
