import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { runChild } from '../fixtures/child-tests.ts';

// Each case runs in its own process with --expose-gc; the child fails above
// 64 MiB. `replayed` is how many attachments each case must decode again,
// digest and stream on the index path, so a case cannot pass by no longer
// exercising the store. `view` is what the viewing path must do: read each
// attachment's bytes (`viewed`), or refuse with the listed reasons. Until the
// viewer streams part proofs and bounds the body it renders, it refuses text
// parts over (45 MiB - raw size) / 4, and reading a part over 18.5 MiB or over
// what the raw message and the held text leave of 45 MiB.
type View = { viewed: number; refused: string[] };
const cases: Record<string, { description: string; replayed: number; view?: View }> = {
  'one-attachment': { description: 'a 25 MiB message with one base64 attachment', replayed: 1, view: { viewed: 1, refused: [] } },
  'eight-attachments': { description: 'a 25 MiB message with eight base64 attachments', replayed: 8 },
  'unwrapped-base64': { description: 'a 25 MiB message with one base64 attachment on a single line', replayed: 1 },
  '8bit-long-lines': { description: 'a 25 MiB message with an 8-bit attachment in 1 MB lines', replayed: 1 },
  'qp-long-lines': { description: 'a 25 MiB message with a quoted-printable attachment in 1 MB lines', replayed: 1 },
  'qp-body': { description: 'a message with a 1 MiB non-ASCII quoted-printable body', replayed: 0 },
  // M3-14b: shapes PostalMime held whole.
  'plain-text-body': { description: 'a 25 MiB plain-text body', replayed: 0,
    view: { viewed: 0, refused: ['text_too_large'] } },
  'inline-forward': { description: 'a 25 MiB inline message/rfc822 holding a large attachment', replayed: 1,
    view: { viewed: 1, refused: [] } },
  calendar: { description: 'a 25 MiB ASCII calendar attachment', replayed: 1,
    view: { viewed: 0, refused: ['part_too_large'] } },
  'qp-escape-dense-lines': { description: 'a 25 MiB quoted-printable attachment in escape-dense 1 MB lines', replayed: 1,
    view: { viewed: 1, refused: [] } },
  // The viewer's text budget at its largest: its strings leave no room to open the attachment.
  'text-at-view-budget': { description: 'a 25 MiB message with 5 MiB of plain text beside an HTML part and an attachment', replayed: 1,
    view: { viewed: 0, refused: ['part_too_large'] } },
  'qp-single-line': { description: 'a quoted-printable attachment on one 23 MB line', replayed: 1,
    view: { viewed: 0, refused: ['part_too_large'] } },
};

type Report = { path?: string; replayed?: number; viewed?: number; refused?: string[] };

async function run(kind: string, view: boolean): Promise<{ output: string; report: Report }> {
  const file = fileURLToPath(new URL('../fixtures/parse-mail-memory.ts', import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const { code, signal, output } = await runChild(['--expose-gc', file, kind, ...view ? ['--view'] : []], { env, timeoutMs: 120_000 });
  assert.equal(code, 0, signal ? `Memory child stopped on ${signal}\n${output}` : output);
  const report = JSON.parse(output.split('\n').find(line => line.includes('"case":')) ?? '{}') as Report;
  return { output: output.trim(), report };
}

describe('parse memory', () => {
  for (const [kind, { description, replayed, view }] of Object.entries(cases)) {
    test(`indexing and storing ${description} stays within the 64 MiB budget`, async t => {
      const { output, report } = await run(kind, false);
      t.diagnostic(output);
      assert.equal(report.path, 'index');
      assert.equal(report.replayed, replayed, `${kind}: attachments decoded again, digested and streamed`);
    });
    if (!view) continue;
    test(`viewing ${description} stays within the 64 MiB budget${view.refused.length ? ' by refusing it' : ''}`, async t => {
      const { output, report } = await run(kind, true);
      t.diagnostic(output);
      assert.equal(report.path, 'view');
      assert.deepEqual({ viewed: report.viewed, refused: report.refused }, view, `${kind}: attachments read and refusals`);
    });
  }
});
