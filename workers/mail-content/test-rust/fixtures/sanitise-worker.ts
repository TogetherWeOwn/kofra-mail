import rustContent from '../../src/rust/riaklo_mail_content.wasm';
import { enableRustContent, installRustContent, rustStats } from '../../src/rust-content.ts';
import { sanitiseLimits } from '../../src/rust-sanitise.ts';
import { boundedPlainText, fillRefs, sanitise, sanitisePlainText, type ContentRef } from '../../src/sanitise.ts';
import { caseRand, genFillCase, genHtmlCase, genPieces, genPlainText, pick, pickBound, utf8Length, type Rand } from '../sanitise-gen.ts';

// The differential worker: every case runs once with the flag off (the TypeScript) and once with it on (the
// Rust module), in this one isolate, and only disagreements come back. It also checks that the flag-on run
// really reached the module, so a trap that falls back to the TypeScript cannot hide a difference.
installRustContent(rustContent);

interface RunRequest { kind: string; seed: number; from: number; count: number; options?: Record<string, unknown> }
interface Mismatch { index: number; why: string; input: unknown; ts: string; rust: string; at: number }

const defaultLimits = { ...sanitiseLimits };
let corpus: string[] = [];

async function capture(run: () => unknown): Promise<string> {
  try {
    return `ok:${JSON.stringify(await run())}`;
  } catch (error) {
    return `err:${error instanceof Error ? `${error.name}:${error.message}` : String(error)}`;
  }
}

const around = (text: string, at: number) => text.length <= 600 ? text : `...${text.slice(Math.max(0, at - 200), at + 400)}`;

function firstDifference(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  let i = 0;
  while (i < length && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

async function both(run: () => unknown, expectCalls: boolean): Promise<{ same: boolean; called: boolean; ts: string; rust: string }> {
  enableRustContent(undefined);
  const ts = await capture(run);
  enableRustContent('on');
  const before = rustStats.calls;
  const rust = await capture(run);
  enableRustContent(undefined);
  return { same: ts === rust, called: !expectCalls || rustStats.calls > before, ts, rust };
}

function describe(input: unknown): unknown {
  const text = JSON.stringify(input);
  return text.length > 3000 ? { truncated: true, length: text.length, head: text.slice(0, 1500), tail: text.slice(-1000) } : input;
}

function mint(ref: ContentRef, index: number): string | null {
  if (index % 5 === 4) return null;
  return ref.kind === 'cid' ? `https://m.example/c/${index}?s='"&x=1` : `https://m.example/i/${index}?u=<>&v=é`;
}

const plainBound = (text: string, kind: number): number => {
  enableRustContent(undefined);
  return pickBound(kind, utf8Length(sanitisePlainText(text).html)) ?? utf8Length(sanitisePlainText(text).html);
};

interface Prepared { input: unknown; run: () => unknown; expectCalls: boolean }

async function prepare(kind: string, seed: number, index: number, options: Record<string, unknown>): Promise<Prepared> {
  const rand: Rand = caseRand(seed, index);
  switch (kind) {
    case 'sanitise': {
      const c = genHtmlCase(rand, corpus);
      return prepareSanitise(c.html, c.ri, c.verdict, Math.floor(rand() * 12), { ...c });
    }
    case 'vectors': {
      const n = corpus.length;
      const bits = Math.floor(index / n);
      return prepareSanitise(corpus[index % n], (bits & 1) === 1, (bits & 2) !== 0 ? 'phishing' : undefined, 11, { vector: index % n, bits });
    }
    case 'plain': {
      const text = genPlainText(rand);
      const bound = plainBound(text, 1 + Math.floor(rand() * 11));
      return {
        input: { text, bound }, expectCalls: true,
        run: () => ({ page: sanitisePlainText(text), bounded: boundedPlainText(text, bound) }),
      };
    }
    case 'pieces': {
      const text = genPlainText(rand);
      const pieces = genPieces(rand, text);
      const bound = plainBound(pieces.join(''), 1 + Math.floor(rand() * 11));
      const mode = pick(rand, ['array', 'array', 'set', 'generator', 'throws', 'nonstring']);
      const throwAt = 1 + Math.floor(rand() * Math.max(1, pieces.length));
      return {
        input: { pieces, bound, mode, throwAt }, expectCalls: mode !== 'nonstring' && !(mode === 'throws' && throwAt === 1),
        run: () => {
          if (mode === 'array') return { out: boundedPlainText(pieces, bound) };
          if (mode === 'set') return { out: boundedPlainText(new Set(pieces), bound) };
          if (mode === 'nonstring') return { out: boundedPlainText([...pieces, null as unknown as string], bound) };
          let pulled = 0;
          function* source() {
            for (const piece of pieces) {
              pulled++;
              if (mode === 'throws' && pulled === throwAt) throw new RangeError('source failed');
              yield piece;
            }
          }
          try {
            return { out: boundedPlainText(source(), bound), pulled };
          } catch (error) {
            return { threw: (error as Error).message, pulled };
          }
        },
      };
    }
    case 'fill': {
      const c = genFillCase(rand);
      const refs: ContentRef[] = c.urls.map((_, i) => ({ kind: i % 2 === 0 ? 'cid' : 'img', ...(i % 2 === 0 ? { contentId: `c${i}` } : { url: `https://x.example/${i}` }) }) as ContentRef);
      const output = { html: c.html, refs, version: 2 };
      enableRustContent(undefined);
      const filled = await fillRefs(output, (_, i) => c.urls[i]);
      const bound = pickBound(c.boundKind, utf8Length(filled));
      return {
        input: { html: c.html, urls: c.urls, bound }, expectCalls: true,
        run: async () => bound === undefined ? await fillRefs(output, (_, i) => c.urls[i]) : await fillRefs(output, (_, i) => c.urls[i], bound),
      };
    }
    case 'shape': return prepareShape(options);
    default: throw new Error(`unknown kind ${kind}`);
  }
}

// A sanitiser run, then both fills of its result (so the references the Rust module returns are used too).
async function prepareSanitise(html: string, ri: boolean, verdict: string | undefined, boundKind: number, extra: unknown): Promise<Prepared> {
  enableRustContent(undefined);
  const base = await sanitise(html, { ri, verdict });
  const filledSize = utf8Length(await fillRefs(base, mint));
  const bound = pickBound(boundKind, filledSize) ?? filledSize;
  return {
    input: { html, ri, verdict, bound, extra }, expectCalls: html.length <= sanitiseLimits.maxUnits,
    run: async () => {
      const out = await sanitise(html, { ri, verdict });
      return { out, filled: await fillRefs(out, mint), bounded: await fillRefs(out, mint, bound) };
    },
  };
}

// Large structured inputs, for the limits: output too large, ambiguous markup, depth, dropped styles.
function prepareShape(options: Record<string, unknown>): Prepared {
  const shape = String(options.shape);
  const n = Number(options.n);
  const ri = options.ri === true;
  let html: string;
  switch (shape) {
    case 'anchors': html = '<a>'.repeat(n); break;
    case 'anchorsText': html = '<a href="https://l.example/x">t</a>'.repeat(n); break;
    case 'quotes': html = `<p title='${'"'.repeat(Number(options.q ?? 8192))}'>x</p>`.repeat(n); break;
    case 'styleDrop': html = `<style class="d">${'/*drop*/'.repeat(n)}</style><p>Keep this paragraph.</p>`; break;
    case 'styleKept': html = `<style>${'p{color:red}'.repeat(n)}</style><p>x</p>`; break;
    case 'images': html = Array.from({ length: n }, (_, i) => `<img src="https://sender.example/${i}">`).join(''); break;
    case 'cids': html = Array.from({ length: n }, (_, i) => `<img src="cid:c${i % 7}">`).join(''); break;
    case 'repeat': html = String(options.head ?? '') + String(options.unit).repeat(n) + String(options.tail ?? ''); break;
    case 'deep': html = '<div>'.repeat(n) + 'x'; break;
    case 'deepClosed': html = '<div>'.repeat(n) + 'x' + '</div>'.repeat(n); break;
    case 'ampText': html = '&'.repeat(n); break;
    case 'ampLongText': html = `<p>${'&amp;'.repeat(n)}</p>`; break;
    case 'unterminatedTag': html = `<a href="${'x'.repeat(n)}`; break;
    case 'unterminatedComment': html = `<p>a</p><!--${'x'.repeat(n)}`; break;
    case 'bigComment': html = `<p>a</p><!--${'x'.repeat(n)}--><p>b</p>`; break;
    case 'bigAttr': html = `<p title="${'x'.repeat(n)}">y</p>`; break;
    case 'bigAttrLong': html = `<a href="https://l.example/${'x'.repeat(n)}">y</a>`; break;
    case 'bigText': html = `<p>${'café '.repeat(n)}</p>`; break;
    case 'bigTextNul': html = `<p>${'a\u0000'.repeat(n)}</p>`; break;
    case 'removedBig': html = `<script>${'x'.repeat(n)}</script><p>k</p>`; break;
    case 'svgBig': html = `<svg>${'<g></g>'.repeat(n)}</svg><p>k</p>`; break;
    case 'attrsMany': html = `<p ${'a=1 '.repeat(n)}>x</p>`; break;
    case 'surrogates': html = `<p>${'\ud83d'.repeat(n)}</p>`; break;
    case 'plain': {
      const text = 'a<&'.repeat(n);
      const bound = Number(options.bound ?? 8 * 1024 * 1024);
      return { input: { shape, n, bound }, expectCalls: text.length <= sanitiseLimits.maxUnits, run: () => ({ page: sanitisePlainText(text).html.length, bounded: boundedPlainText(text, bound)?.length ?? null }) };
    }
    default: throw new Error(`unknown shape ${shape}`);
  }
  return {
    input: { shape, n, ri, length: html.length }, expectCalls: html.length <= sanitiseLimits.maxUnits,
    run: async () => {
      const out = await sanitise(html, { ri });
      return { out: { ...out, html: out.html.length > 4096 ? `${out.html.length}:${out.html.slice(-200)}:${hash(out.html)}` : out.html }, refs: out.refs.length, filled: hash(await fillRefs(out, mint)) };
    },
  };
}

function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return `${text.length}/${h.toString(16)}`;
}

async function runBatch(request: RunRequest) {
  // The caps are the production ones unless a case raises them (to reach an output that needs a larger input).
  sanitiseLimits.maxUnits = typeof request.options?.maxUnits === 'number' ? request.options.maxUnits : defaultLimits.maxUnits;
  sanitiseLimits.maxFillUnits = typeof request.options?.maxFillUnits === 'number' ? request.options.maxFillUnits : defaultLimits.maxFillUnits;
  const mismatches: Mismatch[] = [];
  let mismatched = 0;
  let unreached = 0;
  const trapsBefore = rustStats.failure;
  for (let index = request.from; index < request.from + request.count; index++) {
    const prepared = await prepare(request.kind, request.seed, index, request.options ?? {});
    const result = await both(prepared.run, prepared.expectCalls);
    if (result.same && result.called) continue;
    if (!result.called) unreached++;
    mismatched++;
    if (mismatches.length < 6) {
      const at = firstDifference(result.ts, result.rust);
      mismatches.push({ index, why: result.same ? 'the Rust module was not called' : 'different output', input: describe(prepared.input), ts: around(result.ts, at), rust: around(result.rust, at), at });
    }
  }
  return { count: request.count, mismatched, unreached, mismatches, calls: rustStats.calls, failure: rustStats.failure ?? trapsBefore ?? null };
}

export default {
  async fetch(request: Request, env: { MAIL_RUST_CONTENT?: string }): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/corpus') {
      corpus = await request.json<string[]>();
      return Response.json({ corpus: corpus.length });
    }
    if (path === '/run') return Response.json(await runBatch(await request.json<RunRequest>()));
    if (path === '/probe') {
      // The flag as the Worker entry sets it from its environment: the whole point of the flag test.
      enableRustContent(env.MAIL_RUST_CONTENT);
      const html = '<p style="color:red" title="a&amp;b">Hello <a href="https://l.example/x">link</a><img src="cid:logo"></p>';
      const out = await sanitise(html, { ri: true });
      const plain = sanitisePlainText('a < b & c');
      const bounded = boundedPlainText(['a < b', ' & c'], 100000);
      const filled = await fillRefs(out, mint);
      const boundedFill = await fillRefs(out, mint, 100000);
      return Response.json({ out, plain, bounded, filled, boundedFill, calls: rustStats.calls, failure: rustStats.failure ?? null });
    }
    return new Response('not found', { status: 404 });
  },
};
