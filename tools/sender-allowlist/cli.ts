import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CloudflareMail } from './cloudflare.ts';
import { CONFIG_PATH, prepareDeploy } from './deploy.ts';
import { DeploymentError, runSenderAllowlist, type Deploy } from './job.ts';

type Dependencies = { configPath?: string; request?: typeof fetch; wrangler?: readonly string[]; checkMain?: () => void };

export async function runCli(mode: string, env: NodeJS.ProcessEnv, deps: Dependencies = {}): Promise<number> {
  if (mode !== 'dry-run' && mode !== 'deploy') return 2;
  let deploy: Deploy | undefined;
  try {
    const cloudflare = new CloudflareMail(env, deps.request, deps.checkMain);
    if (mode === 'deploy') {
      try {
        const prepared = await prepareDeploy(deps.configPath ?? env.MAIL_SEND_CONFIG ?? CONFIG_PATH, env, deps.wrangler);
        deps.checkMain?.();
        await cloudflare.requireBackendClasses();
        deploy = async senders => {
          deps.checkMain?.();
          return prepared(senders);
        };
      } catch {
        return 2;
      }
    }
    const counts = await runSenderAllowlist(cloudflare, deploy);
    process.stdout.write(`${JSON.stringify(counts)}\n`);
    return 0;
  } catch (error) {
    // Do not emit upstream errors, URLs, query data or Wrangler output. Exit codes identify the failing phase.
    return error instanceof DeploymentError ? error.exitCode : 3;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const checkMain = () => {
    const script = fileURLToPath(new URL('./check-main.sh', import.meta.url));
    const result = spawnSync('bash', [script, '--classify'], { env: { PATH: process.env.PATH, GITHUB_SHA: process.env.GITHUB_SHA },
      stdio: 'ignore', timeout: 20_000 });
    if (result.status === 1 && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'handoff=true\n');
    if (result.status !== 0) throw new Error('Checkout is not current main');
  };
  process.exitCode = process.argv.length > 3 || process.env.MAIL_DEPLOY !== 'on' || process.env.GITHUB_REF !== 'refs/heads/main'
    ? 2 : await runCli(process.argv[2] ?? 'dry-run', process.env, { checkMain });
}
