import { packFields, putUnits, RUST_MAX_UNITS, takeResult, unpackFields, withRust, type Exports } from './rust-content.ts';
import type { ContentRef } from './sanitise.ts';
import { measureHtml } from './urls.ts';

// Wasm memory never shrinks, so these keep the module's peak small. A larger value stays on the TypeScript path.
export const sanitiseLimits = {
  maxUnits: RUST_MAX_UNITS,
  maxFillUnits: 3 * 1024 * 1024,
};

const FLAG_REMOTE_IMAGES = 1;
const FLAG_PHISHING = 2;

type PointerCall = (ptr: number, units: number, ...rest: number[]) => unknown;

function call(rust: Exports, name: string, input: string, ...numbers: number[]): string {
  const { ptr, units } = putUnits(rust, input);
  try {
    (rust[name] as PointerCall)(ptr, units, ...numbers);
  } finally {
    rust.rmc_free(ptr, units);
  }
  return takeResult(rust);
}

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

export function rustSanitisePlainText(text: string): string | undefined {
  if (text.length > sanitiseLimits.maxUnits) return undefined;
  return withRust(rust => call(rust, 'rmc_sanitise_plain_text', text));
}

function boundedResult(result: string): string | null | undefined {
  const fields = fieldsOf(result, 2);
  if (fields[0] === '\u0000') return fields[1];
  if (fields[0] === '\u0001') return null;
  return undefined;
}

export function rustBoundedPlainText(text: string, maxBytes: number): string | null | undefined {
  if (text.length > sanitiseLimits.maxUnits) return undefined;
  return withRust(rust => boundedResult(call(rust, 'rmc_bounded_plain_text', text, maxBytes)));
}

export function rustBoundedPlainTextPieces(pieces: readonly string[], maxBytes: number): string | null | undefined {
  let total = 0;
  for (const piece of pieces) {
    if (typeof piece !== 'string') return undefined;
    total += piece.length + 2;
    if (total > sanitiseLimits.maxUnits) return undefined;
  }
  return withRust(rust => boundedResult(call(rust, 'rmc_bounded_plain_text_pieces', packFields(pieces), maxBytes)));
}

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
