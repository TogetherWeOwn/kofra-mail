export type Exports = {
  memory: WebAssembly.Memory;
  rmc_abi_version(): number;
  rmc_alloc(units: number): number;
  rmc_free(ptr: number, units: number): void;
  rmc_result_ptr(): number;
  rmc_result_len(): number;
  rmc_release(): void;
  [name: string]: unknown;
};

const ABI_VERSION = 1;
// Wasm memory never shrinks, so an input larger than this stays on the TypeScript path.
export const RUST_MAX_UNITS = 1 << 18;
export const RUST_MAX_MEMORY_BYTES = 24 * 1024 * 1024;
const CHUNK = 8192;

export const rustStats: { calls: number; failure?: 'no-module' | 'abi' | 'instantiate' | 'trap' } = { calls: 0 };

let compiled: WebAssembly.Module | undefined;
let instance: Exports | null | undefined;
let enabled = false;
let generation = 0;

export function rustGeneration(): number { return generation; }

export function installRustContent(module: WebAssembly.Module | undefined): void {
  compiled = module;
  instance = undefined;
  generation++;
}

export function enableRustContent(flag: string | undefined): void {
  enabled = flag === 'on';
}

export function rustContentEnabled(): boolean { return enabled; }

function load(): Exports | null {
  if (instance !== undefined) return instance;
  instance = null;
  if (!compiled) { rustStats.failure = 'no-module'; return null; }
  try {
    const exports = new WebAssembly.Instance(compiled, {}).exports as unknown as Exports;
    if (exports.rmc_abi_version() === ABI_VERSION) instance = exports;
    else rustStats.failure = 'abi';
  } catch {
    rustStats.failure = 'instantiate';
  }
  return instance;
}

/**
 * Runs `fn` against the module, or returns undefined (so the caller runs the TypeScript) when the flag is
 * off, the module is missing or unusable, or the call traps. A trap (panic = abort, or memory that cannot
 * grow) leaves the module's state undefined, so the instance is retired and the next call starts a new one.
 * `fn` must not keep a reference to the module's memory after it returns.
 */
export function withRust<T>(fn: (rust: Exports) => T): T | undefined {
  if (!enabled) return undefined;
  const rust = load();
  if (!rust) return undefined;
  try {
    const value = fn(rust);
    rustStats.calls++;
    return value;
  } catch {
    instance = undefined;
    generation++;
    rustStats.failure = 'trap';
    return undefined;
  }
}

export function putUnits(rust: Exports, text: string): { ptr: number; units: number } {
  const units = text.length;
  const ptr = rust.rmc_alloc(units);
  const view = new Uint16Array(rust.memory.buffer, ptr, units);
  for (let i = 0; i < units; i++) view[i] = text.charCodeAt(i);
  return { ptr, units };
}

export function packFields(fields: readonly string[]): string {
  let out = '';
  for (const field of fields) out += String.fromCharCode(field.length & 0xffff, field.length >>> 16) + field;
  return out;
}

export function unpackFields(framed: string): string[] | undefined {
  const fields: string[] = [];
  let at = 0;
  while (at < framed.length) {
    if (at + 2 > framed.length) return undefined;
    const length = framed.charCodeAt(at) | (framed.charCodeAt(at + 1) << 16);
    at += 2;
    if (at + length > framed.length) return undefined;
    fields.push(framed.slice(at, at + length));
    at += length;
  }
  return fields;
}

export function callText(rust: Exports, name: string, input: string): string {
  const { ptr, units } = putUnits(rust, input);
  try {
    (rust[name] as (ptr: number, units: number) => void)(ptr, units);
  } finally {
    rust.rmc_free(ptr, units);
  }
  return takeResult(rust);
}

export function takeResult(rust: Exports): string {
  const out = new Uint16Array(rust.memory.buffer, rust.rmc_result_ptr(), rust.rmc_result_len());
  let text = '';
  for (let i = 0; i < out.length; i += CHUNK) text += String.fromCharCode(...out.subarray(i, i + CHUNK));
  rust.rmc_release();
  return text;
}
