#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const VALUE_OPTIONS = new Set(['run-id', 'evidence-dir', 'flags', 'feature']);

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq !== -1) {
      opts[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (VALUE_OPTIONS.has(key)) {
      if (next === undefined) throw new Error(`Option --${key} requires a value`);
      opts[key] = next;
      i++;
    } else if (!next || next.startsWith('--')) {
      opts[key] = true;
    } else {
      opts[key] = next;
      i++;
    }
  }
  return { command, opts };
}

function requireRunId(opts) {
  const runId = String(opts['run-id'] ?? '');
  if (!/^[a-zA-Z0-9._-]+$/.test(runId)) {
    throw new Error('Pass --run-id <alphanumeric-id>');
  }
  return runId;
}

function scratchDirFor(runId) {
  return `/tmp/riaklo-verify-${runId}`;
}

function stateFileFor(runId) {
  return path.join(scratchDirFor(runId), 'state.json');
}

function defaultEvidenceDir(runId) {
  return `/tmp/riaklo-evidence-${runId}`;
}

function gitSha() {
  return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForReady(url, logPath, pid, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) {
      const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
      throw new Error(`Mail demo exited before becoming ready.\n${log}`);
    }
    try {
      const [page, session] = await Promise.all([
        fetch(`${url}/`),
        fetch(`${url}/api/v1/session`),
      ]);
      const html = await page.text();
      if (page.ok && session.ok && html.includes('Inbox')) {
        return await session.json();
      }
    } catch {
      // retry until deadline
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url} to become usable`);
}

async function cmdLaunch(opts) {
  const runId = requireRunId(opts);
  const scratch = scratchDirFor(runId);
  const statePath = stateFileFor(runId);
  if (fs.existsSync(statePath)) {
    const existing = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (pidAlive(existing.pid)) {
      throw new Error(`Run ${runId} is already active (pid ${existing.pid} at ${existing.url}). Use a new --run-id or run cleanup first.`);
    }
  }
  fs.mkdirSync(scratch, { recursive: true });
  const evidenceDir = path.resolve(String(opts['evidence-dir'] ?? defaultEvidenceDir(runId)));
  fs.mkdirSync(evidenceDir, { recursive: true });

  const svelteKitConfig = path.join(ROOT, 'apps/web/.svelte-kit/tsconfig.json');
  if (!fs.existsSync(svelteKitConfig)) {
    execFileSync('npm', ['exec', '-w', '@riaklo/mail-web', '--', 'svelte-kit', 'sync'], {
      cwd: ROOT,
      stdio: 'pipe',
    });
  }

  const extraFlags = typeof opts.flags === 'string' && opts.flags.trim()
    ? opts.flags.trim().split(/\s+/)
    : [];
  const logPath = path.join(scratch, 'mail-app.log');
  const outFd = fs.openSync(logPath, 'w');
  const child = spawn(process.execPath, ['tests/fixtures/mail-app.mjs', ...extraFlags], {
    cwd: path.join(ROOT, 'apps/web'),
    detached: true,
    stdio: ['ignore', outFd, outFd],
  });
  child.unref();
  fs.closeSync(outFd);

  const deadline = Date.now() + 45_000;
  let url = null;
  while (Date.now() < deadline) {
    if (!pidAlive(child.pid)) {
      const log = fs.readFileSync(logPath, 'utf8');
      throw new Error(`mail-app.mjs exited before printing URL.\n${log}`);
    }
    const text = fs.readFileSync(logPath, 'utf8');
    const match = /http:\/\/127\.0\.0\.1:\d+/.exec(text);
    if (match) {
      url = match[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!url) {
    try { process.kill(child.pid, 'SIGTERM'); } catch {}
    throw new Error(`Timed out waiting for mail-app.mjs URL. Log:\n${fs.readFileSync(logPath, 'utf8')}`);
  }

  const session = await waitForReady(url, logPath, child.pid);
  const state = {
    runId,
    pid: child.pid,
    url,
    gitSha: gitSha(),
    startedAt: new Date().toISOString(),
    scratchDir: scratch,
    evidenceDir,
    logPath,
    mailboxAddress: session?.mailbox?.primaryAddress ?? null,
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  console.log(JSON.stringify(state, null, 2));
}

async function cmdDoctor(opts) {
  const runId = requireRunId(opts);
  const statePath = stateFileFor(runId);
  const major = Number(process.versions.node.split('.')[0]);
  if (!fs.existsSync(statePath)) {
    const report = { ok: false, reason: 'not_launched', runId, nodeVersion: process.versions.node, gitSha: gitSha() };
    console.log(JSON.stringify(report, null, 2));
    process.exit(1);
  }
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const alive = pidAlive(state.pid);
  const currentSha = gitSha();
  let pageOk = false;
  let sessionOk = false;
  let mailbox = null;
  if (alive) {
    try {
      const [page, session] = await Promise.all([
        fetch(`${state.url}/`),
        fetch(`${state.url}/api/v1/session`),
      ]);
      const html = await page.text();
      pageOk = page.ok && html.includes('Inbox');
      sessionOk = session.ok;
      if (session.ok) {
        const parsed = await session.json();
        mailbox = parsed?.mailbox?.primaryAddress ?? null;
      }
    } catch {
      pageOk = false;
      sessionOk = false;
    }
  }
  const ok = major >= 24 && alive && pageOk && sessionOk && currentSha === state.gitSha;
  const report = {
    ok,
    runId,
    pid: state.pid,
    pidAlive: alive,
    url: state.url,
    pageOk,
    sessionOk,
    mailbox,
    launchedSha: state.gitSha,
    currentSha,
    nodeVersion: process.versions.node,
    evidenceDir: state.evidenceDir,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!ok) process.exit(1);
}

function recordCommandProof(dir, name, cmd, args, cwd) {
  fs.mkdirSync(dir, { recursive: true });
  const started = Date.now();
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  const durationMs = Date.now() - started;
  const stdoutPath = path.join(dir, `${name}.stdout.txt`);
  const stderrPath = path.join(dir, `${name}.stderr.txt`);
  const metaPath = path.join(dir, `${name}.result.json`);
  fs.writeFileSync(stdoutPath, res.stdout ?? '');
  fs.writeFileSync(stderrPath, res.stderr ?? '');
  const meta = {
    feature: name,
    command: [cmd, ...args].join(' '),
    cwd: path.relative(ROOT, cwd) || '.',
    exitCode: res.status ?? 1,
    durationMs,
    recordedAt: new Date().toISOString(),
    gitSha: gitSha(),
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  console.log(JSON.stringify(meta, null, 2));
  if (meta.exitCode !== 0) {
    process.stderr.write((res.stdout ?? '').slice(-2000));
    process.stderr.write((res.stderr ?? '').slice(-2000));
    process.exit(meta.exitCode);
  }
}

async function driveWebmailInbox(state, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const sessionRes = await fetch(`${state.url}/api/v1/session`);
  if (!sessionRes.ok) throw new Error(`GET /api/v1/session failed (${sessionRes.status})`);
  const session = await sessionRes.json();

  const inboxRes = await fetch(`${state.url}/api/v1/threads?view=inbox`);
  if (!inboxRes.ok) throw new Error(`GET /api/v1/threads?view=inbox failed (${inboxRes.status})`);
  const inbox = await inboxRes.json();
  if (!Array.isArray(inbox.items) || inbox.items.length === 0) {
    throw new Error('Expected seeded inbox threads, got 0');
  }
  const target = inbox.items[0];
  const wasStarred = Boolean(target.starred);

  // Star (or toggle star) through the real HTTP API with CSRF protection and verify via a second read-only view.
  const csrf = session.csrfToken;
  const cookie = sessionRes.headers.get('set-cookie') ?? '';
  const updateRes = await fetch(`${state.url}/api/v1/threads/update`, {
    method: 'POST',
    headers: {
      origin: state.url,
      'content-type': 'application/json',
      'x-csrf-token': csrf,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ ids: [target.id], set: { starred: !wasStarred } }),
  });
  if (!updateRes.ok) throw new Error(`POST /api/v1/threads/update failed (${updateRes.status}): ${await updateRes.text()}`);

  const starredRes = await fetch(`${state.url}/api/v1/threads?view=starred`);
  if (!starredRes.ok) throw new Error(`GET /api/v1/threads?view=starred failed (${starredRes.status})`);
  const starred = await starredRes.json();
  const seenInStarred = starred.items.some((t) => t.id === target.id);
  if (seenInStarred !== !wasStarred) {
    throw new Error(`Starred view mismatch for ${target.id}: expected ${!wasStarred}, got ${seenInStarred}`);
  }

  // Restore original state cleanly.
  const restoreRes = await fetch(`${state.url}/api/v1/threads/update`, {
    method: 'POST',
    headers: {
      origin: state.url,
      'content-type': 'application/json',
      'x-csrf-token': csrf,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ ids: [target.id], set: { starred: wasStarred } }),
  });
  if (!restoreRes.ok) throw new Error(`Restore star state failed (${restoreRes.status})`);

  const pageHtml = await (await fetch(`${state.url}/`)).text();
  const proof = {
    feature: 'webmail-inbox',
    entryPoint: `${state.url}/ + /api/v1/threads`,
    gitSha: gitSha(),
    recordedAt: new Date().toISOString(),
    mailbox: session.mailbox?.primaryAddress ?? null,
    inboxThreadCount: inbox.items.length,
    exercisedThreadId: target.id,
    exercisedSubject: target.subject,
    toggledStarredTo: !wasStarred,
    confirmedInStarredView: seenInStarred,
    restoredToOriginal: true,
    renderedInboxHtmlBytes: Buffer.byteLength(pageHtml),
  };
  fs.writeFileSync(path.join(outDir, 'webmail-inbox.proof.json'), JSON.stringify(proof, null, 2));
  fs.writeFileSync(path.join(outDir, 'inbox.html'), pageHtml);
  console.log(JSON.stringify(proof, null, 2));
}

async function cmdDrive(opts) {
  const runId = requireRunId(opts);
  const feature = String(opts.feature ?? '');
  const statePath = stateFileFor(runId);
  const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : null;
  const evidenceDir = path.resolve(String(opts['evidence-dir'] ?? state?.evidenceDir ?? defaultEvidenceDir(runId)));
  const outDir = path.join(evidenceDir, feature);

  if (feature === 'webmail-inbox') {
    if (!state || !pidAlive(state.pid)) {
      throw new Error(`Run ${runId} is not running. Launch it first before driving webmail-inbox.`);
    }
    await driveWebmailInbox(state, outDir);
    return;
  }

  const backendCwd = path.join(ROOT, 'workers/mail-backend');
  const testBase = ['--test', '--test-timeout=240000', '--test-force-exit', '--require', '../../tools/flush-test-output.cjs'];
  const crashSuites = {
    'crash-delivery': ['test/crash-delivery.test.ts'],
    'crash-send': ['test/crash-send-undo.test.ts'],
    'crash-mailbox': ['test/crash-mailbox-crud.test.ts'],
    'crash-restore': ['test/crash-restore-snapshot.test.ts'],
    'crash-links': ['test/crash-links-sweeper.test.ts'],
    'crash-all': [
      'test/crash-delivery.test.ts',
      'test/crash-send-undo.test.ts',
      'test/crash-mailbox-crud.test.ts',
      'test/crash-restore-snapshot.test.ts',
      'test/crash-links-sweeper.test.ts',
    ],
  };
  if (Object.hasOwn(crashSuites, feature)) {
    recordCommandProof(outDir, feature, process.execPath, [...testBase, ...crashSuites[feature]], backendCwd);
    return;
  }

  if (feature === 'durable-write-gate') {
    recordCommandProof(
      outDir,
      'durable-write-typecheck',
      'npx',
      ['tsc', '-p', 'tools/durable-writes/tsconfig.json'],
      ROOT,
    );
    recordCommandProof(outDir, 'durable-write-check', process.execPath, ['tools/durable-writes/check.ts'], ROOT);
    recordCommandProof(outDir, 'durable-write-tests', process.execPath, ['--test', 'tools/durable-writes/check.test.ts'], ROOT);
    return;
  }

  throw new Error(`Unknown feature '${feature}'. Expected webmail-inbox, durable-write-gate, or one of: ${Object.keys(crashSuites).join(', ')}`);
}

async function cmdCleanup(opts) {
  const runId = requireRunId(opts);
  const scratch = scratchDirFor(runId);
  const statePath = stateFileFor(runId);
  let killed = false;
  let pid = null;
  let evidenceDir = defaultEvidenceDir(runId);
  if (fs.existsSync(statePath)) {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    pid = state.pid;
    evidenceDir = state.evidenceDir ?? evidenceDir;
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && pidAlive(pid)) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (pidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      killed = true;
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
  const preservedFiles = [];
  if (fs.existsSync(evidenceDir)) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else preservedFiles.push(path.relative(evidenceDir, full));
      }
    };
    walk(evidenceDir);
  }
  console.log(JSON.stringify({ cleaned: true, runId, pid, killed, removedScratch: scratch, evidenceDir, preservedFiles: preservedFiles.sort() }, null, 2));
}

const { command, opts } = parseArgs(process.argv.slice(2));
if (command === 'launch') await cmdLaunch(opts);
else if (command === 'doctor') await cmdDoctor(opts);
else if (command === 'drive') await cmdDrive(opts);
else if (command === 'cleanup') await cmdCleanup(opts);
else {
  console.error('Usage: verify-riaklo-mail.mjs <launch|doctor|drive|cleanup> --run-id <id> [options]');
  process.exit(2);
}
