import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileTriggers } from './triggers.mjs';

const worker = 'mail-backend';
const queue = 'mail-deliver';
const queueId = 'd'.repeat(32);
const consumerId = 'c'.repeat(32);
const schedulePath = `/workers/scripts/${worker}/schedules`;
const consumersPath = `/queues/${queueId}/consumers`;
const expected = { triggers: { crons: ['* * * * *'] }, queues: { consumers: [
  { queue, max_batch_size: 1, max_retries: 3, dead_letter_queue: 'mail-deliver-dlq' },
] } };
const consumer = { type: 'worker', script_name: worker, dead_letter_queue: 'mail-deliver-dlq', settings: { batch_size: 1, max_retries: 3 } };

function fixture({ crons = [], consumers = [] } = {}) {
  const writes = [];
  let fences = 0;
  return { writes, fences: () => fences, async assertCurrent() { fences++; },
    async get(path) {
      if (path === schedulePath) return { schedules: crons };
      if (path === `/queues?name=${queue}`) return [{ queue_name: queue, queue_id: queueId }];
      assert.equal(path, consumersPath);
      return consumers;
    },
    async write(method, path, body) {
      writes.push({ method, path, body });
      if (path === schedulePath) crons = body;
      else consumers = [{ ...body, consumer_id: consumerId }];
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
  const drift = fixture({ crons: [{ cron: '* * * * *' }], consumers: [{ ...consumer, consumer_id: consumerId, settings: { batch_size: 5, max_retries: 3 } }] });
  await reconcileTriggers(worker, expected, drift);
  assert.deepEqual(drift.writes, [{ method: 'PUT', path: `${consumersPath}/${consumerId}`, body: consumer }]);
});

test('a foreign consumer, stale release, or unverified repair cannot report success', async () => {
  const foreign = fixture({ consumers: [{ ...consumer, script_name: 'different-worker', consumer_id: consumerId }] });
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
