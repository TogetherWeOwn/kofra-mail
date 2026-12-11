import assert from 'node:assert/strict';
import { before, after, describe, test } from 'node:test';
import { loadContentUrlKeys } from '../src/keys.ts';
import { enableRustContent, installRustContent, rustStats, withRust } from '../src/rust-content.ts';
import { rustTokenStats } from '../src/rust-tokens.ts';
import { checkToken, mint } from '../src/tokens.ts';
import { runScenario, scenarios } from '../test/token-scenarios.ts';
import { fuzzCheck, fuzzEdges, fuzzMint, makeWorld, type FuzzStats } from './token-fuzz.ts';
import { installBuiltModule } from './rust-module.ts';

const SCALE = Number(process.env.TOKEN_FUZZ_SCALE ?? '1');
const SEEDS = [0x51ed270b, 0x9e3779b9, 0x2545f491, 0xc0ffee11];
const CHECK_PER_SEED = Math.round(36_000 * SCALE);
const MINT_PER_SEED = Math.round(26_000 * SCALE);

before(async () => { await installBuiltModule(); });
after(() => { enableRustContent('off'); installRustContent(undefined); });

describe('the C1 scenarios with the flag on', () => {
  for (const { name } of scenarios) {
    test(name, async () => {
      enableRustContent('on');
      try {
        const result = await runScenario(name);
        assert.equal(result.error, undefined);
        assert.ok(result.ok);
        assert.deepEqual(result.logs, []);
      } finally { enableRustContent('off'); }
    });
  }
});

describe('the flag', () => {
  test('off never calls the module, on does, and only the exact value "on" enables it', async () => {
    const names = scenarios.slice(0, 6).map((scenario) => scenario.name);
    enableRustContent('off');
    const start = rustStats.calls;
    for (const name of names) assert.ok((await runScenario(name)).ok, name);
    assert.equal(rustStats.calls, start, 'MAIL_RUST_CONTENT off must never call the Rust module');
    for (const flag of [undefined, '', 'ON', 'On', 'true', '1', 'on ', 'yes']) {
      enableRustContent(flag);
      for (const name of names) assert.ok((await runScenario(name)).ok, name);
    }
    assert.equal(rustStats.calls, start, 'only the exact value "on" enables the module');
    enableRustContent('on');
    try {
      for (const name of names) assert.ok((await runScenario(name)).ok, name);
      assert.ok(rustStats.calls > start, 'the flag on reaches the Rust module');
      assert.equal(rustStats.failure, undefined);
    } finally { enableRustContent('off'); }
  });

  test('with the flag on a valid token is verified by the module and minted from its own text, never by falling back', async () => {
    const world = await makeWorld(11);
    const now = 1_800_000_000;
    const claims = { ws: 'w', mb: 'm', msg: 'g', sub: 's', ep: 1 };
    enableRustContent('off');
    const expected = await mint(world.keys, 'body', { ...claims, ri: false }, now);
    enableRustContent('on');
    const fallbacks = rustTokenStats.fallbacks;
    const calls = rustStats.calls;
    try {
      const minted = await mint(world.keys, 'body', { ...claims, ri: false }, now);
      assert.equal(minted, expected, 'the flag on signs the same bytes as the TypeScript');
      for (const token of [minted, expected]) {
        const checked = await checkToken(world.keys, 'body', token, now + 1) as Record<string, unknown> | undefined;
        assert.ok(checked && checked.ws === 'w', 'a valid token is accepted');
      }
      assert.ok(rustStats.calls > calls, 'the module was reached');
      assert.equal(rustTokenStats.fallbacks, fallbacks, 'no mint or check was finished by the TypeScript');
      assert.equal(rustStats.failure, undefined);
    } finally { enableRustContent('off'); }
  });

  test('module memory never holds the signing key, and keeps no copy of a token after a call', async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const ids = { ws: crypto.randomUUID(), mb: crypto.randomUUID(), msg: crypto.randomUUID(), sub: crypto.randomUUID(), ep: 1 };
    const now = 1_800_000_000;
    enableRustContent('on');
    const calls = rustStats.calls;
    try {
      const keys = await loadContentUrlKeys(JSON.stringify({ current: 'k1', keys: { k1: btoa(String.fromCharCode(...raw)) } }));
      const token = await mint(keys, 'body', { ...ids, ri: false }, now);
      assert.ok(await checkToken(keys, 'body', token, now + 1), 'a valid token is accepted');
      assert.ok(rustStats.calls > calls, 'the module was reached');
      const memory = Buffer.from(withRust((rust) => new Uint8Array(rust.memory.buffer).slice())!);
      const units = (text: string) => Buffer.from(text, 'utf16le');
      for (const [label, needle] of [['the key', Buffer.from(raw)], ['the key as code units', units(String.fromCharCode(...raw))],
        ['the token', units(token)], ['a claim', units(ids.ws)]] as const) {
        assert.equal(memory.indexOf(needle), -1, `${label} is in module memory`);
      }
    } finally { enableRustContent('off'); }
  });

  test('with no module installed the flag on still gives the TypeScript result', async () => {
    const world = await makeWorld(7);
    const claims = { ws: 'w', mb: 'm', msg: 'g', sub: 's', ep: 1, ri: true };
    enableRustContent('off');
    const expected = await mint(world.keys, 'body', claims, 1_800_000_000);
    installRustContent(undefined);
    enableRustContent('on');
    const calls = rustStats.calls;
    try {
      assert.equal(await mint(world.keys, 'body', claims, 1_800_000_000), expected);
      assert.ok(await checkToken(world.keys, 'body', expected, 1_800_000_000));
      assert.equal(rustStats.calls, calls);
    } finally {
      enableRustContent('off');
      await installBuiltModule();
      delete rustStats.failure;
    }
  });
});

describe('edge cases with the specified answer', () => {
  test('payload and token edges give the same, specified answer under both flags', async () => {
    const stats = await fuzzEdges(1);
    console.log(`edges: ${stats.cases} cases, ${stats.accepted} accepted, ${stats.refused} refused`);
    assert.ok(stats.accepted > 10 && stats.refused > 10);
  });
});

describe('differential fuzzers (flag off against flag on)', () => {
  const totals: FuzzStats[] = [];
  after(() => {
    const cases = totals.reduce((sum, stats) => sum + stats.cases, 0);
    console.log(`token fuzz total: ${cases} cases (${totals.map((s) => `${s.name}:${s.cases}`).join(' ')}), rust calls ${totals.reduce((sum, s) => sum + s.rustCalls, 0)}`);
  });
  for (const seed of SEEDS) {
    test(`checkToken, seed ${seed}`, async () => {
      const stats = await fuzzCheck(seed, CHECK_PER_SEED);
      totals.push(stats);
      console.log(`checkToken seed ${seed}: ${stats.cases} cases, ${stats.accepted} accepted, ${stats.refused} refused, ${stats.threw} threw`);
    });
    test(`mint, mintForWeb and signDerived, seed ${seed}`, async () => {
      const stats = await fuzzMint(seed, MINT_PER_SEED);
      totals.push(stats);
      console.log(`mint seed ${seed}: ${stats.cases} cases, ${stats.accepted} minted, ${stats.threw} refused or thrown`);
    });
  }
});
