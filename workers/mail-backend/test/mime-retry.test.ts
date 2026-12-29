import assert from 'node:assert/strict';
import { test } from 'node:test';
import PostalMime from 'postal-mime';
import { boundedMime } from '../src/bounded-mime.ts';

test('a mixed message keeps its encoded inline forward when flowed HTML decodes to empty', async () => {
  const part = (type: string, text: string) =>
    `--b\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(text).toString('base64')}\r\n`;
  const raw = Buffer.from(
    'Content-Type: multipart/mixed; boundary=b\r\n\r\n' +
    part('text/plain', 'Intro') +
    part('text/html', 'Middle') +
    part('text/html; format=flowed; delsp=yes', ' \r\n') +
    part('text/html', 'Outro') +
    part('message/rfc822', 'Subject: f\r\n\r\nF') +
    '--b--\r\n'
  );
  // The pool fits both nonempty HTML parts and the forward if Intro streams.
  const expected = await PostalMime.parse(raw);
  const { text, html } = await boundedMime(raw, { textPool: 296 });
  assert.equal(Array.from(text.chunks()).join(''), expected.text);
  assert.equal(Array.from(html.chunks()).join(''), expected.html);
});
