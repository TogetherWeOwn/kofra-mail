import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSignedRuntime } from '../../mail-content/test/signed-runtime.ts';
import { sha256 } from '../src/bytes.ts';

function message(middlePart) {
  function part(type, text) {
    // Two blank lines occupy the same four wire bytes as the base64 soft break.
    const encoded = Buffer.from(text).toString('base64').match(/.{1,76}/g)?.join('\r\n') ?? '\r\n\r\n';
    return `--b\r\nContent-Type: text/${type}\r\nContent-Transfer-Encoding: base64\r\n\r\n${encoded}\r\n`;
  }

  return new TextEncoder().encode(
    'From: sender@example.test\r\nTo: reader@example.test\r\nSubject: Example\r\nMIME-Version: 1.0\r\n' +
    'Content-Type: multipart/mixed; boundary=b\r\n\r\n' +
    part('plain', 'Intro') +
    // The comment leaves exactly enough of the 45 MiB budget for both nonempty HTML parts.
    part('html', `Middle<!--${'x'.repeat(2_436_188)}-->`) +
    part('html; format=flowed; delsp=yes', middlePart) +
    part('html', 'Outro') +
    '--b--\r\n'
  );
}

async function openMessage(t, middlePart) {
  const raw = message(middlePart);
  const rawKey = `raw/${await sha256(raw)}/01Z00000000000000000000000`;
  const worker = await createSignedRuntime({
    appOrigin: 'https://mail.example',
    contentOrigin: 'https://content.example',
    object: key => key === rawKey ? raw : undefined,
    remote: () => assert.fail('Unexpected remote image'),
  });
  t.after(() => worker.dispose());
  const id = '01KBN8ZJ7G0000000000000000';
  assert.equal((await worker.record(id, rawKey, [], 'none')).status, 200);
  const { url } = await worker.bodyUrl(id, false);
  const response = await worker.fetch(new URL(url).pathname);
  const html = await response.text();
  if (response.status === 404) {
    const reports = await worker.fetch('/__refusals');
    assert.deepEqual(await reports.json(), [['alpha', 'a', 'user-a', id, 'html_to_text']]);
    return { status: response.status, body: html };
  }
  return { status: response.status, body: html.match(/<body>(.*)<\/body>/s)?.[1] ?? html };
}

const expected = { status: 200, body: '<div>Intro</div>\nMiddle\n\nOutro' };

test('the viewer displays a mixed message with an empty HTML part at the conversion limit', async t => {
  assert.deepEqual(await openMessage(t, ''), expected);
});

test('bug 413298e3: the viewer displays the same message when a flowed HTML part decodes to empty', async t => {
  const actual = await openMessage(t, ' \r\n');
  assert.deepEqual(actual, expected, "bug 413298e3");
});
