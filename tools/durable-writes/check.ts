import fs from 'node:fs';
import path from 'node:path';
import { analyzeDurableWrites } from './analyzer.ts';
import type { DurableWriteEntry } from './types.ts';

const SKIP_COLUMN_KEYWORDS = new Set([
  'primary',
  'foreign',
  'unique',
  'check',
  'constraint',
  'without',
]);

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingle = false;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'" && input[i - 1] !== '\\') {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function stripSqlLineComments(input: string): string {
  let out = '';
  let inSingle = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'" && input[i - 1] !== '\\') {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (!inSingle && ch === '-' && input[i + 1] === '-') {
      while (i < input.length && input[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    out += ch;
  }
  return out;
}

function parseSqlDdl(sqlText: string, tables: Map<string, Set<string>>): void {
  const cleaned = stripSqlLineComments(sqlText);
  const createRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = createRe.exec(cleaned)) !== null) {
    const tableName = match[1];
    const openIdx = match.index + match[0].length - 1;
    let depth = 0;
    let inSingle = false;
    let closeIdx = -1;
    for (let i = openIdx; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (ch === "'" && cleaned[i - 1] !== '\\') {
        inSingle = !inSingle;
        continue;
      }
      if (inSingle) continue;
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx < 0) continue;
    const body = cleaned.slice(openIdx + 1, closeIdx);
    let cols = tables.get(tableName);
    if (!cols) {
      cols = new Set<string>();
      tables.set(tableName, cols);
    }
    for (const part of splitTopLevelCommas(body)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const first = /^["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?\b/.exec(trimmed);
      if (!first) continue;
      if (SKIP_COLUMN_KEYWORDS.has(first[1].toLowerCase())) continue;
      cols.add(first[1]);
    }
  }

  const alterRe = /ALTER\s+TABLE\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+ADD\s+COLUMN\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/gi;
  while ((match = alterRe.exec(cleaned)) !== null) {
    const tableName = match[1];
    const colName = match[2];
    let cols = tables.get(tableName);
    if (!cols) {
      cols = new Set<string>();
      tables.set(tableName, cols);
    }
    cols.add(colName);
  }

  // Dynamic column upgrade tuples in mailbox-schema.ts & sweep-ledger.ts
  // Pattern 1: ['table', 'col', 'col TYPE ...']
  const threeTupleRe = /\[\s*'([a-zA-Z_][a-zA-Z0-9_]*)'\s*,\s*'([a-zA-Z_][a-zA-Z0-9_]*)'\s*,\s*'[^']+'\s*\]/g;
  while ((match = threeTupleRe.exec(sqlText)) !== null) {
    const [, tableName, colName] = match;
    let cols = tables.get(tableName);
    if (!cols) {
      cols = new Set<string>();
      tables.set(tableName, cols);
    }
    cols.add(colName);
  }

  // Pattern 2: sweep-ledger.ts const <VAR> = [['col', '...'], ...] + for (... of <VAR>) ALTER TABLE <table> ADD COLUMN
  const constArrays = new Map<string, string[]>();
  const constArrRe = /const\s+([A-Z0-9_]+)\s*=\s*\[([\s\S]*?)\]\s*as\s+const/g;
  while ((match = constArrRe.exec(sqlText)) !== null) {
    const [, varName, body] = match;
    const names: string[] = [];
    for (const pm of body.matchAll(/\[\s*'([a-zA-Z_][a-zA-Z0-9_]*)'\s*,/g)) {
      names.push(pm[1]);
    }
    if (names.length) constArrays.set(varName, names);
  }
  const sweepVarLoopRe = /for\s*\(\s*const\s*\[\s*name\s*,\s*definition\s*\]\s*of\s*([A-Z0-9_]+)\s*\)\s*\{[\s\S]*?ALTER TABLE\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+ADD COLUMN/g;
  while ((match = sweepVarLoopRe.exec(sqlText)) !== null) {
    const [, varName, tableName] = match;
    const names = constArrays.get(varName);
    if (!names) continue;
    let cols = tables.get(tableName);
    if (!cols) {
      cols = new Set<string>();
      tables.set(tableName, cols);
    }
    for (const name of names) cols.add(name);
  }
  const sweepUpgradeRe = /for\s*\(\s*const\s*\[\s*name\s*,\s*definition\s*\]\s*of\s*\[([\s\S]*?)\]\s*\)\s*\{[\s\S]*?ALTER TABLE\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+ADD COLUMN/g;
  while ((match = sweepUpgradeRe.exec(sqlText)) !== null) {
    const [, tupleList, tableName] = match;
    let cols = tables.get(tableName);
    if (!cols) {
      cols = new Set<string>();
      tables.set(tableName, cols);
    }
    const pairRe = /\[\s*'([a-zA-Z_][a-zA-Z0-9_]*)'\s*,/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(tupleList)) !== null) {
      cols.add(pm[1]);
    }
  }
}

export function loadSchemaTables(root: string, schemaFile: string, extraFiles: Record<string, string> = {}): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  const abs = path.resolve(root, schemaFile);
  if (schemaFile === 'workers/mail-backend/migrations') {
    if (fs.existsSync(abs)) {
      for (const name of fs.readdirSync(abs).sort()) {
        if (!name.endsWith('.sql')) continue;
        const rel = `workers/mail-backend/migrations/${name}`;
        const text = extraFiles[rel] ?? fs.readFileSync(path.join(abs, name), 'utf8');
        parseSqlDdl(text, tables);
      }
    }
    return tables;
  }
  const text = extraFiles[schemaFile] ?? (fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '');
  if (text) parseSqlDdl(text, tables);
  return tables;
}

export function extractCrashTestIds(root: string): { declared: Set<string>; implemented: Set<string> } {
  const helpersPath = path.join(root, 'workers/mail-backend/test/fixtures/crash-helpers.ts');
  const declared = new Set<string>();
  if (fs.existsSync(helpersPath)) {
    const text = fs.readFileSync(helpersPath, 'utf8');
    const block = /export const CRASH_TEST_IDS = \[([\s\S]*?)\] as const;/.exec(text);
    if (block) {
      for (const m of block[1].matchAll(/'([^']+)'/g)) declared.add(m[1]);
    }
  }
  const implemented = new Set<string>();
  const testDir = path.join(root, 'workers/mail-backend/test');
  if (fs.existsSync(testDir)) {
    for (const name of fs.readdirSync(testDir)) {
      if (!name.startsWith('crash-') || !name.endsWith('.test.ts')) continue;
      const text = fs.readFileSync(path.join(testDir, name), 'utf8');
      for (const m of text.matchAll(/\btest\(\s*'([a-z0-9-]+):/g)) {
        implemented.add(m[1]);
      }
    }
  }
  return { declared, implemented };
}

export type CheckResult = {
  ok: boolean;
  errors: string[];
  summary: {
    totalWrites: number;
    totalFunctions: number;
    multiStepFunctions: number;
    trackedGaps: number;
    crashTestCount: number;
  };
};

export function checkDurableWrites(
  root: string,
  inventory: Readonly<Record<string, DurableWriteEntry>>,
  allowlistedGapIds: ReadonlySet<string>,
  extraFiles: Record<string, string> = {},
): CheckResult {
  const errors: string[] = [];
  const analysis = analyzeDurableWrites(root, extraFiles);
  const { declared: declaredTests, implemented: implementedTests } = extractCrashTestIds(root);

  // 1. Structural #112 bans (post-commit Sweeper.release without durable recovery record)
  if (analysis.restorePortsHasRelease) {
    errors.push(
      'workers/mail-backend/src/mailbox-recovery.ts: RestorePorts must not expose `release`. Persist holder releases in `mailbox_pending_releases` inside the SQLite transaction instead.',
    );
  }
  for (const fn of analysis.functions) {
    if (fn.hasBannedPostCommitRelease) {
      errors.push(
        `${fn.file}:${fn.line} (${fn.symbol}): Direct post-commit \`objects.release(...)\` is banned (#112). Enqueue releases into \`mailbox_pending_releases\` inside the same SQLite transaction.`,
      );
    }
  }

  // 2. Crash test registry integrity
  for (const id of declaredTests) {
    if (!implementedTests.has(id)) {
      errors.push(`CRASH_TEST_IDS declares '${id}', but no test('${id}: ...') exists in workers/mail-backend/test/crash-*.test.ts.`);
    }
  }
  for (const id of implementedTests) {
    if (!declaredTests.has(id)) {
      errors.push(`Crash test '${id}' exists in workers/mail-backend/test/crash-*.test.ts, but is missing from CRASH_TEST_IDS.`);
    }
  }

  const schemaCache = new Map<string, Map<string, Set<string>>>();
  const getSchema = (schemaFile: string) => {
    let cached = schemaCache.get(schemaFile);
    if (!cached) {
      cached = loadSchemaTables(root, schemaFile, extraFiles);
      schemaCache.set(schemaFile, cached);
    }
    return cached;
  };

  // 3. 100% inventory completeness & multi-step recovery-record verification
  const foundIds = new Set<string>();
  let trackedGaps = 0;

  for (const fn of analysis.functions) {
    foundIds.add(fn.id);
    const entry = inventory[fn.id];
    if (!entry) {
      errors.push(
        `${fn.file}:${fn.line} (${fn.symbol}): Unregistered ${fn.multiStep ? 'MULTI-STEP' : 'single-step'} durable write [${fn.stores.join(', ')}]. ` +
          `Add an entry to tools/durable-writes/inventory.ts with a schema-verified durable recovery record and a crash-consistency test.`,
      );
      continue;
    }

    if (fn.multiStep && !entry.multiStep) {
      errors.push(
        `${fn.file}:${fn.line} (${fn.symbol}): Function performs multi-step durable writes (${fn.reasons.join('; ')}) across [${fn.stores.join(', ')}], ` +
          `but inventory marks multiStep=false. Persist a durable recovery record before external I/O and update tools/durable-writes/inventory.ts with recovery.kind='durable_record'.`,
      );
    }

    for (const store of fn.stores) {
      if (!entry.stores.includes(store)) {
        errors.push(
          `${fn.file}:${fn.line} (${fn.symbol}): Undeclared durable store '${store}' added. Update tools/durable-writes/inventory.ts and verify crash recovery for the new write.`,
        );
      }
    }

    if (entry.recovery.kind === 'tracked_gap') {
      trackedGaps++;
      if (!allowlistedGapIds.has(fn.id)) {
        errors.push(
          `${fn.file}:${fn.line} (${fn.symbol}): New multi-step durable write cannot be allowlisted as 'tracked_gap' (${entry.recovery.issue}). ` +
            `Persist a durable recovery record in SQLite/D1 before external I/O and declare recovery.kind='durable_record'.`,
        );
      }
    } else if (entry.recovery.kind === 'durable_record') {
      const { table, column, schemaFile } = entry.recovery;
      const tables = getSchema(schemaFile);
      const cols = tables.get(table);
      if (!cols) {
        errors.push(
          `${fn.file}:${fn.line} (${fn.symbol}): Declared recovery table '${table}' not found in ${schemaFile}.`,
        );
      } else if (!cols.has(column)) {
        errors.push(
          `${fn.file}:${fn.line} (${fn.symbol}): Declared recovery column '${table}.${column}' not found in ${schemaFile}.`,
        );
      }
    } else if (fn.multiStep) {
      errors.push(
        `${fn.file}:${fn.line} (${fn.symbol}): Multi-step durable write requires recovery.kind='durable_record', not 'single_atomic'.`,
      );
    }

    for (const testId of entry.crashTests) {
      if (!declaredTests.has(testId)) {
        errors.push(
          `${fn.file}:${fn.line} (${fn.symbol}): Listed crashTest '${testId}' is not in CRASH_TEST_IDS.`,
        );
      }
    }
  }

  for (const id of Object.keys(inventory)) {
    if (!foundIds.has(id)) {
      errors.push(`Stale inventory entry '${id}' in tools/durable-writes/inventory.ts: function no longer performs durable writes. Remove it.`);
    }
  }

  for (const id of allowlistedGapIds) {
    if (!foundIds.has(id)) {
      errors.push(`Stale allowlisted gap '${id}' in ALLOWLISTED_GAP_IDS: remove it once fixed.`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      totalWrites: analysis.allWrites.length,
      totalFunctions: analysis.functions.length,
      multiStepFunctions: analysis.functions.filter((f) => f.multiStep).length,
      trackedGaps,
      crashTestCount: implementedTests.size,
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  const { DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS } = await import('./inventory.ts');
  const result = checkDurableWrites(root, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS);
  const s = result.summary;
  if (!result.ok) {
    console.error(
      `[durable-writes] FAILED (${result.errors.length} violation(s); writes=${s.totalWrites} functions=${s.totalFunctions} multiStep=${s.multiStepFunctions} trackedGaps=${s.trackedGaps}):`,
    );
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(
    `[durable-writes] OK: writes=${s.totalWrites} functions=${s.totalFunctions} multiStep=${s.multiStepFunctions} trackedGaps=${s.trackedGaps} crashTests=${s.crashTestCount}`,
  );
}
