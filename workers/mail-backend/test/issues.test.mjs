import assert from 'node:assert/strict';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { inspect } from 'node:util';

// Exercise the deployed exports, including startup, in Node so both the
// exception before RPC serialization and every console argument are visible.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === 'cloudflare:workers') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`
      export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
      export class DurableObject extends WorkerEntrypoint {}
    `) };
    if (name.endsWith('.wasm')) return { shortCircuit: true, url: 'data:text/javascript,export default undefined' };
    return next(name, context);
  },
  load(url, context, next) {
    const file = next(url, context);
    if (!url.endsWith('.ts')) return file;
    return { format: 'module', source: stripTypeScriptTypes(file.source.toString(), { mode: 'transform' }) };
  },
});
const { default: worker, Mailbox, Sweeper, SendQuota, MailAdmin, ContentLookup, LinkUsage } = await import('../src/entry.ts');
const { sendRow, sendByMessage } = await import('../src/mailbox-send-store.ts');
const { storedLifecycle } = await import('../src/mailbox-index.ts');
const { readDelta } = await import('../src/journal-backup.ts');
hooks.deregister();

const marker = 'privateMarker';
const address = marker + '@example.test';
const corrupt = marker;
const id = '01KBN8ZJ7G0000000000000000';
const link = 'a'.repeat(26);
const hash = 'a'.repeat(64);
const fence = { epoch: 0, attempt: 1 };
const scope = { workspaceId: 'w', mailboxId: 'm', sendId: id };
const fault = () => { throw new Error(address, { cause: new Error(marker) }); };
const env = {
  MAIL_BACKEND_ENABLED: 'on', MAIL_CONTENT_ENABLED: 'on', MAIL_SEND_ENABLED: 'on', MAIL_RECOVERY_ENABLED: 'on',
  MAIL_ENVIRONMENT: 'test', MAIL_SEND_DAILY_RESET_UTC: '00:00', MAIL_SEND_DAILY_QUOTA: '10', MAIL_SEND_MONTHLY_CEILING: '30',
  DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dead', MAIL_STATE: {}, DELIVER: {},
  DIRECTORY: { withSession: fault, prepare: fault }, SWEEPER: { getByName: fault }, MAILBOX: { idFromName: fault, getByName: fault },
  LINK_CRED_KEK: JSON.stringify({ current: '1', keys: { 1: Buffer.alloc(32, 5).toString('base64') } }),
};
const clean = value => assert.doesNotMatch(inspect(value, { depth: null, showHidden: true }), /privateMarker/);
function failure(code) {
  return error => {
    clean(error);
    clean(error.stack);
    assert.equal(error.message, 'mail_' + code);
    assert.equal('cause' in error, false);
    return true;
  };
}
function capture(t) {
  const logs = [];
  for (const level of ['log', 'info', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(args));
  t.after(() => clean(logs));
  return logs;
}

test('email and scheduled D1 errors fail without envelope, row, cause or stack fragments', async t => {
  capture(t);
  await t.test('email', () => assert.rejects(worker.email({ from: address, to: address }, env), failure('email_failed')));
  await t.test('scheduled', () => assert.rejects(worker.scheduled({}, env), failure('scheduled_failed')));
});

test('both delivery queues retain retries and sanitize failures of the invocation itself', async t => {
  capture(t);
  for (const queue of ['deliver', 'dead']) {
    const prepare = t.mock.fn(fault);
    const broken = { ...env, DIRECTORY: { prepare } };
    const message = { id: marker, body: id, ack: t.mock.fn(), retry: t.mock.fn() };
    await worker.queue({ queue, messages: [message] }, broken);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(message.ack.mock.callCount(), 0);
    assert.equal(message.retry.mock.callCount(), 1);
    await assert.rejects(worker.queue({ queue, messages: [{ ...message, retry: fault }] }, broken), failure('queue_failed'));
  }
  await assert.rejects(worker.queue({ queue: marker, messages: [] }, env), failure('queue_failed'));
});

function context(exec) {
  return {
    id: { equals: () => true }, blockConcurrencyWhile(run) { this.startup = run(); return this.startup; },
    storage: { sql: { exec }, transactionSync: run => run(), getAlarm: async () => null },
  };
}

function rows(...values) { return { toArray: () => values, rowsWritten: 0 }; }

test('corrupt stored JSON fails at decode, before any outer error handler', async t => {
  const ctx = context(sql => /SELECT value FROM lifecycle/.test(sql) ? rows({ value: corrupt }) : rows({ record: corrupt }));
  for (const [name, run] of Object.entries({
    lifecycle: () => storedLifecycle(ctx.storage),
    send: () => sendRow(ctx.storage.sql, id),
    parent: () => sendByMessage(ctx.storage.sql, marker),
    delta: () => readDelta({ get: async () => new Response(corrupt) }, marker, { from: 1, last: 1 }),
  })) await t.test(name, () => assert.rejects(async () => run(), failure('stored_json_invalid')));
});

test('mailbox startup replaces a storage failure with a fixed error', async t => {
  capture(t);
  const ctx = context(() => rows());
  const getAlarm = t.mock.method(ctx.storage, 'getAlarm', async () => fault());
  new Mailbox(ctx, env);
  await assert.rejects(ctx.startup, failure('mailbox_startup_failed'));
  assert.equal(getAlarm.mock.callCount(), 1);

  const healthy = context(() => rows());
  new Mailbox(healthy, env);
  await assert.doesNotReject(healthy.startup);
});

test('mailbox alarm and startup never expose a damaged lifecycle row', async t => {
  const ctx = context(sql => /SELECT value FROM lifecycle/.test(sql) ? rows({ value: corrupt }) : rows());
  const box = new Mailbox(ctx, env);
  await t.test('startup', () => assert.rejects(ctx.startup, failure('stored_json_invalid')));
  await t.test('alarm', () => assert.rejects(box.alarm(), failure('stored_json_invalid')));
});

const dispatch = {
  claimSend: [id], markSend: [id, fence, [0], []], authorizeDispatch: [id, fence, [0], 1],
  sendRequest: [id, fence], recordResult: [id, fence, { kind: 'try_later' }],
  delaySend: [id, fence, 'gate'], abandonClaim: [id, fence, 1],
};

function invoke(instance, name, args) {
  // The quota reset must still be in the future when the RPC validates it.
  if (name === 'delaySend') return instance.delaySend(...args, Date.now() + 60_000);
  return instance[name](...args);
}

test('send RPCs reject a malformed record from a ready mailbox', async t => {
  const ctx = context(sql => {
    if (sql.includes('SELECT value FROM lifecycle')) return rows({ value: JSON.stringify({ state: 'ready', scope }) });
    if (sql.includes('FROM mailbox_sends WHERE id')) return rows({ record: corrupt });
    return rows();
  });
  const ns = { jurisdiction() { return this; }, idFromName: () => ({}), getByName: () => ({}) };
  const box = new Mailbox(ctx, { ...env, MAIL_STAFF_WORKSPACE_ID: 'w', MAILBOX: ns, SWEEPER: ns });
  await ctx.startup;
  for (const [name, args] of Object.entries(dispatch)) {
    await t.test(name, () => assert.rejects(invoke(box, name, ['w', 'm', ...args]), failure('stored_json_invalid')));
  }
});

test('all RPCs and alarms isolate SQL, namespace and service failures', async t => {
  capture(t);
  const ctx = context(() => rows());
  const box = new Mailbox(ctx, env);
  await ctx.startup;
  const quota = new SendQuota(ctx, env);
  ctx.storage.sql.exec = fault;
  const groups = [
    ['Mailbox', box, {
      ...Object.fromEntries(Object.entries(dispatch).map(([name, args]) => [name, ['w', 'm', ...args]])),
      recordSendEvent: ['w', 'm', 'send_outage'], recordStoredResults: ['w', 'm', id],
      linkObjectDisposition: ['w', 'm', crypto.randomUUID()], fileLinkTarget: ['w', 'm', link, hash],
      chargeFileLink: ['w', 'm', link, 10], operatorRevokeLink: ['w', 'm', link],
      mailApi: ['w', 'm', 'getSession', {}, {}, {}], mailContent: ['w', 'm', marker, 1],
      contentRecord: ['w', 'm', marker], deliver: [id], setLabel: ['w', 'm', marker, marker],
      setSetting: ['w', 'm', 'filter', marker, marker], setFlags: ['w', 'm', marker, 1, []],
      restoreFromBackup: ['w', 'm'], alarm: [],
    }],
    ['Sweeper', new Sweeper(ctx, env), {
      register: ['raw', hash, marker], hold: [marker, marker], holdProvisional: [{}, marker], confirm: [[]],
      release: [marker, marker], releaseTombstoned: [marker, marker], registerSend: ['m', id, hash, {}],
      releaseSend: ['m', id, 'all'], rearm: [], alarm: [],
    }],
    ['SendQuota', quota, {
      reserve: [scope, fence, [0], [], Date.now() + 1000], confirm: [scope, fence, [0]], release: [scope, [fence]], alarm: [],
      resetAt: [],
    }],
    ['MailAdmin', new MailAdmin(ctx, env), {
      redriveDelivery: [id], rearmSweeper: ['w'], rewrapLinkCredentials: [1], revokeFileLink: [{ linkId: link }], linkCredentialKeyVersions: [],
    }],
    ['LinkUsage', new LinkUsage(ctx, env), { inUse: [{ workspaceId: 'w', locationId: marker }] }],
    ['ContentLookup', new ContentLookup(ctx, env), {
      mailboxOwner: ['w', 'm'], messageRecord: ['w', 'm', address, marker], linkReadCredential: ['w', link],
      fileLink: [hash], chargeFileLink: [{ ws: 'w', mb: 'm', linkId: link }, 1],
      reportViewRefusal: ['w', 'm', address, marker, 'headers'], reportFileLink: [hash],
    }],
  ];
  for (const [service, instance, calls] of groups) {
    for (const [name, args] of Object.entries(calls)) await t.test(service + '.' + name, async () => {
      if (name === 'linkReadCredential') return assert.equal(await instance[name](...args), null);
      if (name === 'resetAt') {
        const broken = new SendQuota(context(() => rows()), { get MAIL_SEND_DAILY_RESET_UTC() { return fault(); } });
        return assert.rejects(broken.resetAt(), failure('SendQuota_resetAt_failed'));
      }
      await assert.rejects(invoke(instance, name, args), failure(service + '_' + name + '_failed'));
    });
    await t.test(service + ' surface', () => assert.deepEqual(Object.getOwnPropertyNames(Object.getPrototypeOf(instance)).sort(),
      ['constructor', ...Object.keys(calls)].sort()));
  }
});

test('the callback returned by an authorized read also sanitizes a later D1 failure', async () => {
  let available = true;
  const directory = {
    withSession() { if (!available) fault(); return this; },
    prepare() { return this; }, bind() { return this; }, async first() { return address; },
  };
  const lookup = new ContentLookup({}, {
    ...env, DIRECTORY: directory,
    MAILBOX: { getByName: () => ({ contentRecord: async () => ({ rawKey: marker, attachments: [] }) }) },
  });
  const record = await lookup.messageRecord('w', 'm', address, marker, true);
  available = false;
  await assert.rejects(record.reportViewRefusal('headers'), failure('reportViewRefusal_failed'));
});
