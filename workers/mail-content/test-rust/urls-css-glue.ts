// Test-only wrappers that call the Rust exports of urls.rs and css.rs, so the differential tests can
// compare them with the TypeScript. The sanitiser calls these functions inside Rust and needs none.
import { callText, putUnits, takeResult, unpackFields, withRust, type Exports } from '../src/rust-content.ts';
import type { CssPart } from '../src/css.ts';
import type { HtmlEscape } from '../src/urls.ts';

const ESCAPE_MODES: readonly HtmlEscape[] = ['text', 'attribute', 'encodedAttribute', 'rewriterText'];

/** Runs `fn` against the module; a trap or a missing module is a test failure, never a silent fallback. */
function run<T>(fn: (rust: Exports) => T): T {
  const value = withRust(fn);
  if (value === undefined) throw new Error('the Rust module trapped or is not installed');
  return value;
}

function withInput<T>(rust: Exports, input: string, call: (ptr: number, units: number) => T): T {
  const { ptr, units } = putUnits(rust, input);
  try {
    return call(ptr, units);
  } finally {
    rust.rmc_free(ptr, units);
  }
}

const flag = (name: string) => (input: string): boolean => run(rust => withInput(rust, input, (ptr, units) => (rust[name] as (p: number, u: number) => number)(ptr, units) === 1));

const optional = (name: string) => (input: string): string | undefined => {
  const result = run(rust => callText(rust, name, input));
  return result === '' ? undefined : result.slice(1);
};

export const rustUrls = {
  decodeAttribute: optional('rmc_url_decode_attribute'),
  getContentId: optional('rmc_url_get_content_id'),
  trimUrl: (input: string): string => run(rust => callText(rust, 'rmc_url_trim', input)),
  cssUrl: (input: string): string => run(rust => callText(rust, 'rmc_url_css_url', input)),
  isWebUrl: flag('rmc_url_is_web_url'),
  isRemoteImageUrl: flag('rmc_url_is_remote_image_url'),
  isAnchorUrl: flag('rmc_url_is_anchor_url'),
  isDataImage: flag('rmc_url_is_data_image'),
  escapeHtml(input: string, mode: HtmlEscape): string {
    return run(rust => withInput(rust, input, (ptr, units) => {
      (rust.rmc_url_escape_html as (p: number, u: number, m: number) => void)(ptr, units, ESCAPE_MODES.indexOf(mode));
      return takeResult(rust);
    }));
  },
  measureHtml(input: string, limit: number, mode?: HtmlEscape): number | null {
    const code = mode === undefined ? 99 : ESCAPE_MODES.indexOf(mode);
    const size = run(rust => withInput(rust, input, (ptr, units) =>
      (rust.rmc_url_measure_html as (p: number, u: number, l: number, m: number) => number)(ptr, units, limit, code)));
    return size < 0 ? null : size;
  },
};

export function rustSanitiseCss(input: string, inline: boolean): CssPart[] {
  const fields = unpackFields(run(rust => withInput(rust, input, (ptr, units) => {
    (rust.rmc_css_sanitise as (p: number, u: number, i: number) => void)(ptr, units, inline ? 1 : 0);
    return takeResult(rust);
  })));
  if (!fields) throw new Error('truncated css result');
  return fields.map(field => (field.charCodeAt(0) === 1 ? { url: field.slice(1) } : field.slice(1)));
}
