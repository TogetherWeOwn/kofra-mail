import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// A pull request preview is the web Worker alone, on its own *.workers.dev
// address: no route, custom domain, production binding or production data.
// Every resource is named ts-kofra-mail-pr<N>-web, the test-site namespace the
// hourly sweep owns (docs/operations/02_production_deploy.md).
const root = new URL('../../', import.meta.url);

export class PreviewError extends Error {}

/**
 * True when Wrangler's failed `delete` output says the Worker is absent. The
 * request path in parentheses carries the Worker name, so it is dropped first: a
 * name or pull request number that contains `10007` must not read as not found.
 */
export function workerAbsent(output) {
  const text = String(output).replace(/\(\/[^)\s]*\)/g, '');
  return /this worker does not exist on your account|\[code: 10007\]/i.test(text);
}

export function previewName(pr) {
  if (!/^[1-9][0-9]{0,8}$/.test(String(pr))) throw new PreviewError('Expected a pull request number');
  return `ts-kofra-mail-pr${pr}-web`;
}

/** The preview deploy config, built from the web template's entry point and assets only. */
export function previewConfig(pr, templateText) {
  const { config: template, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', templateText);
  if (error) throw new PreviewError('Web template is not readable');
  const { main, compatibility_date, compatibility_flags, assets } = template;
  return {
    name: previewName(pr),
    main,
    compatibility_date,
    compatibility_flags,
    workers_dev: true,
    preview_urls: false,
    assets,
    vars: { MAIL_ENVIRONMENT: 'preview', MAIL_LOCAL_API: 'off', MAIL_SEND_ENABLED: 'off',
      MAIL_DRAFT_UPLOADS_ENABLED: 'off', MAIL_CONTENT_ENABLED: 'off' },
    observability: { enabled: false, logs: { enabled: false }, traces: { enabled: false } },
  };
}

function wrangler(args, cwd) {
  const bin = fileURLToPath(new URL('node_modules/wrangler/bin/wrangler.js', root));
  const result = spawnSync(process.execPath, [bin, ...args], { cwd, stdio: 'inherit', encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' } });
  if (result.status !== 0) throw new PreviewError(`wrangler ${args[0]} failed`);
}

if (import.meta.main) {
  try {
    const [mode, pr] = process.argv.slice(2);
    const name = previewName(pr);
    const web = fileURLToPath(new URL('apps/web/', root));
    if (mode === 'deploy') {
      const config = join(web, 'wrangler.preview.generated.json');
      writeFileSync(config, `${JSON.stringify(previewConfig(pr, readFileSync(join(web, 'wrangler.jsonc'), 'utf8')), null, 2)}\n`,
        { mode: 0o600 });
      wrangler(['deploy', '--config', config], web);
    } else if (mode === 'destroy') {
      // Deleting an absent Worker must not fail a retry.
      const bin = fileURLToPath(new URL('node_modules/wrangler/bin/wrangler.js', root));
      const result = spawnSync(process.execPath, [bin, 'delete', '--name', name, '--force'], { cwd: web, encoding: 'utf8',
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' } });
      if (result.status !== 0 && !workerAbsent(`${result.stdout}${result.stderr}`)) {
        throw new PreviewError('wrangler delete failed');
      }
      console.log(`${name}: removed`);
    } else throw new PreviewError('Expected deploy or destroy');
  } catch (error) {
    console.error(error instanceof PreviewError ? error.message : 'Preview step failed');
    process.exitCode = 1;
  }
}
