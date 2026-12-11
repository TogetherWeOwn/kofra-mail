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

const ABI_VERSION = 2;
// Wasm memory never shrinks.
export const RUST_MAX_UNITS = 1 << 17;
const CHUNK = 8192;

export const rustStats: { calls: number; mimeCalls: number; failure?: 'no-module' | 'abi' | 'instantiate' | 'trap' } = { calls: 0, mimeCalls: 0 };

let compiled: WebAssembly.Module | undefined;
let instance: Exports | null | undefined;
let enabled = false;
let sendEnabled = false;

export function installRustMime(module: WebAssembly.Module | undefined): void {
  compiled = module;
  instance = undefined;
}

export function enableRustMime(flag: string | undefined): void {
  enabled = flag === 'on';
}

export function enableRustSendMime(flag: string | undefined): void {
  sendEnabled = flag === 'on';
}

export function rustSendMimeModule(): Exports | null {
  return sendEnabled ? load() : null;
}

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
    rustStats.failure = 'instantiate';
  }
  return instance;
}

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
