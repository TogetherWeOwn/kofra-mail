import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ConfigError, generateProductionConfigs, inputsFromEnvironment, TEMPLATE_PATHS } from './generate.mjs';

const roles = process.argv.slice(2);
try {
  if (!roles.length || new Set(roles).size !== roles.length || roles.some(role => !Object.hasOwn(TEMPLATE_PATHS, role))) {
    throw new ConfigError('Expected one or more distinct roles: backend send web content observability');
  }
  const paths = roles.map(role => new URL(`../../${TEMPLATE_PATHS[role]}`, import.meta.url));
  const templates = Object.fromEntries(roles.map((role, i) => [role, readFileSync(paths[i], 'utf8')]));
  const { configs, warnings } = generateProductionConfigs(templates, inputsFromEnvironment(process.env));
  // Co-locate outputs with their templates so Wrangler resolves all relative
  // entry point, assets and migration paths against the original directory.
  const outputs = paths.map(path => new URL('wrangler.production.generated.json', path));
  if (outputs.some(path => existsSync(path))) throw new ConfigError('Production config output already exists');
  for (const [i, role] of roles.entries()) {
    writeFileSync(outputs[i], `${JSON.stringify(configs[role], null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  }
  for (const warning of warnings) console.error(warning);
  for (const role of roles) console.log(`${role}: production config PASS`);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : 'Production config generation failed');
  process.exitCode = 1;
}
