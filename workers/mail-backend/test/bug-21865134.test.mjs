import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Use the copy of Miniflare 4 installed for mail-content. The offline checkout
// also lacks ulid and htmlparser2. Give the plain-text fixture unique IDs and
// fail if the worker ever tries to parse HTML.
const fixtureBuild = `
  import { build as bundle } from '${import.meta.resolve('esbuild')}';
  export const build = options => bundle({ ...options, alias: {
    ulid: 'data:text/javascript,let n = 0; export const ulid = () => String(++n).padStart(26, "0")',
    htmlparser2: 'data:text/javascript,export class Parser { constructor() { throw Error("Unexpected HTML") } }',
  } });
`;
const fixtures = new URL('./fixtures/', import.meta.url).href;
const mailContent = new URL('../../mail-content/package.json', import.meta.url).href;
const hooks = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.startsWith(fixtures)) {
      if (name === 'miniflare') return next(name, { ...context, parentURL: mailContent });
      if (name === 'esbuild') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fixtureBuild) };
    }
    return next(name, context);
  },
});
const { startMailSendFixture, MB, WS, MINUTE } = await import('./fixtures/mail-send.ts');
hooks.deregister();
process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false';

async function alertsAfterFiveExpiries(t, pausePoint) {
  const h = await startMailSendFixture();
  t.after(() => h.close());
  const mail = h.as('member');
  const { mailbox } = await mail.getSession();
  const draft = await mail.createDraft({
    from: mailbox.primaryAddress, to: [{ email: 'friend@example.net' }], cc: [], bcc: [],
    subject: 'Lease expiry test', body: 'Hello', attachments: [],
  }, { idempotencyKey: 'draft-stall' });
  const send = await mail.sendDraft(draft.id, { idempotencyKey: 'send-stall', ifMatch: draft.revision });
  await h.advance(10_000); // Release after the undo window.

  const drain = () => h.consumer('drain', WS, MB);
  for (let attempt = 1; attempt <= 5; attempt++) {
    await h.consumer('crashAt', 'before:reserve');
    const outcomes = await drain();
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].crashed, true);
    assert.equal(outcomes[0].outcome.fence.attempt, attempt);
    await h.advance(5 * MINUTE + 30_000); // Lease plus clock skew.
    await h.sends.driveIdle();
    await h.backendCron();
    if (attempt < 5) assert.deepEqual(h.alerts, []);
  }

  await h.consumer('pauseAt', pausePoint);
  const retry = drain();
  const paused = await Promise.race([
    h.consumer('pausedAt', pausePoint).then(() => true),
    retry.then(() => false),
  ]);
  assert.ok(paused, `Retry ended without reaching ${pausePoint}`);
  try {
    await h.advance(MINUTE);
    await h.backendCron();
  } finally {
    await h.consumer('resumeAt', pausePoint);
  }
  assert.deepEqual((await retry).map(result => result.step), ['recorded']);
  assert.equal((await mail.getSend(send.id)).state, 'sent');
  await h.advance(MINUTE);
  await h.backendCron();
  return h.alerts.map(({ body }) => JSON.parse(body).source);
}

test('the operator gets one stall alert when the alert check runs before Mark', async t => {
  const actual = await alertsAfterFiveExpiries(t, 'before:markSend');
  assert.deepEqual(actual, ['mail:send_stalled']);
});

test('bug 21865134: the operator gets one alert for five expired leases even if Mark runs before the alert check', async t => {
  const actual = await alertsAfterFiveExpiries(t, 'after:markSend');
  const expected = ['mail:send_stalled'];
  assert.deepEqual(actual, expected, "bug 21865134");
});
