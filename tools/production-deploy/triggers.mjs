import { DeployError } from './deploy.mjs';

const resourceId = /^[a-f0-9]{32}$/i;
const refuse = message => { throw new DeployError(message); };
const equalCrons = (actual, expected) => actual.length === expected.length &&
  JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort());

function consumerBody(worker, entry) {
  const settings = {};
  const fields = [
    ['batch_size', entry.max_batch_size], ['max_retries', entry.max_retries],
    ['max_wait_time_ms', entry.max_batch_timeout === undefined ? undefined : 1000 * entry.max_batch_timeout],
    ['max_concurrency', entry.max_concurrency], ['retry_delay', entry.retry_delay],
  ];
  for (const [key, value] of fields) if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < 0) refuse('Invalid queue trigger settings');
    settings[key] = value;
  }
  return { type: 'worker', script_name: worker, ...(entry.dead_letter_queue !== undefined && { dead_letter_queue: entry.dead_letter_queue }), settings };
}

function ownsConsumer(worker, entry) {
  if (entry?.type !== 'worker') return false;
  if (Object.hasOwn(entry, 'service') || Object.hasOwn(entry, 'environment')) {
    return entry.service === worker && entry.environment === 'production' &&
      (!Object.hasOwn(entry, 'script') || entry.script === worker);
  }
  return entry.script === worker;
}

async function triggerPlan(worker, config, get) {
  const patches = [];
  const ingress = await get(`/workers/scripts/${worker}/subdomain`);
  if (ingress?.enabled !== false || ingress.previews_enabled !== false) {
    refuse('Worker workers.dev and Preview URLs must be disabled');
  }
  const path = `/workers/scripts/${worker}/schedules`;
  const crons = config.triggers?.crons ?? [];
  const remote = (await get(path))?.schedules;
  if (!Array.isArray(crons) || crons.some(cron => typeof cron !== 'string') || !Array.isArray(remote) ||
      remote.some(schedule => typeof schedule?.cron !== 'string')) refuse('Could not verify Worker cron schedules');
  if (!equalCrons(remote.map(schedule => schedule.cron), crons)) {
    if (config.triggers?.crons === undefined) refuse('Unexpected schedules on a Worker with no managed crons');
    patches.push({ method: 'PUT', path, body: crons.map(cron => ({ cron })) });
  }

  const consumers = config.queues?.consumers ?? [];
  if (!Array.isArray(consumers) || new Set(consumers.map(entry => entry?.queue)).size !== consumers.length) refuse('Invalid queue trigger configuration');
  for (const entry of consumers) {
    if (typeof entry.queue !== 'string' || !/^[a-z0-9-]+$/.test(entry.queue)) refuse('Invalid queue trigger name');
    const queues = await get(`/queues?${new URLSearchParams({ name: entry.queue })}`);
    const exact = Array.isArray(queues) ? queues.filter(queue => queue?.queue_name === entry.queue) : [];
    if (exact.length !== 1 || !resourceId.test(exact[0]?.queue_id)) refuse('Could not verify the exact Worker queue');
    const consumerPath = `/queues/${exact[0].queue_id}/consumers`;
    // Queue reads use script or service/environment, not the write-only script_name.
    const count = exact[0].consumers_total_count;
    const actual = !Object.hasOwn(exact[0], 'consumers') && count === 0 ? [] : exact[0].consumers;
    if (!Array.isArray(actual) || actual.length > 1 || (count !== undefined && count !== actual.length) ||
        (actual.length === 1 && (!ownsConsumer(worker, actual[0]) || !resourceId.test(actual[0]?.consumer_id)))) {
      refuse('Could not verify queue consumer ownership');
    }
    const body = consumerBody(worker, entry);
    if (!actual.length) patches.push({ method: 'POST', path: consumerPath, body });
    else if ((actual[0].dead_letter_queue ?? '') !== (body.dead_letter_queue ?? '') ||
        Object.entries(body.settings).some(([key, value]) => actual[0].settings?.[key] !== value)) {
      patches.push({ method: 'PUT', path: `${consumerPath}/${actual[0].consumer_id}`, body });
    }
  }
  return patches;
}

// Use only the schedules and queue-consumer endpoints. Wrangler's broad
// trigger commands are not needed, and this path cannot touch routes or DNS.
export async function reconcileTriggers(worker, config, { get, write, assertCurrent }) {
  const patches = await triggerPlan(worker, config, get);
  for (const { method, path, body } of patches) {
    await assertCurrent();
    await write(method, path, body);
  }
  if (patches.length && (await triggerPlan(worker, config, get)).length) refuse('Worker trigger reconciliation was not verified');
}
