// The token scenarios and the differential fuzzers inside workerd, with the real wasm module passed
// as a CompiledWasm module (tokens-workerd.test.ts builds and runs this).
import wasm from './riaklo_mail_content.wasm';
import { enableRustContent, installRustContent, rustStats } from '../src/rust-content.ts';
import { runScenario, scenarios } from '../test/token-scenarios.ts';
import { fuzzCheck, fuzzEdges, fuzzMint } from './token-fuzz.ts';

installRustContent(wasm);

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const run = url.searchParams.get('run');
    try {
      if (run === null) return Response.json(scenarios.map((scenario) => scenario.name));
      const seed = Number(url.searchParams.get('seed') ?? '1');
      const count = Number(url.searchParams.get('count') ?? '1000');
      if (run === 'scenario') {
        enableRustContent(url.searchParams.get('flag') === 'on' ? 'on' : 'off');
        const before = rustStats.calls;
        const result = await runScenario(url.searchParams.get('name') ?? '');
        return Response.json({ ...result, calls: rustStats.calls - before, failure: rustStats.failure ?? null });
      }
      const stats = run === 'check' ? await fuzzCheck(seed, count) : run === 'mint' ? await fuzzMint(seed, count) : await fuzzEdges(seed);
      return Response.json({ stats, failure: rustStats.failure ?? null });
    } catch (error) {
      return Response.json({ error: `${(error as Error)?.name}: ${(error as Error)?.message}` }, { status: 500 });
    } finally {
      enableRustContent('off');
    }
  },
};
