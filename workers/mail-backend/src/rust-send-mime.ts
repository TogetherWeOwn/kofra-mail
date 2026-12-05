// Outbound MIME in Rust (crates/riaklo-mail-parse, send_mime.rs; docs/rust-port-plan.md slice 2):
// the planning and encoding behind send-mime.ts and mailbox-send-mime.ts, used only while
// MAIL_RUST_SEND_MIME is 'on'. Off, with no module, an input it cannot encode, a request above
// RUST_MAX_SEND_BYTES or a trap, every function here returns undefined and the caller runs the
// TypeScript it has always run.
//
// This file knows nothing of the error classes: a rejection comes back as data and send-mime.ts
// throws it, so there is no import cycle.

import { LIMITS } from '../../../contracts/mail-api/src/limits.ts';
import { retireRust, rustSendMimeModule, rustStats, type RustExports } from './rust-mime.ts';

export type MimeAddress = { readonly email: string; readonly name?: string };

/** One request: everything planV1 reads, with sizes in place of attachment bytes. */
export type RustRequest = {
  /** 0: the size alone, 1: the message skeleton, 2: the structured request's headers and files. */
  readonly mode: 0 | 1 | 2;
  /** Apply `cleanMimeMessageV1` of mailbox-send-mime.ts first. */
  readonly clean: boolean;
  readonly version: number;
  readonly dateAt: number;
  readonly sendId?: string;
  readonly messageId?: string;
  readonly boundary?: string;
  readonly from: MimeAddress;
  readonly to: readonly MimeAddress[];
  readonly cc: readonly MimeAddress[];
  readonly bcc: readonly MimeAddress[];
  readonly replyTo: readonly MimeAddress[];
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly inReplyTo?: string;
  readonly references?: string;
  readonly attachments: readonly { readonly name: string; readonly type: string; readonly size: number }[];
};

export type RustFailure =
  | { kind: 'mime'; code: string; field?: { field: string; code: string }; limit?: number }
  | { kind: 'invariant'; message: string };

/** Where an attachment's base64 goes in `out`, and the attachment it comes from. */
export type RustHole = { at: number; index: number; size: number };

export type RustPlan = {
  encodedSize: number;
  inReplyTo?: string;
  references?: string;
  /** The names (cleaned when the request asked for it) and normalized types of the attachments. */
  files: { name: string; type: string }[];
  /** Mode 1 only: the message with a hole for each attachment's base64. */
  out?: Uint8Array<ArrayBuffer>;
  holes: RustHole[];
};

export type RustOutcome = { plan: RustPlan; failure?: undefined } | { failure: RustFailure; plan?: undefined };

// Wasm memory never shrinks, and the module holds the message text several times beside its
// encodings: its peak was measured at about 11 times the request (a 2 MiB request left 21.6 MiB
// resident). A request above this many bytes stays on the TypeScript path, so the isolate never
// keeps more than about 12 MiB for the module. A typical message is a few KiB.
export const RUST_MAX_SEND_BYTES = 1 << 20;
// 57 bytes make one 76-column line, so a chunk of whole lines encodes to the same bytes as the
// whole attachment would. 2048 lines are 114 KiB in and 154 KiB out.
export const CHUNK_BYTES = 57 * 2048;

const encoder = new TextEncoder();
// Keep a leading U+FEFF: a file name may start with one, and the default decoder would drop it.
const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

class Unsupported extends Error {}
class OutputAllocation extends Error {
  readonly error: unknown;
  constructor(error: unknown) { super('output allocation'); this.error = error; }
}

// A growing buffer the request is written into, little endian.
class Writer {
  buf = new Uint8Array(2048);
  view = new DataView(this.buf.buffer);
  pos = 0;
  private room(n: number): void {
    if (this.pos + n <= this.buf.length) return;
    // A request this large is declined anyway, so stop before growing the buffer to hold it.
    if (this.pos + n > 3 * RUST_MAX_SEND_BYTES + 4096) throw new Unsupported();
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  u8(n: number): void { this.room(1); this.buf[this.pos++] = n; }
  u32(n: number): void { this.room(4); this.view.setUint32(this.pos, n, true); this.pos += 4; }
  f64(n: number): void {
    if (typeof n !== 'number') throw new Unsupported();
    this.room(8); this.view.setFloat64(this.pos, n, true); this.pos += 8;
  }
  str(s: unknown): void {
    if (typeof s !== 'string') throw new Unsupported();
    // A string is at most 3 UTF-8 bytes a code unit. encodeInto writes U+FFFD for a lone surrogate.
    this.room(4 + s.length * 3);
    const { written } = encoder.encodeInto(s, this.buf.subarray(this.pos + 4));
    this.view.setUint32(this.pos, written, true);
    this.pos += 4 + written;
  }
  opt(s: unknown): void {
    if (s === undefined) { this.u8(0); return; }
    this.u8(1);
    this.str(s);
  }
  addr(a: MimeAddress): void {
    if (typeof a !== 'object' || a === null) throw new Unsupported();
    this.opt(a.name);
    this.str(a.email);
  }
  addrs(list: readonly MimeAddress[]): void {
    if (!Array.isArray(list)) throw new Unsupported();
    this.u32(list.length);
    for (const a of list) this.addr(a);
  }
}

function encode(request: RustRequest): Writer {
  const w = new Writer();
  w.u8(request.mode);
  w.u8(request.clean ? 1 : 0);
  w.f64(request.version);
  for (const limit of [LIMITS.outboundMessageBytes, LIMITS.recipientsPerMessage, LIMITS.attachmentsPerMessage,
    LIMITS.headerValueBytes, LIMITS.subjectBytes, LIMITS.displayNameBytes, LIMITS.addressBytes]) w.f64(limit);
  w.f64(request.dateAt);
  w.opt(request.sendId);
  w.opt(request.messageId);
  w.opt(request.boundary);
  w.addr(request.from);
  w.addrs(request.to);
  w.addrs(request.cc);
  w.addrs(request.bcc);
  w.addrs(request.replyTo);
  w.str(request.subject);
  w.str(request.text);
  w.opt(request.html);
  w.opt(request.inReplyTo);
  w.opt(request.references);
  const attachments = request.attachments;
  if (!Array.isArray(attachments)) throw new Unsupported();
  w.u32(attachments.length);
  for (const a of attachments) {
    w.str(a.name);
    w.str(a.type);
    w.f64(a.size);
  }
  return w;
}

/** The bytes of a request, for a test that feeds the module's ABI directly. */
export function encodeRequest(request: RustRequest): Uint8Array {
  const w = encode(request);
  return w.buf.slice(0, w.pos);
}

class Reader {
  pos = 0;
  readonly bytes: Uint8Array;
  readonly view: DataView;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  u8(): number { return this.bytes[this.pos++]; }
  u32(): number { const n = this.view.getUint32(this.pos, true); this.pos += 4; return n; }
  f64(): number { const n = this.view.getFloat64(this.pos, true); this.pos += 8; return n; }
  str(): string {
    const n = this.u32();
    const s = decoder.decode(this.bytes.subarray(this.pos, this.pos + n));
    this.pos += n;
    return s;
  }
  opt(): string | undefined { return this.u8() ? this.str() : undefined; }
}

const STATUS_OK = 0;
const STATUS_MIME_ERROR = 1;
const STATUS_INVARIANT = 2;

/** `base64Size` of send-mime.ts. */
export function base64Size(length: number): number {
  return Math.ceil(length / 3) * 4 + Math.max(1, Math.ceil(length / 57)) * 2;
}

function decode(rust: RustExports, request: RustRequest): RustOutcome | undefined {
  const reader = new Reader(new Uint8Array(rust.memory.buffer, rust.rmp_plan_ptr(), rust.rmp_plan_len()));
  const status = reader.u8();
  if (status === STATUS_MIME_ERROR) {
    const code = reader.str();
    const field = reader.u8() ? { field: reader.str(), code: reader.str() } : undefined;
    const limit = reader.u8() ? reader.f64() : undefined;
    return { failure: { kind: 'mime', code, ...(field && { field }), ...(limit !== undefined && { limit }) } };
  }
  if (status === STATUS_INVARIANT) return { failure: { kind: 'invariant', message: reader.str() } };
  if (status !== STATUS_OK) return undefined;
  const encodedSize = reader.f64();
  const inReplyTo = reader.opt();
  const references = reader.opt();
  const files = Array.from({ length: reader.u32() }, () => ({ name: reader.str(), type: reader.str() }));
  const parts = Array.from({ length: reader.u32() }, () => ({ at: reader.u32(), index: reader.u32(), size: reader.f64() }));
  const literalLength = reader.u32();
  const plan: RustPlan = {
    encodedSize, files, holes: [],
    ...(inReplyTo !== undefined && { inReplyTo }), ...(references !== undefined && { references }),
  };
  if (request.mode !== 1) return { plan };
  // The skeleton goes straight into the output, leaving a hole for each attachment.
  const literal = reader.bytes.subarray(reader.pos, reader.pos + literalLength);
  let out: Uint8Array<ArrayBuffer>;
  try {
    out = new Uint8Array(encodedSize);
  } catch (error) {
    // The TypeScript throws this too, from the same call; it is not a trap in the module.
    throw new OutputAllocation(error);
  }
  let from = 0;
  let to = 0;
  for (const part of parts) {
    out.set(literal.subarray(from, part.at), to);
    to += part.at - from;
    from = part.at;
    plan.holes.push({ at: to, index: part.index, size: part.size });
    to += base64Size(part.size);
  }
  out.set(literal.subarray(from), to);
  plan.out = out;
  return { plan };
}

/** True while MAIL_RUST_SEND_MIME is on and the module can answer. */
export const rustSendMimeEnabled = (): boolean => rustSendMimeModule() !== null;

/**
 * Plans a message in Rust. `make` builds the request lazily so the TypeScript pays nothing when
 * the flag is off. Undefined means the caller runs the TypeScript: the flag is off, the module is
 * unusable, the input is not what the Rust encodes, or the module trapped.
 */
export function rustMimePlan(make: () => RustRequest): RustOutcome | undefined {
  const rust = rustSendMimeModule();
  if (!rust) return undefined;
  let request: RustRequest;
  let writer: Writer;
  try {
    request = make();
    // A string is at least one UTF-8 byte a code unit, so this cheap check cannot refuse less than the real one.
    if (request.text.length + (request.html?.length ?? 0) > RUST_MAX_SEND_BYTES) return undefined;
    writer = encode(request);
    if (writer.pos > RUST_MAX_SEND_BYTES) return undefined;
  } catch {
    // An input the TypeScript would also have to look at (or reject itself): it runs.
    return undefined;
  }
  try {
    const length = writer.pos;
    const ptr = rust.rmp_alloc8(length);
    try {
      new Uint8Array(rust.memory.buffer, ptr, length).set(writer.buf.subarray(0, length));
      rust.rmp_mime_plan(ptr, length);
    } finally {
      rust.rmp_free8(ptr, length);
    }
    const outcome = decode(rust, request);
    rust.rmp_release();
    if (outcome) rustStats.mimeCalls++;
    return outcome;
  } catch (error) {
    if (error instanceof OutputAllocation) {
      rust.rmp_release();
      throw error.error;
    }
    retireRust();
    return undefined;
  }
}

/**
 * Writes `source` as 76-column base64 lines at `at` in `out` and returns where it ended, or
 * undefined when the module cannot be used and the caller writes it itself.
 */
export function rustWriteBase64(source: Uint8Array, out: Uint8Array, at: number): number | undefined {
  // Only a Uint8Array (or a Buffer) is copied byte for byte; another view takes the TypeScript's own reading.
  if (!(source instanceof Uint8Array)) return undefined;
  const rust = rustSendMimeModule();
  if (!rust) return undefined;
  try {
    const size = Math.max(1, Math.min(source.length, CHUNK_BYTES));
    const ptr = rust.rmp_alloc8(size);
    try {
      let offset = at;
      for (let i = 0; ;) {
        const end = Math.min(i + CHUNK_BYTES, source.length);
        new Uint8Array(rust.memory.buffer, ptr, end - i).set(source.subarray(i, end));
        rust.rmp_mime_base64(ptr, end - i);
        const encoded = new Uint8Array(rust.memory.buffer, rust.rmp_chunk_ptr(), rust.rmp_chunk_len());
        out.set(encoded, offset);
        offset += encoded.length;
        i = end;
        if (i >= source.length) return offset;
      }
    } finally {
      rust.rmp_free8(ptr, size);
    }
  } catch {
    retireRust();
    return undefined;
  }
}
