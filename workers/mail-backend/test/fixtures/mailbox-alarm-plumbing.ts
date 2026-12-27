import { DurableObject } from 'cloudflare:workers';
import { Mailbox } from '../../src/mailbox-do.ts';
import { MailboxIndex } from '../../src/mailbox-index.ts';
import { MailboxRecovery, readyLife, restoringLife, SNAPSHOT_INTERVAL_MS, type Lifecycle, type MailboxManifest } from '../../src/mailbox-recovery.ts';
import { Outbox } from '../../src/outbox.ts';
import type { Env } from '../../src/worker.ts';

const scope = { workspaceId: 'workspace', mailboxId: 'mailbox' };

export type CrashPoint = 'page' | 'manifest' | 'committed' | 'marked' | 'listed' | 'deleted';
// Module state outlives the instance that a crash aborts.
let crashAt: CrashPoint | null = null;
const crashes: CrashPoint[] = [];
let onMarked: (() => Promise<void>) | null = null;
let beforeMark: (() => Promise<void>) | null = null;
let afterMark: (() => Promise<void>) | null = null;
let marksPatched = false;
const realNow = Date.now;

export class AlarmPlumbing extends Mailbox {
  private readonly trace: { snapshot: boolean; failures: number; lists: number; rival: string; takeover: string; hold: boolean; barrierAtRead: boolean;
    held: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };

  constructor(ctx: DurableObjectState, env: Env) {
    const trace = { snapshot: false, failures: 0, lists: 0, rival: '', takeover: '', hold: false, barrierAtRead: false,
      held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const state = env.MAIL_STATE;
    const crash = async (point: CrashPoint) => {
      if (crashAt !== point) return;
      crashAt = null;
      crashes.push(point);
      await ctx.storage.sync();
      ctx.abort('Synthetic crash');
      await new Promise(() => {});
    };
    const markBackedUp = Outbox.prototype.markBackedUp;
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
      const replaced = crashAt === 'manifest' && key.endsWith('/manifest.json')
        ? await (await state.get(key))?.json<MailboxManifest>() : undefined;
      const written = await state.put(key, body, options);
      if (key.includes('/snapshots/')) await crash('page');
      const switched = key.endsWith('/manifest.json') && (JSON.parse(body) as MailboxManifest).snapshot_key;
      if (written && trace.takeover && switched) {
        const manifest = JSON.parse(body) as MailboxManifest;
        await state.put(key, JSON.stringify({ ...manifest, incarnation: trace.takeover, rev: manifest.rev + 1 }));
        trace.takeover = '';
      }
      if (written && replaced && switched && switched !== replaced.snapshot_key) await crash('manifest');
      return written;
    }) as R2Bucket['put'];
    super(ctx, { ...env, MAIL_STATE: { put, get: (async (key: string) => {
      const found = await state.get(key);
      if (trace.barrierAtRead && key.endsWith('/manifest.json')) {
        trace.barrierAtRead = false;
        await this.commitBarrier();
        return state.get(key);
      }
      return found;
    }) as R2Bucket['get'],
      list: async options => {
        trace.lists++;
        const page = await state.list(options);
        await crash('listed');
        return page;
      },
      delete: async keys => {
        await state.delete(keys);
        await crash('deleted');
      } } as R2Bucket });
    this.trace = trace;
    if (!marksPatched) {
      marksPatched = true;
      Outbox.prototype.markBackedUp = async function (...args) {
        await beforeMark?.();
        await markBackedUp.apply(this, args);
        const marked = onMarked;
        onMarked = null;
        await marked?.();
        await afterMark?.();
      };
    }
    beforeMark = () => crash('committed');
    afterMark = () => crash('marked');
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

  private readonly instance = crypto.randomUUID();

  async crashNextAt(point: CrashPoint) { crashAt = point; }

  async crashState() { return JSON.stringify({ instance: this.instance, pending: crashAt, crashes }); }

  async freezeClock(at: number | null) { Date.now = at === null ? realNow : () => at; }

  private async commitBarrier() {
    this.localIndex().setLabel('barrier', 'barrier');
    if (!await this.publishBarrier()) throw new Error('Barrier did not publish');
  }

  async commitBarrierBeforeCleanup(at: 'mark' | 'manifest read') {
    onMarked = at === 'mark' ? () => this.commitBarrier() : async () => { this.trace.barrierAtRead = true; };
  }

  async dropCleanupCursor() { return this.ctx.storage.delete('backupCleanup'); }

  async patchLifecycle(patch: Record<string, unknown>) {
    this.ctx.storage.sql.exec('UPDATE lifecycle SET value = json_patch(value, ?) WHERE id = 1', JSON.stringify(patch));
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
