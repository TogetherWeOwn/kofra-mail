import { handleEmail, handleQueue, type Env } from '../../src/worker.ts';
import { mailboxName } from '../../src/mailbox-name.ts';
import { Mailbox } from '../../src/mailbox-do.ts';
import { Sweeper } from '../../src/sweeper-do.ts';
import { mailNamespace } from '../../src/staff-inbox.ts';
import { SweepLedger } from '../../src/sweep-ledger.ts';
import { JOURNAL_FLUSH, JOURNAL_FLUSH_REF } from '../../src/mailbox-timers.ts';

export class QueueFixtureSweeper extends Sweeper {
  async alarmTime() { return this.ctx.storage.getAlarm(); }
  async seedExpired(digest: string) {
    const ledger = new SweepLedger(this.ctx.storage);
    const key = ledger.register('raw', digest, 'fixture', 100);
    ledger.release(key, 'fixture', 100);
    return key;
  }
  async runArmedAlarmSoon() {
    if (await this.ctx.storage.getAlarm() === null) throw new Error('No sweeper alarm armed');
    await this.ctx.storage.setAlarm(Date.now());
  }
  override async alarm() {
    await super.alarm();
    await (this.env as FixtureEnv).NOTIFY.fetch('https://completion.example.test/sweep', { method: 'POST' });
  }
}

interface FixtureEnv extends Env { NOTIFY: Fetcher; }

// Cloudflare applies jurisdiction placement in the hosted runtime. Workerd
// exposes the method but cannot create a jurisdiction-restricted namespace.
function localNamespaces(env: FixtureEnv): FixtureEnv {
  if (!env.MAIL_STAFF_WORKSPACE_ID) return env;
  const emulate = <T extends object>(binding: T) => Object.assign(Object.create(binding) as T, {
    jurisdiction(region: string) {
      if (region !== 'eu') throw new Error('Unexpected staff inbox jurisdiction');
      return binding;
    },
  });
  return { ...env, MAILBOX: emulate(env.MAILBOX), SWEEPER: emulate(env.SWEEPER) };
}

export class QueueFixtureMailbox extends Mailbox {
  private clock: number | undefined;
  constructor(ctx: DurableObjectState, env: FixtureEnv) { super(ctx, localNamespaces(env)); }
  protected override mailApiNow() { return this.clock ?? super.mailApiNow(); }
  protected override timerNow() { return this.clock ?? super.timerNow(); }
  async setCaseClock(now?: number) { this.clock = now; }
  async runCaseAlarm() { await super.alarm(); }
  async runBackupAlarm() {
    this.clock = undefined;
    this.ctx.storage.sql.exec('UPDATE timers SET due_at = ?, claim = NULL WHERE kind = ? AND ref = ?', Date.now(), JOURNAL_FLUSH, JOURNAL_FLUSH_REF);
    await super.alarm();
  }
  async restoreCaseMailbox(ws: string, mb: string) {
    this.ctx.storage.sql.exec('DELETE FROM lifecycle');
    let phase = await this.restoreFromBackup(ws, mb);
    for (let attempt = 0; phase === 'restoring' && attempt < 8; attempt++) {
      await this.runBackupAlarm();
      phase = this.ctx.storage.sql.exec<{ state: typeof phase }>(
        "SELECT json_extract(value, '$.state') AS state FROM lifecycle WHERE id = 1").one().state;
    }
    if (phase !== 'ready') throw new Error(`Fixture restore ended in ${phase}`);
    await this.runBackupAlarm();
  }
  async caseRows() {
    return this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM messages ORDER BY id').toArray().map(row => row.id);
  }
  async alarmTime() { return this.ctx.storage.getAlarm(); }
  async runArmedAlarmSoon() {
    if (await this.ctx.storage.getAlarm() === null) throw new Error('Delivery did not arm a journal alarm');
    await this.ctx.storage.setAlarm(Date.now());
  }
  override async alarm() {
    await super.alarm();
    await (this.env as FixtureEnv).NOTIFY.fetch('https://completion.example.test/alarm', { method: 'POST' });
  }
}

export default {
  async fetch(request: Request, env: FixtureEnv): Promise<Response> {
    env = localNamespaces(env);
    const url = new URL(request.url);
    if (url.pathname === '/read' && env.MAIL_STAFF_WORKSPACE_ID && env.MAIL_STAFF_MAILBOX_ID) {
      const ws = env.MAIL_STAFF_WORKSPACE_ID;
      const mb = env.MAIL_STAFF_MAILBOX_ID;
      const mailbox = mailNamespace(env, ws, env.MAILBOX).getByName(mailboxName(ws, mb)) as unknown as QueueFixtureMailbox;
      if (request.method === 'POST') {
        const command = await request.json() as { now?: number; expires?: boolean; backup?: boolean; restore?: boolean; update?: unknown;
          deliver?: string };
        await mailbox.setCaseClock(command.now);
        if (command.deliver) return Response.json(await mailbox.deliver(command.deliver));
        if (command.update) return Response.json(await mailbox.mailApi(ws, mb, 'updateThreads', {}, command.update, { canSendAs: [] }));
        if (command.expires) await mailbox.runCaseAlarm();
        if (command.backup) await mailbox.runBackupAlarm();
        if (command.restore) await mailbox.restoreCaseMailbox(ws, mb);
        return Response.json(await mailbox.caseRows());
      }
      const id = url.searchParams.get('attachment');
      if (id) {
        const content = await mailbox.mailContent(ws, mb, id, 1);
        if (!content.body || !('stream' in content.body)) return Response.json(content, { status: 404 });
        return new Response(content.body.stream);
      }
      return Response.json(await mailbox.mailApi(ws, mb, 'listThreads', { view: 'all' }, undefined, { canSendAs: [] }));
    }
    if (!request.body) return new Response(null, { status: 400 });
    let reject = false;
    await handleEmail({
      from: 'sender@example.test', to: url.searchParams.get('to') ?? 'reader@example.test', raw: request.body,
      rawSize: Number(request.headers.get('content-length')),
      setReject() { reject = true; },
    }, url.pathname === '/disabled' ? { ...env, MAIL_STAFF_INBOX_ENABLED: 'off' } : env);
    return new Response(null, { status: reject ? 422 : 202 });
  },
  async queue(batch: MessageBatch<unknown>, env: FixtureEnv) {
    env = localNamespaces(env);
    const message = batch.messages[0];
    if (!message || typeof message.body !== 'string') throw new Error('Expected a queued delivery ID');
    const id = message.body;
    const notify = (path: string) => env.NOTIFY.fetch(`https://completion.example.test${path}`, {
      method: 'POST', body: JSON.stringify({ id, queueId: message.id, attempts: message.attempts }),
    });
    const control = await notify('/before-queue');
    if (control.status === 202) {
      await env.DIRECTORY.prepare('UPDATE deliveries SET attempts = 7 WHERE id = ?').bind(id).run();
      const directory = env.DIRECTORY;
      const prepare = (sql: string) => {
        if (sql.startsWith("UPDATE deliveries SET state = 'done'")) throw new Error('D1 completion unavailable');
        return directory.prepare(sql);
      };
      await handleQueue(batch, { ...env, DIRECTORY: new Proxy(directory, {
        get(target, key) {
          if (key === 'prepare') return prepare;
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) });
    } else {
      await handleQueue(batch, env);
    }
    await notify('/after-queue');
  },
};
