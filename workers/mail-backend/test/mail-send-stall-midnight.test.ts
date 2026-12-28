import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClaimAnswer } from '../src/mailbox-send-dispatch.ts';
import { DAY, MINUTE, startMailSendFixture } from './fixtures/mail-send.ts';

test('a fifth pre-Mark expiry just before midnight alerts once for its UTC day when checked after midnight', async t => {
  const h = await startMailSendFixture();
  t.after(() => h.close());
  const now = await h.sends.now();
  const midnight = Math.ceil((now + 28 * MINUTE) / DAY) * DAY;
  await h.advance(midnight - 28 * MINUTE - now);
  const mail = h.as('member');
  const { mailbox } = await mail.getSession();
  assert.ok(mailbox);
  const draft = await mail.createDraft({ from: mailbox.primaryAddress, to: [{ email: 'friend@example.net' }], cc: [], bcc: [],
    subject: 'Stalled send', body: 'Hello', attachments: [] }, { idempotencyKey: 'draft-midnight' });
  const send = await mail.sendDraft(draft.id, { idempotencyKey: 'send-midnight', ifMatch: draft.revision });
  await h.advance(10_000);

  const claim = () => h.sendRpc<ClaimAnswer>('claimSend', send.id);
  let retry = await claim();
  for (let i = 0; i < 5; i++) {
    assert.equal(retry.status, 'claimed');
    await h.advance(retry.leaseUntil + 30_000 - await h.sends.now());
    retry = await claim();
  }
  assert.equal(retry.status, 'claimed');
  assert.ok(await h.sends.now() < midnight);
  await h.advance(MINUTE);
  assert.ok(await h.sends.now() >= midnight);
  await h.backendCron();
  assert.deepEqual(await h.sendRpc('markSend', send.id, retry.fence, [0], retry.release), { status: 'ok' });
  await h.advance(MINUTE);
  await h.backendCron();
  assert.deepEqual(h.alerts.map(({ body }) => JSON.parse(body).source), ['mail:send_stalled']);
  assert.equal(JSON.parse(h.alerts[0].body).time, midnight - DAY);
});
