// Rust ports of small pure helpers (crates/riaklo-mail-parse, docs/rust-port-plan.md slice 3),
// used only while MAIL_RUST_CONTRACT is 'on'. Off, or when the module cannot be used, every
// function here returns undefined and the caller runs the TypeScript it has always run
// (`rustX(..) ?? tsX(..)`), so behaviour is byte-identical to a build without this file.
//
// Wired: authVerdict, parseObjectKey/isObjectDigest, isLinkHost/isLinkFileName/isLinkUploadId.
// mailboxName (shared with mail-send), bytes and send-result-backoff keep the TypeScript in production.
//
// This file has its own wasm instance (the same compiled module as rust-mime.ts), created on first use.

type Exports = {
  memory: WebAssembly.Memory;
  rmp_abi_version(): number;
  rmp_alloc(units: number): number;
  rmp_free(ptr: number, units: number): void;
  rmp_result_ptr(): number;
  rmp_result_len(): number;
  rmp_release(): void;
  rmp_auth_verdict(resultsPtr: number, resultsUnits: number, fromPtr: number, fromUnits: number, flags: number): number;
  rmp_parse_object_key(ptr: number, units: number): number;
  rmp_is_object_digest(ptr: number, units: number): number;
  rmp_is_link_host(ptr: number, units: number): number;
  rmp_is_link_file_name(ptr: number, units: number): number;
  rmp_is_link_upload_id(ptr: number, units: number): number;
};

// The ABI this file is written for (crates/riaklo-mail-parse/src/lib.rs, ABI_VERSION).
const ABI_VERSION = 2;
// Every export used below: a stale module that lacks one is refused whole.
const REQUIRED = ['rmp_abi_version', 'rmp_alloc', 'rmp_free', 'rmp_result_ptr', 'rmp_result_len', 'rmp_release', 'rmp_auth_verdict',
  'rmp_parse_object_key', 'rmp_is_object_digest', 'rmp_is_link_host', 'rmp_is_link_file_name', 'rmp_is_link_upload_id'] as const;
// A longer input runs the TypeScript, which keeps the module's memory small.
export const RUST_CONTRACT_MAX_UNITS = 1 << 16;
const VERDICTS = [undefined, 'none', 'unaligned', 'pass'];

// Calls answered by the Rust module, for the tests that prove the flag reaches it.
// `failure` is a fixed code when the module could not be used.
export const rustContractStats: { calls: number; failure?: 'no-module' | 'abi' | 'instantiate' | 'trap' } = { calls: 0 };

let compiled: WebAssembly.Module | undefined;
let instance: Exports | null | undefined;
let enabled = false;

// Called once from the Worker entry with the compiled module (undefined where there is none).
export function installRustContract(module: WebAssembly.Module | undefined): void {
  compiled = module;
  instance = undefined;
}

// Called by a Durable Object from its environment: only the exact value 'on' enables it.
export function enableRustContract(flag: string | undefined): void {
  enabled = flag === 'on';
}

function load(): Exports | null {
  if (instance !== undefined) return instance;
  instance = null;
  if (!compiled) { rustContractStats.failure = 'no-module'; return null; }
  try {
    const exports = new WebAssembly.Instance(compiled, {}).exports as Record<string, unknown>;
    if (!(exports.memory instanceof WebAssembly.Memory) || REQUIRED.some(name => typeof exports[name] !== 'function')) {
      rustContractStats.failure = 'abi';
      return null;
    }
    const rust = exports as unknown as Exports;
    if (rust.rmp_abi_version() === ABI_VERSION) instance = rust;
    else rustContractStats.failure = 'abi';
  } catch {
    // The TypeScript path stays in use.
    rustContractStats.failure = 'instantiate';
  }
  return instance;
}

function put(rust: Exports, ptr: number, value: string): void {
  const view = new Uint16Array(rust.memory.buffer, ptr, value.length);
  for (let i = 0; i < view.length; i++) view[i] = value.charCodeAt(i);
}

// Runs `call` with the input copied into the module, or returns undefined to run the TypeScript.
function run<T>(units: number, call: (rust: Exports) => T): T | undefined {
  if (!enabled || units > RUST_CONTRACT_MAX_UNITS) return undefined;
  const rust = load();
  if (!rust) return undefined;
  try {
    const result = call(rust);
    if (result !== undefined) rustContractStats.calls++;
    return result;
  } catch {
    // A trap leaves the module's state undefined, so it is not used again.
    instance = null;
    rustContractStats.failure = 'trap';
    return undefined;
  }
}

function predicate(name: 'rmp_is_object_digest' | 'rmp_is_link_host' | 'rmp_is_link_file_name' | 'rmp_is_link_upload_id', value: unknown): boolean | undefined {
  if (typeof value !== 'string') return undefined;
  const units = value.length;
  const result = run(units, rust => {
    const ptr = rust.rmp_alloc(units);
    try {
      put(rust, ptr, value);
      return rust[name](ptr, units);
    } finally {
      rust.rmp_free(ptr, units);
    }
  });
  return result === undefined ? undefined : result === 1;
}

export const rustIsObjectDigest = (value: string) => predicate('rmp_is_object_digest', value);
export const rustIsLinkHost = (value: unknown) => predicate('rmp_is_link_host', value);
export const rustIsLinkFileName = (value: unknown) => predicate('rmp_is_link_file_name', value);
export const rustIsLinkUploadId = (value: unknown) => predicate('rmp_is_link_upload_id', value);

// The kind of a well-formed key, null for one parseObjectKey rejects; the caller splits the key.
export function rustParseObjectKind(key: string): 'raw' | 'att' | null | undefined {
  const units = key.length;
  const code = run(units, rust => {
    const ptr = rust.rmp_alloc(units);
    try {
      put(rust, ptr, key);
      return rust.rmp_parse_object_key(ptr, units);
    } finally {
      rust.rmp_free(ptr, units);
    }
  });
  return code === undefined ? undefined : code === 1 ? 'raw' : code === 2 ? 'att' : null;
}

// authVerdict (auth-verdict.ts) in Rust, or undefined to run the TypeScript.
export function rustAuthVerdict(results: string | null, from: string, singleFrom: boolean): string | undefined {
  if ((results !== null && typeof results !== 'string') || typeof from !== 'string') return undefined;
  const resultsUnits = results === null ? 0 : results.length;
  const out = run(resultsUnits + from.length, rust => {
    const resultsPtr = rust.rmp_alloc(resultsUnits);
    const fromPtr = rust.rmp_alloc(from.length);
    try {
      // Both buffers exist before either is written: an allocation can grow, and so move, the memory.
      if (results !== null) put(rust, resultsPtr, results);
      put(rust, fromPtr, from);
      const code = rust.rmp_auth_verdict(resultsPtr, resultsUnits, fromPtr, from.length, (singleFrom ? 1 : 0) | (results === null ? 2 : 0));
      if (code !== 4) return VERDICTS[code];
      const units = new Uint16Array(rust.memory.buffer, rust.rmp_result_ptr(), rust.rmp_result_len());
      // At most 16 ASCII units (auth_verdict.rs), so the spread cannot overflow the stack.
      const verdict = String.fromCharCode(...units);
      rust.rmp_release();
      return verdict;
    } finally {
      rust.rmp_free(resultsPtr, resultsUnits);
      rust.rmp_free(fromPtr, from.length);
    }
  });
  return out;
}
