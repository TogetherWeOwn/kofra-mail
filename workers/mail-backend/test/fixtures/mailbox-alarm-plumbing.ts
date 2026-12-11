import { DurableObject } from 'cloudflare:workers';
import { Mailbox } from '../../src/mailbox-do.ts';
import { MailboxIndex } from '../../src/mailbox-index.ts';
import { MailboxRecovery, readyLife, restoringLife, SNAPSHOT_INTERVAL_MS, type Lifecycle, type MailboxManifest } from '../../src/mailbox-recovery.ts';
import type { Env } from '../../src/worker.ts';

const scope = { workspaceId: 'workspace', mailboxId: 'mailbox' };

export class AlarmPlumbing extends Mailbox {
  private readonly trace: { snapshot: boolean; failures: number; lists: number; rival: string; takeover: string; hold: boolean;
    held: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };

  constructor(ctx: DurableObjectState, env: Env) {
    const trace = { snapshot: false, failures: 0, lists: 0, rival: '', takeover: '', hold: false,
      held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const state = env.MAIL_STATE;
    const put = (async (key: string, body: string, options?: R2PutOptions) => {
      if (trace.snapshot && key.includes('/snapshots/')) {
        trace.failures++;
        throw new Error('Synthetic snapshot failure');
      }
      if (trace.rival && key.endsWith('/head.json')) {
        await state.put(`${key.slice(0, key.indexOf('/snapshots/'))}/manifest.json`, trace.rival);
        trace.rival = '';
      }
      if (trace.hold && key.includes('/deltas/')) {
        trace.hold = false;
        trace.held.resolve();
        await trace.release.promise;
      }
      const written = await state.put(key, body, options);
      const switched = key.endsWith('/manifest.json') && (JSON.parse(body) as MailboxManifest).snapshot_key;
      if (written && trace.takeover && switched) {
        const manifest = JSON.parse(body) as MailboxManifest;
        await state.put(key, JSON.stringify({ ...manifest, incarnation: trace.takeover, rev: manifest.rev + 1 }));
        trace.takeover = '';
      }
      return written;
    }) as R2Bucket['put'];
    super(ctx, { ...env, MAIL_STATE: { put, get: ((key: string) => state.get(key)) as R2Bucket['get'],
      list: options => { trace.lists++; return state.list(options); },
      delete: keys => state.delete(keys) } as R2Bucket });
    this.trace = trace;
  }

  private localIndex() {
    return new MailboxIndex(this.ctx.storage, {
      get: async () => { throw new Error('Unexpected raw fetch'); }, put: async () => {},
      register: async () => { throw new Error('Unexpected object registration'); }, hold: async () => {}, release: async () => {},
    }, this.ctx.id.toString());
  }

  async setup(mode: 'ready' | 'missing' | 'restoring') {
    const index = this.localIndex();
    const now = Date.now();
    const incarnation = crypto.randomUUID();
    index.setLifecycle({ state: 'init', scope, incarnation });
    let life: Lifecycle;
    if (mode === 'ready') {
      const etag = await new MailboxRecovery(index, this.env.MAIL_STATE, this.ctx.id.toString()).create(incarnation);
      if (!etag) throw new Error('Fixture manifest exists');
      life = { ...readyLife(scope, incarnation, etag, 1, now), nextSnapshotAt: 0,
        lastSnapshotAt: now - 2 * SNAPSHOT_INTERVAL_MS - 1000 };
    } else {
      life = mode === 'missing' ? { state: 'missing', scope, incarnation, since: now, failures: 0 }
        : restoringLife(scope, incarnation, now);
    }
    index.setLifecycle(life);
    return this.ctx.id.toString();
  }

  override async alarm() {}
  async run(failSnapshot = false) {
    this.trace.snapshot = failSnapshot;
    this.trace.failures = 0;
    this.trace.lists = 0;
    try { await super.alarm(); } finally { this.trace.snapshot = false; }
    return this.trace.failures;
  }

  async listCalls() { return this.trace.lists; }

  async rivalManifestAtNextSnapshotHead(body: string) { this.trace.rival = body; }

  async takeoverAfterNextSnapshotSwitch(incarnation: string) { this.trace.takeover = incarnation; }

  async holdNextDeltaPut() { this.trace.hold = true; }
  async deltaPutHeld() { await this.trace.held.promise; }
  async releaseDeltaPut() { this.trace.release.resolve(); }
  async publishBarrier() { return this.publishThrough(this.localIndex().journal.revision(), false); }

  async reincarnate() {
    const incarnation = crypto.randomUUID();
    this.ctx.storage.sql.exec('UPDATE lifecycle SET value = ? WHERE id = 1', JSON.stringify(restoringLife(scope, incarnation, Date.now())));
    return incarnation;
  }

  async lifecycle() { return this.localIndex().lifecycle<Lifecycle>(); }

  async conflict() {
    const life = this.localIndex().lifecycle<Lifecycle>();
    return life?.state === 'ready' ? life.conflict ?? null : 'not ready';
  }

  async obligations() {
    return JSON.stringify(this.ctx.storage.sql.exec('SELECT code, since, sent_at FROM mailbox_alerts ORDER BY code').toArray());
  }

  async labels() { return JSON.stringify(this.ctx.storage.sql.exec('SELECT id, name FROM labels ORDER BY id').toArray()); }

  async addLabel(id: string) { this.localIndex().setLabel(id, id); }

  async seedLabels(count: number) {
    const index = this.localIndex();
    for (let i = 0; i < count; i++) index.setLabel(`label-${i}`, `Label ${i}`);
  }

  async setSnapshotDeadline(at: number) {
    const index = this.localIndex();
    const life = index.lifecycle<Lifecycle>();
    if (life?.state !== 'ready') throw new Error('Expected a ready fixture');
    index.setLifecycle({ ...life, nextSnapshotAt: at });
  }

  async alarmAt() { return this.ctx.storage.getAlarm(); }
}

export class UnusedSweeper extends DurableObject {}
export { FixtureMailbox, FixtureSweeper } from './mailbox-worker.ts';

export default {};
