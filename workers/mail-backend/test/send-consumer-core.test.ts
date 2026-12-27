import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import type { ProviderResult } from '../src/mailbox-send-dispatch.ts';
import type { QuotaPort } from '../src/mailbox-send-quota.ts';
import type { ConsumerMailbox, ConsumerPorts } from '../src/send-consumer.ts';
import { directorySetup, migrateDirectory, withDirectorySetup } from './fixtures/directory-db.ts';

// The mailbox modules use TypeScript syntax Node does not strip, so the core is bundled as the Worker would be.
const bundled = await build({ entryPoints: [fileURLToPath(new NodeURL('../src/send-consumer.ts', import.meta.url))], bundle: true, format: 'esm',
  platform: 'neutral', write: false });
const { classifySend, dispatchSend, storeSendResult, UNCODED } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as
  typeof import('../src/send-consumer.ts');

const coded = (code: unknown) => Object.assign(new Error('provider error'), { code });

test('the error table: every documented code has its class, and anything else is ambiguous', () => {
  const rejected = (code: string) => classifySend({ ok: false, error: coded(code) });
  assert.deepEqual(rejected('E_DAILY_LIMIT_EXCEEDED'), { kind: 'provider_daily' });
  assert.deepEqual(rejected('E_RATE_LIMIT_EXCEEDED'), { kind: 'try_later' });
  for (const code of ['E_ACCOUNT_SUSPENDED', 'E_SENDER_NOT_VERIFIED', 'E_SENDER_DOMAIN_NOT_AVAILABLE', 'E_SENDER_DOMAIN_NOT_CONFIGURED',
    'E_EMAIL_SENDING_NOT_READY']) assert.deepEqual(rejected(code), { kind: 'outage', code }, code);
  const reasons: Record<string, string> = {
    E_VALIDATION_ERROR: 'rejected', E_RECIPIENT_SUPPRESSED: 'suppressed', E_TOO_MANY_RECIPIENTS: 'too_many_recipients',
    E_TOO_MANY_ATTACHMENTS: 'too_many_attachments', E_CONTENT_TOO_LARGE: 'message_too_large', E_FIELD_MISSING: 'invalid_header',
    E_HEADER_NOT_ALLOWED: 'invalid_header', E_HEADER_USE_API_FIELD: 'invalid_header', E_HEADER_VALUE_INVALID: 'invalid_header',
    E_HEADER_VALUE_TOO_LONG: 'invalid_header', E_HEADER_NAME_INVALID: 'invalid_header', E_HEADERS_TOO_LARGE: 'invalid_header',
    E_HEADERS_TOO_MANY: 'invalid_header',
  };
  for (const [code, reason] of Object.entries(reasons)) assert.deepEqual(rejected(code), { kind: 'rejected', reason }, code);
  assert.deepEqual(rejected('E_INTERNAL_SERVER_ERROR'), { kind: 'ambiguous' }, 'a known ambiguous code raises no unknown-code alert');
  for (const code of ['E_DELIVERY_FAILED', 'E_RECIPIENT_NOT_ALLOWED', 'E_SOMETHING_NEW', 'toString', 'constructor']) {
    assert.deepEqual(rejected(code), { kind: 'ambiguous', code }, code);
  }
  for (const error of [new TypeError('bad argument'), new Error('reset'), coded(42), coded('bad code with spaces'), coded('x'.repeat(65)), null, undefined, 'text']) {
    assert.deepEqual(classifySend({ ok: false, error }), { kind: 'ambiguous', code: UNCODED }, String(error));
  }
});

test('a fulfilled call is accepted, with a null id unless it carries a usable one', () => {
  assert.deepEqual(classifySend({ ok: true, value: { messageId: '<abc@example.net>' } }), { kind: 'accepted', messageId: '<abc@example.net>' });
  for (const value of [undefined, null, {}, 'id', { messageId: 7 }, { messageId: '' }, { messageId: 'line\nbreak' }, { messageId: 'x'.repeat(999) }]) {
    assert.deepEqual(classifySend({ ok: true, value }), { kind: 'accepted', messageId: null }, JSON.stringify(value));
  }
});

test('the fake binding maps only dropped addresses from the claimed recipients to ledger indexes', () => {
  const recipients = [{ idx: 2, email: 'friend+tag@example.net', field: 'to' },
    { idx: 4, email: 'someone@example.net', field: 'cc' }, { idx: 8, email: 'Hidden@Example.net', field: 'bcc' }] as const;
  const value = { messageId: 'id', suppressed_recipients: ['hidden@example.net', 'friend@example.net', 'hidden@example.net', 4, 'other@example.net'] };
  assert.deepEqual(classifySend({ ok: true, value }, recipients), { kind: 'accepted', messageId: 'id', suppressed: [8] });
  const variants = [...recipients, { idx: 9, email: 'hidden@example.net', field: 'to' }] as const;
  assert.deepEqual(classifySend({ ok: true, value }, variants), { kind: 'accepted', messageId: 'id', suppressed: [9] });
  assert.deepEqual(classifySend({ ok: true, value: { ...value, suppressed_recipients: ['HIDDEN@example.net'] } }, variants),
    { kind: 'accepted', messageId: 'id' });
  for (const dropped of ['hidden@example.net', null, [], Array(51).fill('hidden@example.net')]) {
    assert.deepEqual(classifySend({ ok: true, value: { ...value, suppressed_recipients: dropped } }, recipients),
      { kind: 'accepted', messageId: 'id' });
  }
});

function stubPorts(overrides: Partial<ConsumerPorts> = {}, mailbox: Partial<ConsumerMailbox> = {}) {
  const events: string[] = [];
  const fence = { epoch: 0, attempt: 1 };
  let clock = 1_000_000;
  const box: ConsumerMailbox = {
    claimSend: async () => ({ status: 'claimed', fence, leaseUntil: clock + 300_000, recipients: [{ idx: 0, email: 'a@example.net', field: 'to' }],
      release: [], from: { email: 'me@example.com', name: '' }, replyTo: [], sentCopyKey: null }),
    markSend: async () => ({ status: 'ok' }),
    sendRequest: async () => ({ status: 'ok', request: { from: 'me@example.com', to: 'a@example.net', subject: 's', text: 't', headers: {} } }),
    authorizeDispatch: async () => { events.push('authorize'); return { status: 'ok', remainingMs: 10_000 }; },
    recordResult: async (_ws, _mb, _id, _fence, result) => { events.push(`record:${result.kind}`); return { status: 'recorded' }; },
    delaySend: async (_ws, _mb, _id, _fence, cause) => { events.push(`delay:${cause}`); return { status: 'delayed', until: clock }; },
    abandonClaim: async () => { events.push('abandon'); return { status: 'ok' }; },
    ...mailbox,
  };
  const quota: QuotaPort = {
    reserve: async () => ({ status: 'ok', day: 'd', dayEnd: clock + 86_400_000 }),
    confirm: async () => ({ status: 'ok', day: 'd', dayEnd: clock + 86_400_000 }),
    release: async () => { events.push('release'); },
    resetAt: async () => clock + 86_400_000,
  };
  const ports: ConsumerPorts = {
    mailbox: () => box, quota: () => quota,
    request: (message, f) => box.sendRequest(message.ws, message.mb, message.sendId, f),
    email: () => ({ send: async () => { events.push('send'); return { messageId: 'id' }; } }),
    storeResult: async () => { events.push('store'); },
    notify: async () => { events.push('notify'); },
    now: () => clock,
    ...overrides,
  };
  return { ports, events, advance: (ms: number) => { clock += ms; } };
}
const message = { kind: 'dispatch', ws: 'w1', mb: 'mailbox-a', sendId: '01KBN8ZJ7G0000000000000000' };

test('a synchronous throw from the call is folded into the settled promise, and the deadline check has no await before the call', async () => {
  const counts: string[] = [];
  const { ports, events } = stubPorts({
    email: () => ({ send: () => { events.push('send'); throw coded('E_RATE_LIMIT_EXCEEDED'); } }),
    countError: code => counts.push(code),
  });
  assert.equal((await dispatchSend(message, ports)).step, 'recorded');
  assert.deepEqual(events, ['authorize', 'send', 'record:try_later']);
  assert.deepEqual(counts, ['send_provider_failed']);

  const late = stubPorts({}, { authorizeDispatch: async () => { late.advance(10_000); return { status: 'ok', remainingMs: 10_000 }; } });
  assert.equal((await dispatchSend(message, late.ports)).step, 'abandoned');
  assert.deepEqual(late.events, ['abandon']);
});

test('a failed claim is retried by the queue; a malformed message is acknowledged without a claim', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const failing = stubPorts({}, { claimSend: async () => { throw new Error('Secret_subject for friend@example.net'); } });
  assert.deepEqual(await dispatchSend(message, failing.ports), { ack: false, step: 'claim_failed' });
  assert.ok(logged.mock.callCount() > 0 && !JSON.stringify(logged.mock.calls.map(call => call.arguments)).includes('Secret_subject'),
    'a logged error carries no message content or address');
  const { ports, events } = stubPorts({}, { claimSend: async () => { events.push('claim'); throw new Error('unreachable'); } });
  for (const bad of [null, {}, { ...message, kind: 'result' }, { ...message, sendId: 'not-an-id' }, { ...message, ws: '' }]) {
    assert.deepEqual(await dispatchSend(bad, ports), { ack: true, step: 'invalid' }, JSON.stringify(bad));
  }
  assert.deepEqual(events, []);
});

test('an authorized attempt that sent nothing is recorded as refused when the mailbox cannot abandon or delay it', async () => {
  const daily = stubPorts({ email: () => ({ send: async () => { throw coded('E_DAILY_LIMIT_EXCEEDED'); } }) },
    { delaySend: async () => { daily.events.push('delay'); throw new Error('mailbox'); } });
  assert.equal((await dispatchSend(message, daily.ports)).step, 'recorded');
  assert.deepEqual(daily.events, ['authorize', 'delay', 'record:outage']);

  for (const abandonClaim of [async () => { throw new Error('mailbox'); }, async () => ({ status: 'restoring' as const })]) {
    const late = stubPorts({}, { abandonClaim, authorizeDispatch: async () => { late.advance(10_000); return { status: 'ok', remainingMs: 10_000 }; },
      recordResult: async () => ({ status: 'restoring' }) });
    assert.equal((await dispatchSend(message, late.ports)).step, 'stored');
    assert.deepEqual(late.events, ['store', 'notify']);
  }
});

test('store-then-notice: the result is stored when recordResult cannot complete, a lost notice still acknowledges, a failed store does not', async () => {
  for (const answer of ['restoring', 'unpublished', 'throw'] as const) {
    const { ports, events } = stubPorts({}, { recordResult: async () => {
      if (answer === 'throw') throw new Error('deploy');
      return { status: answer };
    } });
    assert.equal((await dispatchSend(message, ports)).step, 'stored', answer);
    assert.deepEqual(events, ['authorize', 'send', 'store', 'notify']);
  }
  const lost = stubPorts({ notify: async () => { throw new Error('queue'); } }, { recordResult: async () => ({ status: 'restoring' }) });
  assert.deepEqual(await dispatchSend(message, lost.ports), { ack: true, step: 'stored', fence: { epoch: 0, attempt: 1 } });
  const failed = stubPorts({ storeResult: async () => { throw new Error('d1'); } }, { recordResult: async () => { throw new Error('deploy'); } });
  assert.deepEqual(await dispatchSend(message, failed.ports), { ack: false, step: 'store_failed', fence: { epoch: 0, attempt: 1 } });
});

test('a stale or gone refusal releases that fence once; a stale ambiguous result releases nothing; a stale or gone acceptance is stored; a failed release keeps the charge', async () => {
  for (const status of ['stale', 'gone'] as const) {
    for (const [code, expected] of [['E_RATE_LIMIT_EXCEEDED', ['release']], ['E_SENDER_NOT_VERIFIED', ['release']], ['E_VALIDATION_ERROR', ['release']],
      ['E_INTERNAL_SERVER_ERROR', []], [undefined, ['store', 'notify']]] as const) {
      const { ports, events } = stubPorts({ email: () => ({ send: async () => code === undefined ? { messageId: 'id' } : Promise.reject(coded(code)) }) },
        { recordResult: async () => ({ status }) });
      const outcome = await dispatchSend(message, ports);
      assert.equal(outcome.step, code === undefined ? 'stored' : 'unrecorded', `${status} ${code}`);
      assert.deepEqual(events.filter(event => event !== 'authorize'), expected, `${status} ${code}`);
    }
  }
  const failing = stubPorts({ email: () => ({ send: async () => { throw coded('E_RATE_LIMIT_EXCEEDED'); } }) }, { recordResult: async () => ({ status: 'stale' }) });
  failing.ports.quota = () => ({ ...stubPorts().ports.quota(), release: async () => { throw new Error('quota'); } });
  assert.deepEqual(await dispatchSend(message, failing.ports), { ack: true, step: 'unrecorded', fence: { epoch: 0, attempt: 1 } });
});

test('storeSendResult fits the migrated send_results table, and a repeated store of one fence keeps the first result', async t => {
  const mf = new Miniflare(withDirectorySetup({ modules: true, script: 'export default {};', d1Databases: ['DIRECTORY'] }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DIRECTORY') as unknown as D1Database;
  await migrateDirectory(directorySetup(mf));
  const store = (attempt: number, result: ProviderResult, createdAt = 1000) => storeSendResult(db,
    { workspaceId: 'w1', mailboxId: 'm', sendId: 's', fence: { epoch: 2, attempt }, result, createdAt });
  const stored = async () => (await db.prepare(`SELECT kind, message_id, detail, suppressed, created_at, notify_after, notify_failures, unapplied
    FROM send_results WHERE workspace_id = 'w1' AND mailbox_id = 'm' AND send_id = 's' AND fence_epoch = 2 ORDER BY fence_attempt`)
    .all<Record<string, unknown>>()).results.map(row => Object.values(row));
  const longest = 'x'.repeat(998);
  const results: ProviderResult[] = [{ kind: 'accepted', messageId: 'id', suppressed: [1, 3] }, { kind: 'accepted', messageId: null },
    { kind: 'accepted', messageId: longest, suppressed: [0, 49] }, { kind: 'rejected', reason: 'rejected' }, { kind: 'try_later' },
    { kind: 'outage', code: 'E_ACCOUNT_SUSPENDED' }, { kind: 'ambiguous' }, { kind: 'ambiguous', code: 'E_X' }];
  for (const [i, result] of results.entries()) await store(i + 1, result);
  const first = [['accepted', 'id', null, 10], ['accepted', null, null, 0], ['accepted', longest, null, 2 ** 49 + 1], ['rejected', null, 'rejected', 0],
    ['try_later', null, null, 0], ['outage', null, 'E_ACCOUNT_SUSPENDED', 0], ['ambiguous', null, null, 0], ['ambiguous', null, 'E_X', 0],
  ].map(row => [...row, 1000, 301_000, 0, 0]);
  assert.deepEqual(await stored(), first);
  await store(1, { kind: 'try_later' }, 2000);
  assert.deepEqual(await stored(), first, 'the retry changes neither the result nor its schedule');
  await assert.rejects(store(99, { kind: 'rejected', reason: 'Bad reason' }), /CHECK constraint failed/);
  assert.deepEqual(await stored(), first, 'a refused result leaves no row');
});
