import { DurableObject } from 'cloudflare:workers';
import { workspaceMailBucket } from './directory.ts';
import { mailObjects } from './mail-objects.ts';
import { MailboxWork } from './mailbox-work.ts';
import { parseObjectKey, type ObjectKind } from './object-key.ts';
import { DELIVERY_HOLDER, Outbox } from './outbox.ts';
import { RETENTION_MS } from './reconcile.ts';
import { MESSAGE_HOLDER, PROVISIONAL_TTL, REVIEW_MS, SweepLedger, type ConfirmAnswer, type ConfirmEntry, type HoldTarget,
  type SendHolders, type SendRegistration, type SendReleaseMode } from './sweep-ledger.ts';
import { enabled, type Env } from './worker.ts';

const DISABLED_RECHECK_MS = 24 * 60 * 60_000;

export class Sweeper extends DurableObject<Env> {
  private readonly alarms = new MailboxWork();

  private ledger(): SweepLedger {
    if (!enabled(this.env)) throw new Error('Mail backend is disabled');
    return new SweepLedger(this.ctx.storage);
  }

  private async arm(at: number) {
    const scope = this.ctx.id.name;
    if (!scope) throw new Error('Sweeper workspace name missing');
    workspaceMailBucket(scope);
    if (!await this.ctx.storage.get('sweepWorkspace')) await this.ctx.storage.put('sweepWorkspace', scope);
    const pending = await this.ctx.storage.getAlarm();
    if (pending === null || pending > at) await this.ctx.storage.setAlarm(at);
  }

  async register(kind: ObjectKind, digest: string, holder: string): Promise<string> {
    return this.reference(holder, (ledger, now) => ledger.register(kind, digest, holder, now));
  }
  async hold(key: string, holder: string): Promise<void> {
    await this.reference(holder, (ledger, now) => ledger.hold(key, holder, now));
  }
  private async reference<T>(holder: string, write: (ledger: SweepLedger, now: number) => T): Promise<T> {
    const ledger = this.ledger();
    if (!holder.startsWith(DELIVERY_HOLDER)) return write(ledger, Date.now());
    return this.alarms.run(async () => {
      const now = Date.now();
      const due = Math.min(now + REVIEW_MS, ledger.nextSweepAt() ?? Infinity);
      await this.arm(this.env.MAIL_SWEEP_ENABLED === 'on' ? due : Math.max(due, now + DISABLED_RECHECK_MS));
      return write(ledger, now);
    });
  }
  async holdProvisional(target: HoldTarget, holder: string): Promise<string> {
    const ledger = this.ledger();
    return this.alarms.run(async () => {
      const now = Date.now();
      const due = Math.min(now + PROVISIONAL_TTL, ledger.nextSweepAt() ?? Infinity);
      await this.arm(this.env.MAIL_SWEEP_ENABLED === 'on' ? due : Math.max(due, now + DISABLED_RECHECK_MS));
      return ledger.holdProvisional(target, holder, now);
    });
  }
  async confirm(entries: ConfirmEntry[]): Promise<ConfirmAnswer[]> { return this.ledger().confirm(entries, Date.now()); }
  async release(key: string, holder: string, caseRetention = false): Promise<void> {
    const deletedMessage = holder.startsWith(MESSAGE_HOLDER);
    if (caseRetention && (this.ctx.id.name !== this.env.MAIL_STAFF_WORKSPACE_ID || !deletedMessage)) {
      throw new Error('Invalid case retention release');
    }
    const ledger = this.ledger();
    await this.alarms.run(async () => {
      const now = Date.now();
      if (deletedMessage || parseObjectKey(key)) {
        const due = Math.min(caseRetention ? now : now + RETENTION_MS, ledger.nextSweepAt() ?? Infinity);
        await this.arm(this.env.MAIL_SWEEP_ENABLED === 'on' ? due : Math.max(due, now + DISABLED_RECHECK_MS));
      }
      if (deletedMessage) ledger.releaseDeletedMessage(holder, now, caseRetention);
      else ledger.release(key, holder, now);
    });
  }

  async releaseTombstoned(key: string, holder: string): Promise<void> {
    const ledger = this.ledger();
    await this.alarms.run(async () => {
      const now = Date.now();
      if (parseObjectKey(key)) {
        const due = Math.min(now + RETENTION_MS, ledger.nextSweepAt() ?? Infinity);
        await this.arm(this.env.MAIL_SWEEP_ENABLED === 'on' ? due : Math.max(due, now + DISABLED_RECHECK_MS));
      }
      ledger.retire(key, holder, now);
    });
  }

  async registerSend(mailbox: string, sendId: string, digest: string, holders: SendHolders): Promise<SendRegistration> {
    return this.ledger().registerSend(mailbox, sendId, digest, holders, Date.now());
  }
  async releaseSend(mailbox: string, sendId: string, mode: SendReleaseMode): Promise<void> {
    const ledger = this.ledger();
    await this.alarms.run(async () => {
      const now = Date.now();
      const due = Math.min(now + RETENTION_MS, ledger.nextSweepAt() ?? Infinity);
      await this.arm(this.env.MAIL_SWEEP_ENABLED === 'on' ? due : Math.max(due, now + DISABLED_RECHECK_MS));
      ledger.releaseSend(mailbox, sendId, mode, now);
    });
  }

  async rearm(): Promise<void> {
    const ledger = this.ledger();
    await this.alarms.run(async () => {
      const next = ledger.nextSweepAt();
      if (next !== null) await this.arm(next);
    });
  }

  async alarm() {
    if (!enabled(this.env)) {
      const next = new SweepLedger(this.ctx.storage).nextSweepAt();
      if (next !== null) await this.ctx.storage.setAlarm(Math.max(Date.now() + DISABLED_RECHECK_MS, next));
      return;
    }
    const ledger = this.ledger();
    if (this.env.MAIL_SWEEP_ENABLED !== 'on') {
      await this.alarms.run(async () => {
        const next = ledger.nextSweepAt();
        if (next === null) await this.ctx.storage.deleteAlarm();
        else await this.ctx.storage.setAlarm(Math.max(Date.now() + DISABLED_RECHECK_MS, next));
      });
      return;
    }
    const workspace = await this.ctx.storage.get<string>('sweepWorkspace');
    if (!workspace) return;
    const now = Date.now();
    await this.alarms.run(() => this.ctx.storage.setAlarm(now + 60_000));
    await ledger.sweep(now, mailObjects(this.env, workspace).deleteGeneration, Date.now);
    await this.reviewDeliveries(ledger).catch(() => console.error({ code: 'delivery_hold_review_failed' }));
    await this.alarms.run(async () => {
      const next = ledger.nextSweepAt();
      if (next === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, next));
    });
  }

  // The delivery row decides, not the clock. A clock alone would also run out for mail that is still waiting to be delivered.
  private async reviewDeliveries(ledger: SweepLedger): Promise<void> {
    const reviews = ledger.takeReviews(Date.now());
    if (!reviews.length) return;
    const id = (holder: string) => holder.slice(DELIVERY_HOLDER.length);
    const open = await new Outbox(this.env.DIRECTORY).open(reviews.map(({ holder }) => id(holder)));
    for (const review of reviews) if (!open.has(id(review.holder))) ledger.releaseReviewed(review, Date.now());
  }
}
