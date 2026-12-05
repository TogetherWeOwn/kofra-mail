import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL as NodeURL } from 'node:url';

// The release wasm of crates/riaklo-mail-parse, built by the Rust CI job (or
// `cargo build --release --target wasm32-unknown-unknown -p riaklo-mail-parse`).
const WASM = fileURLToPath(new NodeURL('../../../target/wasm32-unknown-unknown/release/riaklo_mail_parse.wasm', import.meta.url));

type Exports = {
  memory: WebAssembly.Memory;
  rmp_abi_version(): number;
  rmp_alloc(units: number): number;
  rmp_free(ptr: number, units: number): void;
  rmp_result_ptr(): number;
  rmp_result_len(): number;
  rmp_release(): void;
  [name: string]: unknown;
};

export async function loadModule(): Promise<WebAssembly.Module> {
  // workers-types declares WebAssembly.Module abstract; Node's is constructible.
  const Module = WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module;
  return new Module(await readFile(WASM));
}

export async function loadRust(): Promise<Exports> {
  return new WebAssembly.Instance(await loadModule(), {}).exports as unknown as Exports;
}

// Calls an export of the shape (ptr, units) -> void that publishes a result, with a JS string
// as UTF-16 code units, and returns the result as a string of the same units.
export function callText(rust: Exports, name: string, input: string): string {
  const units = input.length;
  const ptr = rust.rmp_alloc(units);
  try {
    const view = new Uint16Array(rust.memory.buffer, ptr, units);
    for (let i = 0; i < units; i++) view[i] = input.charCodeAt(i);
    (rust[name] as (ptr: number, units: number) => void)(ptr, units);
  } finally {
    rust.rmp_free(ptr, units);
  }
  const out = new Uint16Array(rust.memory.buffer, rust.rmp_result_ptr(), rust.rmp_result_len());
  let text = '';
  for (let i = 0; i < out.length; i += 8192) text += String.fromCharCode(...out.subarray(i, i + 8192));
  rust.rmp_release();
  return text;
}
