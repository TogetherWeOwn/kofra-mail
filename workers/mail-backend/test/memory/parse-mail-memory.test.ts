import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { runChild } from '../fixtures/child-tests.ts';

// Each case runs in its own process with --expose-gc; the child fails above
// 64 MiB. `replayed` is how many attachments each case must decode again,
// digest and stream on the index path, so a case cannot pass by no longer
// exercising the store. `view` is what the viewing path must do: render the
// body and read each part as a download does (`viewed`), refusing nothing.
type View = { viewed: number; refused: string[] };
const views = (viewed: number): View => ({ viewed, refused: [] });
const cases: Record<string, { description: string; replayed?: number; view?: View }> = {
  'one-attachment': { description: 'a 25 MiB message with one base64 attachment', replayed: 1, view: views(1) },
  'eight-attachments': { description: 'a 25 MiB message with eight base64 attachments', replayed: 8 },
  'unwrapped-base64': { description: 'a 25 MiB message with one base64 attachment on a single line', replayed: 1 },
  '8bit-long-lines': { description: 'a 25 MiB message with an 8-bit attachment in 1 MB lines', replayed: 1, view: views(1) },
  'qp-long-lines': { description: 'a 25 MiB message with a quoted-printable attachment in 1 MB lines', replayed: 1 },
  'qp-body': { description: 'a message with a 1 MiB non-ASCII quoted-printable body', replayed: 0 },
  // M3-14b: shapes PostalMime held whole.
  'plain-text-body': { description: 'a 25 MiB plain-text body', replayed: 0, view: views(0) },
  'inline-forward': { description: 'a 25 MiB inline message/rfc822 holding a large attachment', replayed: 1, view: views(1) },
  'header-heavy': { description: 'a 25 MiB message with 1,700 recipients and 20 inline Exchange forwards', replayed: 1, view: views(1) },
  calendar: { description: 'a 25 MiB ASCII calendar attachment', replayed: 1, view: views(1) },
  'qp-escape-dense-lines': { description: 'a 25 MiB quoted-printable attachment in escape-dense 1 MB lines', replayed: 1, view: views(1) },
  'qp-single-line': { description: 'a quoted-printable attachment on one 23 MB line', replayed: 1, view: views(1) },
  // The text conversions: textToHtml of a large text part, htmlToText of a large HTML part.
  'text-beside-html': { description: 'a 25 MiB message with 5 MiB of plain text beside an HTML part', replayed: 1, view: views(1) },
  'html-beside-plain': { description: 'a 25 MiB message with HTML beside a plain part, at the size decoded whole for htmlToText', replayed: 1, view: views(1) },
  'html-beside-plain-non-ascii': { description: 'the same with a non-ASCII character in every line (a two-byte string)', replayed: 1, view: views(1) },
  // Review round 4: what the conversions expand, at the largest size decoded whole.
  'html-hr-dense': { description: 'a 25 MiB message with <hr>-dense HTML beside a plain part', replayed: 1, view: views(1) },
  'html-hr-dense-non-ascii': { description: 'the same, a two-byte string', replayed: 1, view: views(1) },
  'html-hr-dense-3mib': { description: 'a 3 MiB message with <hr>-dense HTML beside a plain part', replayed: 1, view: views(1) },
  'html-hr-dense-non-ascii-3mib': { description: 'the same, a two-byte string', replayed: 1, view: views(1) },
  'html-lt-dense': { description: 'a 25 MiB message with <>-dense HTML beside a plain part', replayed: 1, view: views(1) },
  'html-lt-dense-non-ascii': { description: 'the same, a two-byte string', replayed: 1, view: views(1) },
  'html-lt-dense-3mib': { description: 'a 3 MiB message with <>-dense HTML beside a plain part', replayed: 1, view: views(1) },
  'html-lt-dense-non-ascii-3mib': { description: 'the same, a two-byte string', replayed: 1, view: views(1) },
  // Review round 5: the '<hr' charge in two-byte strings, through inline tags and in UTF-16LE (base64 HTML), and many small plain parts.
  'html-b64-hr': { description: 'a 25 MiB message with <hr>-dense base64 HTML ending in a two-byte character', replayed: 1 },
  'html-b64-hr-6mib': { description: 'the same in a 6 MiB message', replayed: 1, view: views(1) },
  'html-b64-bold-hr': { description: 'a 25 MiB message with <<b>hr>-dense base64 HTML', replayed: 1 },
  'html-b64-bold-hr-6mib': { description: 'the same in a 6 MiB message', replayed: 1 },
  'html-b64-bold-hr-two-byte': { description: 'a 25 MiB message with <<b>hr>-dense base64 HTML ending in a two-byte character', replayed: 1 },
  'html-b64-bold-hr-two-byte-6mib': { description: 'the same in a 6 MiB message', replayed: 1, view: views(1) },
  'html-utf16-hr': { description: 'a 25 MiB message with <hr>-dense UTF-16LE HTML', replayed: 1, view: views(1) },
  'html-utf16-hr-6mib': { description: 'the same in a 6 MiB message', replayed: 1 },
  'html-utf16-hr-two-byte': { description: 'a 25 MiB message with <hr>-dense UTF-16LE HTML ending in a two-byte character', replayed: 1 },
  'html-utf16-hr-two-byte-6mib': { description: 'the same in a 6 MiB message', replayed: 1 },
  'html-b64-paragraph-two-byte': { description: 'a 25 MiB message with ordinary base64 HTML ending in a two-byte character', replayed: 1 },
  'html-b64-paragraph-two-byte-6mib': { description: 'the same in a 6 MiB message', replayed: 1 },
  'plain-parts-newlines': { description: '36 plain parts of 64 KiB of one-character lines beside small HTML', replayed: 0, view: views(0) },
  'plain-parts-escapes': { description: '36 plain parts of 64 KiB of < beside small HTML', replayed: 0, view: views(0) },
  'escape-heavy-text-whole': { description: 'escape-heavy plain text beside an HTML part, decoded whole', replayed: 0 },
  'escape-heavy-text-whole-two-byte': { description: 'the same, a two-byte string', replayed: 0 },
  'newline-dense-text-whole': { description: 'plain text of one-character lines beside an HTML part, decoded whole', replayed: 0 },
  'newline-dense-text-whole-two-byte': { description: 'the same, a two-byte string', replayed: 0 },
  'blank-lines-text-whole': { description: 'plain text of blank lines beside an HTML part, decoded whole', replayed: 0 },
  'blank-lines-text-whole-two-byte': { description: 'the same, a two-byte string', replayed: 0 },
  // Review cases: escape-heavy text for textToHtml, an encoded forward at its bound, concurrent viewers.
  'escape-heavy-text': { description: 'a 4 MiB message with 4 MiB of escape-heavy plain text beside an HTML part', replayed: 0, view: views(0) },
  'encoded-forward': { description: 'a base64 inline message/rfc822 at the largest decoded size parsed', replayed: 1, view: views(1) },
  // HTML read in pieces: a 25 MiB comment, and an image with a 24 MiB data URL.
  'html-comment': { description: 'a 25 MiB HTML body that is one long comment', replayed: 0, view: views(0) },
  'html-data-url': { description: 'a 25 MiB HTML body with one image data URL', replayed: 0, view: views(0) },
  // Review cases: what the HTML readers on the index path still held whole.
  'html-doctype': { description: 'a 25 MiB HTML body that is one long DOCTYPE', replayed: 0 },
  'html-cdata': { description: 'a 25 MiB HTML body that is one CDATA section', replayed: 0 },
  'html-svg-cdata': { description: 'a 25 MiB HTML body that is one CDATA section in SVG, read as text', replayed: 0 },
  'html-tag-whitespace': { description: 'a 25 MiB HTML body with 24 MiB of whitespace inside a tag', replayed: 0 },
  'html-numeric-reference': { description: 'a 25 MiB HTML body that is one numeric character reference', replayed: 0 },
  'html-img-srcset': { description: 'a 25 MiB HTML body with one image srcset data URL', replayed: 0 },
  'html-div-srcset': { description: 'a 25 MiB HTML body with a srcset data URL on a div', replayed: 0 },
  'html-tag-name': { description: 'an 18 MiB single-line base64 HTML body that is one tag name', replayed: 0 },
  'html-attribute-name': { description: 'an 18 MiB single-line base64 HTML body that is one attribute name', replayed: 0 },
  'html-declaration-name': { description: 'an 18 MiB single-line base64 HTML body that is one declaration', replayed: 0 },
  'nested-forwards': { description: 'a 2.4 MiB message with inline forwards three deep around HTML at its htmlToText limit', replayed: 0, view: views(0) },
  'html-short-attributes': { description: 'a 25 MiB HTML body with 3.9 million short attribute names on one tag', replayed: 0 },
  'html-long-attributes': { description: 'a 25 MiB HTML body with 436 distinct 60,000-character attribute names on one tag', replayed: 0 },
  'html-unclosed-long-tags': { description: 'a 25 MiB HTML body of unclosed tags with 60,000-character names', replayed: 0 },
  'html-nested-tags': { description: 'a 25 MiB HTML body of 8.7 million nested <b> tags', replayed: 0 },
  'concurrent-2': { description: 'two 12.5 MiB messages viewed at once', view: views(2) },
  'concurrent-3': { description: 'three 8.3 MiB messages viewed at once', view: views(3) },
};

type Report = { path?: string; replayed?: number; viewed?: number; refused?: string[] };

async function run(kind: string, view: boolean): Promise<{ output: string; report: Report }> {
  const file = fileURLToPath(new URL('../fixtures/parse-mail-memory.ts', import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const { code, signal, output } = await runChild(['--expose-gc', file, kind, ...view ? ['--view'] : []], { env, timeoutMs: 300_000 });
  assert.equal(code, 0, signal ? `Memory child stopped on ${signal}\n${output}` : output);
  const report = JSON.parse(output.split('\n').find(line => line.includes('"case":')) ?? '{}') as Report;
  return { output: output.trim(), report };
}

// The children run four at a time, one per core of the runner (the job has it
// to itself); each measures only its own process.
describe('parse memory', { concurrency: 4 }, () => {
  for (const [kind, { description, replayed, view }] of Object.entries(cases)) {
    if (replayed !== undefined) test(`indexing and storing ${description} stays within the 64 MiB budget`, async t => {
      const { output, report } = await run(kind, false);
      t.diagnostic(output);
      assert.equal(report.path, 'index');
      assert.equal(report.replayed, replayed, `${kind}: attachments decoded again, digested and streamed`);
    });
    if (!view) continue;
    test(`viewing ${description} stays within the 64 MiB budget`, async t => {
      const { output, report } = await run(kind, true);
      t.diagnostic(output);
      assert.equal(report.path, 'view');
      assert.deepEqual({ viewed: report.viewed, refused: report.refused }, view, `${kind}: attachments read and refusals`);
    });
  }
});
