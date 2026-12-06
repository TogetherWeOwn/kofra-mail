// The Rust module (crates/riaklo-mail-parse, docs/rust-port-plan.md): slice 1's parsing, used only
// while MAIL_RUST_PARSE is 'on', and slice 2's outbound MIME (rust-send-mime.ts), used only while
// MAIL_RUST_SEND_MIME is 'on'. Off, or when the module cannot be used, every function here
// returns undefined and the caller runs the TypeScript it has always run, so behaviour is
// byte-identical to a build without this file.

type Exports = {
  memory: WebAssembly.Memory;
  rmp_abi_version(): number;
  rmp_alloc(units: number): number;
  rmp_free(ptr: number, units: number): void;
  rmp_result_ptr(): number;
  rmp_result_len(): number;
  rmp_release(): void;
  rmp_html_to_text(ptr: number, units: number): void;
  rmp_alloc8(len: number): number;
  rmp_free8(ptr: number, len: number): void;
  rmp_plan_ptr(): number;
  rmp_plan_len(): number;
  rmp_chunk_ptr(): number;
  rmp_chunk_len(): number;
  rmp_mime_plan(ptr: number, len: number): void;
  rmp_mime_base64(ptr: number, len: number): void;
};
export type RustExports = Exports;

// The ABI this file is written for (crates/riaklo-mail-parse/src/lib.rs, ABI_VERSION).
const ABI_VERSION = 2;
// Wasm memory never shrinks, and the module's peak is up to about 21 times the input (an
// all-`<hr>` part measured 43.7 MiB at 1 Mi units), so a part larger than this stays on the
// TypeScript path. At 128 Ki units the worst peak that stays in the isolate is about 6 MiB.
export const RUST_MAX_UNITS = 1 << 17;
const CHUNK = 8192;

// Calls answered by the Rust module, for the tests that prove the flag reaches it.
// `failure` is a fixed code when the module could not be used.
// `mimeCalls` counts the outbound MIME plans the module answered.
export const rustStats: { calls: number; mimeCalls: number; failure?: 'no-module' | 'abi' | 'instantiate' | 'trap' } = { calls: 0, mimeCalls: 0 };

let compiled: WebAssembly.Module | undefined;
let instance: Exports | null | undefined;
let enabled = false;
let sendEnabled = false;

// Called once from the Worker entry with the compiled module (undefined where there is none).
export function installRustMime(module: WebAssembly.Module | undefined): void {
  compiled = module;
  instance = undefined;
}

// Called by a Durable Object from its environment: only the exact value 'on' enables it.
export function enableRustMime(flag: string | undefined): void {
  enabled = flag === 'on';
}

// Called by a Durable Object from its environment: only the exact value 'on' enables outbound MIME.
export function enableRustSendMime(flag: string | undefined): void {
  sendEnabled = flag === 'on';
}

// The module for outbound MIME, or null when MAIL_RUST_SEND_MIME is not 'on' or it cannot be used.
export function rustSendMimeModule(): Exports | null {
  return sendEnabled ? load() : null;
}

// A trap (panic = abort, or memory that cannot grow) leaves the module's state undefined, so it is
// not used again and the caller takes the TypeScript path.
export function retireRust(): void {
  instance = null;
  rustStats.failure = 'trap';
}

function load(): Exports | null {
  if (instance !== undefined) return instance;
  instance = null;
  if (!compiled) { rustStats.failure = 'no-module'; return null; }
  try {
    const exports = new WebAssembly.Instance(compiled, {}).exports as unknown as Exports;
    if (exports.rmp_abi_version() === ABI_VERSION) instance = exports;
    else rustStats.failure = 'abi';
  } catch {
    // The TypeScript path stays in use.
    rustStats.failure = 'instantiate';
  }
  return instance;
}

// htmlToText (html-to-text.ts) in Rust, or undefined to run the TypeScript.
export function rustHtmlToText(html: string): string | undefined {
  if (!enabled || html.length > RUST_MAX_UNITS) return undefined;
  const rust = load();
  if (!rust) return undefined;
  const units = html.length;
  try {
    const input = rust.rmp_alloc(units);
    try {
      const view = new Uint16Array(rust.memory.buffer, input, units);
      for (let i = 0; i < units; i++) view[i] = html.charCodeAt(i);
      rust.rmp_html_to_text(input, units);
    } finally {
      rust.rmp_free(input, units);
    }
    const out = new Uint16Array(rust.memory.buffer, rust.rmp_result_ptr(), rust.rmp_result_len());
    let text = '';
    for (let i = 0; i < out.length; i += CHUNK) text += String.fromCharCode(...out.subarray(i, i + CHUNK));
    rust.rmp_release();
    rustStats.calls++;
    return text;
  } catch {
    retireRust();
    return undefined;
  }
}
