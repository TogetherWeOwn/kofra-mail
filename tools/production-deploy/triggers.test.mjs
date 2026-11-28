import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileTriggers } from './triggers.mjs';

const worker = 'mail-backend';
const queue = 'mail-deliver';
const queueId = 'd'.repeat(32);
const consumerId = 'c'.repeat(32);
const schedulePath = `/workers/scripts/${worker}/schedules`;
const ingressPath = `/workers/scripts/${worker}/subdomain`;
const consumersPath = `/queues/${queueId}/consumers`;
const expected = { triggers: { crons: ['* * * * *'] }, queues: { consumers: [
  { queue, max_batch_size: 1, max_retries: 3, dead_letter_queue: 'mail-deliver-dlq' },
] } };
const consumer = { type: 'worker', script_name: worker, dead_letter_queue: 'mail-deliver-dlq', settings: { batch_size: 1, max_retries: 3 } };
const readConsumer = { type: 'worker', script: worker, consumer_id: consumerId,
  dead_letter_queue: 'mail-deliver-dlq', settings: { batch_size: 1, max_retries: 3, max_wait_time_ms: 5000, retry_delay: 0 } };

function fixture({ crons = [], consumers = [], omittedConsumers = false, consumerCount = consumers.length, omitCount = false,
  ingress = { enabled: false, previews_enabled: false }, preserveDlq = false } = {}) {
  const writes = [];
  let fences = 0;
  return { writes, fences: () => fences, async assertCurrent() { fences++; },
    async get(path) {
      if (path === ingressPath) return ingress;
      if (path === schedulePath) return { schedules: crons };
      assert.equal(path, `/queues?name=${queue}`);
      return [{ queue_name: queue, queue_id: queueId, ...(!omitCount && { consumers_total_count: consumerCount }),
        ...(!omittedConsumers && { consumers }) }];
    },
    async write(method, path, body) {
      writes.push({ method, path, body });
      if (path === schedulePath) crons = body;
      else {
        assert.equal(path, method === 'POST' ? consumersPath : `${consumersPath}/${consumerId}`);
        const dlq = preserveDlq ? consumers[0]?.dead_letter_queue : body.dead_letter_queue;
        consumers = [{ type: body.type, script: body.script_name, consumer_id: consumerId,
          ...(dlq ? { dead_letter_queue: dlq } : {}),
          settings: { max_wait_time_ms: 5000, retry_delay: 0, ...body.settings } }];
        omittedConsumers = false;
        consumerCount = consumers.length;
      }
    },
  };
}

test('repair a partial activation by writing only missing or out-of-date triggers and verify the result', async () => {
  const missing = fixture();
  await reconcileTriggers(worker, expected, missing);
  assert.deepEqual(missing.writes, [
    { method: 'PUT', path: schedulePath, body: [{ cron: '* * * * *' }] },
    { method: 'POST', path: consumersPath, body: consumer },
  ]);
  assert.equal(missing.fences(), 2);
  await reconcileTriggers(worker, expected, missing);
  assert.equal(missing.writes.length, 2);
  const drift = fixture({ crons: [{ cron: '* * * * *' }], consumers: [{ ...readConsumer, settings: { ...readConsumer.settings, batch_size: 5 } }] });
  await reconcileTriggers(worker, expected, drift);
  assert.deepEqual(drift.writes, [{ method: 'PUT', path: `${consumersPath}/${consumerId}`, body: consumer }]);
});

test('matching queue list read shapes verify without writes', async () => {
  const { script: _script, ...serviceFields } = readConsumer;
  for (const entry of [readConsumer, { ...serviceFields, service: worker, environment: 'production' }]) {
    const ports = fixture({ crons: [{ cron: '* * * * *' }], consumers: [entry] });
    await reconcileTriggers(worker, expected, ports);
    assert.deepEqual(ports.writes, []);
  }
  const preview = fixture({ consumers: [{ ...serviceFields, service: worker, environment: 'preview' }] });
  await assert.rejects(reconcileTriggers(worker, expected, preview), /consumer ownership/);
  assert.deepEqual(preview.writes, []);
});

test('a fallback script cannot mask conflicting or incomplete service metadata', async () => {
  const crons = [{ cron: '* * * * *' }];
  const consistent = fixture({ crons, consumers: [{ ...readConsumer, service: worker, environment: 'production' }] });
  await reconcileTriggers(worker, expected, consistent);
  assert.deepEqual(consistent.writes, []);
  for (const record of [
    { ...readConsumer, service: worker, environment: 'preview' },
    { ...readConsumer, service: 'other-worker', environment: 'production' },
    { ...readConsumer, script: 'other-worker', service: worker, environment: 'production' },
    { ...readConsumer, service: worker },
    { ...readConsumer, environment: 'production' },
  ]) {
    const ports = fixture({ crons, consumers: [record] });
    await assert.rejects(reconcileTriggers(worker, expected, ports), /consumer ownership/);
    assert.deepEqual(ports.writes, []);
  }
});

test('an omitted consumer list with explicit zero gets one fenced create', async () => {
  const ports = fixture({ crons: [{ cron: '* * * * *' }], omittedConsumers: true, consumerCount: 0 });
  await reconcileTriggers(worker, expected, ports);
  assert.deepEqual(ports.writes, [{ method: 'POST', path: consumersPath, body: consumer }]);
  assert.equal(ports.fences(), 1);
});

test('consumer list omission without zero or a count mismatch refuses before any writes', async () => {
  for (const input of [{ consumers: [], consumerCount: 1 }, { omittedConsumers: true, consumerCount: 1 },
    { omittedConsumers: true, omitCount: true }]) {
    const ports = fixture(input);
    await assert.rejects(reconcileTriggers(worker, expected, ports), /consumer ownership/);
    assert.deepEqual(ports.writes, []);
    assert.equal(ports.fences(), 0);
  }
});

test('an absent DLQ matches none but missing or different configured DLQ is repaired once', async () => {
  const { dead_letter_queue: _dlq, ...withoutDlq } = readConsumer;
  const { dead_letter_queue: _desired, ...withoutDesired } = expected.queues.consumers[0];
  const crons = [{ cron: '* * * * *' }];
  const absent = fixture({ crons, consumers: [withoutDlq] });
  await reconcileTriggers(worker, { ...expected, queues: { consumers: [withoutDesired] } }, absent);
  assert.deepEqual(absent.writes, []);
  for (const entry of [withoutDlq, { ...readConsumer, dead_letter_queue: 'old-dlq' }]) {
    const ports = fixture({ crons, consumers: [entry] });
    await reconcileTriggers(worker, expected, ports);
    assert.deepEqual(ports.writes, [{ method: 'PUT', path: `${consumersPath}/${consumerId}`, body: consumer }]);
  }
});

test('an existing DLQ is cleared once when not desired, and a no-effect PUT is refused', async () => {
  const { dead_letter_queue: _dlq, ...withoutDesired } = expected.queues.consumers[0];
  const { dead_letter_queue: _wireDlq, ...body } = consumer;
  const config = { ...expected, queues: { consumers: [withoutDesired] } };
  const observed = { crons: [{ cron: '* * * * *' }], consumers: [readConsumer] };
  const put = [{ method: 'PUT', path: `${consumersPath}/${consumerId}`, body }];
  const clears = fixture(observed);
  await reconcileTriggers(worker, config, clears);
  assert.deepEqual(clears.writes, put);
  const preserves = fixture({ ...observed, preserveDlq: true });
  await assert.rejects(reconcileTriggers(worker, config, preserves), /trigger reconciliation was not verified/);
  assert.deepEqual(preserves.writes, put);
});

test('matching schedules and consumers do not mask enabled or missing workers.dev and Preview URL flags', async () => {
  for (const ingress of [{ enabled: true, previews_enabled: false }, { enabled: false, previews_enabled: true },
    { enabled: false }, { previews_enabled: false }, {}]) {
    const ports = fixture({ crons: [{ cron: '* * * * *' }], consumers: [readConsumer], ingress });
    await assert.rejects(reconcileTriggers(worker, expected, ports), /workers\.dev and Preview URLs must be disabled/);
    assert.deepEqual(ports.writes, []);
  }
});

test('a foreign consumer, stale release, or unverified repair cannot report success', async () => {
  const foreign = fixture({ consumers: [{ ...readConsumer, script: 'different-worker' }] });
  await assert.rejects(reconcileTriggers(worker, expected, foreign), /consumer ownership/);
  assert.deepEqual(foreign.writes, []);
  const stale = fixture();
  stale.assertCurrent = async () => { throw new Error('fixture stale'); };
  await assert.rejects(reconcileTriggers(worker, expected, stale), /fixture stale/);
  assert.deepEqual(stale.writes, []);
  const noEffect = fixture();
  noEffect.write = async () => {};
  await assert.rejects(reconcileTriggers(worker, expected, noEffect), /trigger reconciliation was not verified/);
});
