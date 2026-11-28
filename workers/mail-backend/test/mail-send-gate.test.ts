import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEND, startMailSendFixture } from './fixtures/mail-send.ts';

test('send-off acknowledges a dispatch without sending; the mailbox timer re-drives it after enablement', async () => {
  const h = await startMailSendFixture();
  try {
    const mail = h.as('member');
    const { mailbox } = await mail.getSession();
    assert.ok(mailbox);
    const draft = await mail.createDraft({ from: mailbox.primaryAddress, to: [{ email: 'recipient@example.net' }],
      cc: [], bcc: [], subject: 'Fixture', body: 'Fixture body', attachments: [] }, { idempotencyKey: 'draft-gate' });
    const { id } = await mail.sendDraft(draft.id, { ifMatch: draft.revision, idempotencyKey: 'send-gate' });
    await h.advance(10_000);
    const initial = (await h.sends.queue()).filter(message => message.sendId === id);
    assert.equal(initial.length, 1);
    assert.deepEqual(await h.batch(SEND, initial[0], 'off'), ['ack']);
    assert.equal(h.providerCalls(), 0, 'the disabled worker leaves the draft unsent');
    const queued = await h.sendState(id);
    assert.equal(queued.row?.state, 'queued');
    assert.equal(queued.drive.length, 1);
    await h.advance(queued.drive[0] - await h.sends.now());
    await h.sends.driveIdle();
    const retried = (await h.sends.queue()).filter(message => message.sendId === id);
    assert.equal(retried.length, 2, 'the timer emitted another dispatch');
    assert.deepEqual(retried[1], initial[0], 'the same send is retried');
    assert.deepEqual(await h.batch(SEND, retried[1], 'on'), ['ack']);
    assert.equal(h.providerCalls(), 1);
    assert.equal((await mail.getSend(id)).state, 'sent');
  } finally { await h.close(); }
});
