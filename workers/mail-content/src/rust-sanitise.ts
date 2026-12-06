// The Rust sanitiser (crates/riaklo-mail-content/src/sanitise.rs), called from sanitise.ts only while
// MAIL_RUST_CONTENT is 'on'. Every function here returns undefined when the module is not in use
// (flag off, no module, too large an input, a trap), and the caller then runs the TypeScript it has
// always run. Nothing here changes what the sanitiser returns; sanitise.ts keeps the result shape.
import { packFields, putUnits, RUST_MAX_UNITS, takeResult, unpackFields, withRust, type Exports } from './rust-content.ts';
import type { ContentRef } from './sanitise.ts'; // a type, so there is no import cycle at run time
import { measureHtml } from './urls.ts';

// Wasm memory never shrinks, so these keep the module's peak small. A larger value stays on the TypeScript path.
// The sanitiser holds the input as UTF-16 and UTF-8, the first pass's copy, and an output that can be six
// times the input. test-rust/memory.test.ts holds the module to RUST_MAX_MEMORY_BYTES at both caps.
export const sanitiseLimits = {
  /** Longest HTML (or plain text) input, in UTF-16 code units. */
  maxUnits: RUST_MAX_UNITS,
  /** Longest sanitised page plus its minted URLs, in UTF-16 code units, that `fillRefs` takes. */
  maxFillUnits: 3 * 1024 * 1024,
};

const FLAG_REMOTE_IMAGES = 1;
const FLAG_PHISHING = 2;

type PointerCall = (ptr: number, units: number, ...rest: number[]) => unknown;

// Copies `input` into the module, calls `name(ptr, units, ...numbers)` and reads what it published.
function call(rust: Exports, name: string, input: string, ...numbers: number[]): string {
  const { ptr, units } = putUnits(rust, input);
  try {
    (rust[name] as PointerCall)(ptr, units, ...numbers);
  } finally {
    rust.rmc_free(ptr, units);
  }
  return takeResult(rust);
}

// A module that answers in a shape this file does not know is as unusable as one that traps.
function fieldsOf(result: string, atLeast: number): string[] {
  const fields = unpackFields(result);
  if (!fields || fields.length < atLeast) throw new Error('unexpected result from the Rust content module');
  return fields;
}

export interface RustSanitised {
  html: string;
  refs: ContentRef[];
  unsafe?: 'ambiguous_markup' | 'output_too_large';
}

/** `sanitise` for a string input. */
export function rustSanitise(html: string, ri: boolean, verdict: string | undefined): RustSanitised | undefined {
  if (html.length > sanitiseLimits.maxUnits) return undefined;
  return withRust(rust => {
    const flags = (ri ? FLAG_REMOTE_IMAGES : 0) | (verdict === 'phishing' ? FLAG_PHISHING : 0);
    const fields = fieldsOf(call(rust, 'rmc_sanitise', html, flags), 2);
    const status = fields[0];
    if (status === '\u0001') return { html: fields[1], refs: [], unsafe: 'ambiguous_markup' as const };
    if (status === '\u0002') return { html: fields[1], refs: [], unsafe: 'output_too_large' as const };
    if (status !== '\u0000' || fields.length % 2 !== 0) throw new Error('unexpected status from the Rust content module');
    const refs: ContentRef[] = [];
    for (let i = 2; i < fields.length; i += 2) {
      if (fields[i] === '\u0000') refs.push({ kind: 'cid', contentId: fields[i + 1] });
      else if (fields[i] === '\u0001') refs.push({ kind: 'img', url: fields[i + 1] });
      else throw new Error('unexpected reference from the Rust content module');
    }
    return { html: fields[1], refs };
  });
}

/** `sanitisePlainText(text).html`. */
export function rustSanitisePlainText(text: string): string | undefined {
  if (text.length > sanitiseLimits.maxUnits) return undefined;
  return withRust(rust => call(rust, 'rmc_sanitise_plain_text', text));
}

// A packed `[status, html]` as `boundedPlainText` returns it: the page, or null; undefined for a framing error.
function boundedResult(result: string): string | null | undefined {
  const fields = fieldsOf(result, 2);
  if (fields[0] === '\u0000') return fields[1];
  if (fields[0] === '\u0001') return null;
  return undefined;
}

/** `boundedPlainText(text, maxBytes)` for a string: the page, null if it is too large, undefined to run the TypeScript. */
export function rustBoundedPlainText(text: string, maxBytes: number): string | null | undefined {
  if (text.length > sanitiseLimits.maxUnits) return undefined;
  return withRust(rust => boundedResult(call(rust, 'rmc_bounded_plain_text', text, maxBytes)));
}

/** `boundedPlainText(pieces, maxBytes)` for pieces already in hand. */
export function rustBoundedPlainTextPieces(pieces: readonly string[], maxBytes: number): string | null | undefined {
  let total = 0;
  for (const piece of pieces) {
    if (typeof piece !== 'string') return undefined;
    total += piece.length + 2;
    if (total > sanitiseLimits.maxUnits) return undefined;
  }
  return withRust(rust => boundedResult(call(rust, 'rmc_bounded_plain_text_pieces', packFields(pieces), maxBytes)));
}

/**
 * `measureHtml(piece, left, 'text')` for a text read piece by piece, so the caller stops at the piece the
 * TypeScript stops at. Always answers: the Rust module when it can, the TypeScript otherwise.
 */
export function measureTextPiece(piece: string, left: number): number | null {
  const size = piece.length > sanitiseLimits.maxUnits ? undefined : withRust(rust => {
    const { ptr, units } = putUnits(rust, piece);
    try {
      return (rust.rmc_measure_text as (ptr: number, units: number, limit: number) => number)(ptr, units, left);
    } finally {
      rust.rmc_free(ptr, units);
    }
  });
  if (size === undefined) return measureHtml(piece, left, 'text');
  return size < 0 ? null : size;
}

/** `fillRefs` with the minted URLs already in hand (`urls[i]` for reference `i`; a falsy URL is a missing one). */
export function rustFillRefs(html: string, urls: readonly (string | null | undefined)[], maxBytes: number | undefined): string | null | undefined {
  let total = html.length;
  const fields = [html];
  for (const url of urls) {
    if (!url) { fields.push(''); continue; }
    if (typeof url !== 'string') return undefined;
    total += url.length + 2;
    fields.push(url);
  }
  if (total > sanitiseLimits.maxFillUnits) return undefined;
  // The page can be far larger than what goes in (a repeated reference fills to its whole URL each time), so the
  // module is told how long a page it may build and answers status 3 for a longer one: the TypeScript fills that.
  const max = sanitiseLimits.maxFillUnits;
  return withRust(rust => {
    if (maxBytes === undefined) {
      const result = fieldsOf(call(rust, 'rmc_fill_refs', packFields(fields), max), 2);
      if (result[0] === '\u0003') return undefined;
      if (result[0] !== '\u0000') throw new Error('unexpected status from the Rust content module');
      return result[1];
    }
    return boundedResult(call(rust, 'rmc_fill_refs_bounded', packFields(fields), maxBytes, max));
  });
}
