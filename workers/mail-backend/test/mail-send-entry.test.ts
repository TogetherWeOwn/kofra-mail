import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { build } from 'esbuild';
import type { MailObservation } from '../../../packages/mail-core/src/observability.ts';
import type { Env } from '../../mail-send/src/entry.ts';
import type { ResultNotice } from '../src/send-consumer.ts';

// Bundle the mail-send Worker entry as Wrangler does so Node can run its default export directly.
const bundled = await build({
  entryPoints: [fileURLToPath(new NodeURL('../../mail-send/src/entry.ts', import.meta.url))],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  write: false,
});
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as {
  default: { queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> };
};

const SEND_QUEUE = 'send';
const DLQ_QUEUE = 'send-dlq';
const SEND_ID = '01KBN8ZJ7G0000000000000000';
const FENCE = { epoch: 0, attempt: 1 };
const DISPATCH = { kind: 'dispatch', ws: 'w1', mb: 'mailbox-a', sendId: SEND_ID };
const NOTICE: ResultNotice = { kind: 'result', ws: 'w1', mb: 'mailbox-a', sendId: SEND_ID, fence: FENCE };

function makeContext() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(task: Promise<unknown>) { pending.push(task); },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return { ctx, flush: () => Promise.all(pending) };
}

function makeMessage(body: unknown, id = 'msg-1', now = Date.parse('2026-12-29T12:00:00Z')) {
  const actions: string[] = [];
  const message = {
    id,
    body,
    timestamp: new Date(now),
    attempts: 1,
    ack: () => { actions.push('ack'); },
    retry: () => { actions.push('retry'); },
  } as unknown as Message<unknown>;
  return { message, actions };
}

function makeEnv(overrides: Partial<Env> = {}) {
  const events: string[] = [];
  const observations: MailObservation[] = [];
  const metrics: string[] = [];
  const notices: ResultNotice[] = [];
  const alerts: unknown[] = [];
  const mailbox = {
    claimSend: async () => ({
      status: 'claimed' as const,
      fence: FENCE,
      leaseUntil: Date.now() + 300_000,
      recipients: [{ idx: 0, email: 'recipient@example.net', field: 'to' as const }],
      release: [],
      from: { email: 'sender@example.com', name: '' },
      replyTo: [] as [],
      sentCopyKey: null,
    }),
    markSend: async () => ({ status: 'ok' as const }),
    sendRequest: async () => ({
      status: 'ok' as const,
      request: { from: 'sender@example.com', to: 'recipient@example.net', subject: 'Hello', text: 'World', headers: {} },
    }),
    authorizeDispatch: async () => { events.push('authorize'); return { status: 'ok' as const, remainingMs: 10_000 }; },
    recordResult: async (_ws: string, _mb: string, _id: string, _fence: typeof FENCE, result: { kind: string }) => {
      events.push(`record:${result.kind}`);
      return { status: 'recorded' as const };
    },
    delaySend: async () => ({ status: 'delayed' as const, until: Date.now() }),
    abandonClaim: async () => ({ status: 'ok' as const }),
    recordStoredResults: async () => { events.push('recordStoredResults'); return { status: 'recorded' as const, recorded: 1 }; },
    recordSendEvent: async (_ws: string, _mb: string, code: string) => { events.push(`event:${code}`); },
  };
  const quota = {
    reserve: async () => ({ status: 'ok' as const, day: '2026-12-29', dayEnd: Date.now() + 86_400_000 }),
    confirm: async () => ({ status: 'ok' as const, day: '2026-12-29', dayEnd: Date.now() + 86_400_000 }),
    release: async () => { events.push('release'); },
    resetAt: async () => Date.now() + 86_400_000,
  };
  const env: Env = {
    MAIL_SEND_ENABLED: 'on',
    MAIL_ENVIRONMENT: 'test',
    SEND_QUEUE_NAME: SEND_QUEUE,
    SEND_DLQ_NAME: DLQ_QUEUE,
    SEND: { send: async notice => { notices.push(notice); } },
    DIRECTORY: {
      prepare: () => { throw new Error('Unexpected DIRECTORY write'); },
    },
    MAILBOX: { getByName: () => mailbox },
    SEND_QUOTA: { getByName: () => quota },
    EMAIL: { send: async () => { events.push('provider:send'); return { messageId: '<stub-1@example.net>' }; } },
    ALERTS: {
      fetch: async (_url, init) => {
        alerts.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(null, { status: 204 });
      },
    },
    MAIL_OBSERVABILITY: { record: async observation => { observations.push(observation); } },
    MAIL_SEND_ERROR_METRICS: {
      writeDataPoint: point => { metrics.push(String(point?.blobs?.[0] ?? '')); },
    },
    ...overrides,
  };
  return { env, events, observations, metrics, notices, alerts };
}

function makeBatch(queue: string, messages: Message<unknown>[]): MessageBatch<unknown> {
  return { queue, messages, ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>;
}

test('mail-send queue() dispatches through the stub provider, acknowledges, and reports ok', async () => {
  const { env, events, observations, metrics } = makeEnv();
  const { ctx, flush } = makeContext();
  const { message, actions } = makeMessage(DISPATCH);

  await worker.queue(makeBatch(SEND_QUEUE, [message]), env, ctx);
  await flush();

  assert.deepEqual(events, ['authorize', 'provider:send', 'record:accepted']);
  assert.deepEqual(actions, ['ack']);
  assert.deepEqual(metrics, []);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].source, 'mail-send');
  assert.equal(observations[0].operation, 'send');
  assert.equal(observations[0].outcome, 'ok');
});

test('mail-send queue() skips dispatch when disabled and handles result notices', async () => {
  const disabled = makeEnv({ MAIL_SEND_ENABLED: 'off' });
  const disabledCtx = makeContext();
  const dispatchMsg = makeMessage(DISPATCH, 'msg-disabled');
  await worker.queue(makeBatch(SEND_QUEUE, [dispatchMsg.message]), disabled.env, disabledCtx.ctx);
  await disabledCtx.flush();
  assert.deepEqual(disabled.events, []);
  assert.deepEqual(dispatchMsg.actions, ['ack']);
  assert.equal(disabled.observations[0]?.outcome, 'disabled');

  const noticeEnv = makeEnv({ MAIL_SEND_ENABLED: 'off' });
  const noticeCtx = makeContext();
  const noticeMsg = makeMessage(NOTICE, 'msg-notice');
  await worker.queue(makeBatch(SEND_QUEUE, [noticeMsg.message]), noticeEnv.env, noticeCtx.ctx);
  await noticeCtx.flush();
  assert.deepEqual(noticeEnv.events, ['recordStoredResults']);
  assert.deepEqual(noticeMsg.actions, ['ack']);
  assert.equal(noticeEnv.observations[0]?.outcome, 'ok');
});

test('mail-send queue() alerts on DLQ, retries unexpected queues, and wraps thrown errors', async t => {
  t.mock.method(console, 'error', () => {});

  const dlq = makeEnv();
  const dlqCtx = makeContext();
  const dlqMsg = makeMessage({ anything: true }, 'dlq-1');
  await worker.queue(makeBatch(DLQ_QUEUE, [dlqMsg.message]), dlq.env, dlqCtx.ctx);
  await dlqCtx.flush();
  assert.equal(dlq.alerts.length, 1);
  assert.deepEqual(dlqMsg.actions, ['ack']);
  assert.equal(dlq.observations[0]?.operation, 'send_dlq');
  assert.equal(dlq.observations[0]?.outcome, 'ok');

  const unexpected = makeEnv();
  const unexpectedCtx = makeContext();
  const unexpectedMsg = makeMessage(DISPATCH, 'unexpected-1');
  await worker.queue(makeBatch('other-queue', [unexpectedMsg.message]), unexpected.env, unexpectedCtx.ctx);
  await unexpectedCtx.flush();
  assert.deepEqual(unexpectedMsg.actions, ['retry']);
  assert.deepEqual(unexpected.metrics, ['send_queue_unexpected']);
  assert.equal(unexpected.observations[0]?.operation, 'unexpected_queue');
  assert.equal(unexpected.observations[0]?.outcome, 'retry');

  const failing = makeEnv();
  const failingCtx = makeContext();
  const badBatch = {
    queue: SEND_QUEUE,
    get messages(): Message<unknown>[] { throw new Error('secret batch body'); },
    ackAll() {},
    retryAll() {},
  } as unknown as MessageBatch<unknown>;
  await assert.rejects(() => worker.queue(badBatch, failing.env, failingCtx.ctx), /^Error: Mail sender queue handler failed$/);
  await failingCtx.flush();
  assert.deepEqual(failing.metrics, ['send_worker_failed']);
  assert.equal(failing.observations[0]?.operation, 'send');
  assert.equal(failing.observations[0]?.outcome, 'failed');
});
