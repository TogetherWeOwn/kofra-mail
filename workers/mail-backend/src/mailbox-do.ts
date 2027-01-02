import { mailInvocation } from './failures.ts';
import { DurableObject } from 'cloudflare:workers';
import type { Operation } from '../../../contracts/mail-api/src/service.ts';
import { MailApiError } from '../../../contracts/mail-api/src/errors.ts';
import { MailboxApi, isIdempotentCreate, mailApiMutation, type MailboxApiOptions, type MailboxApiResult, type MailContentResult, type PreparedApiKey } from './mailbox-api.ts';
import { checkReplayInput, createQuery, readMailboxJson, type HttpMailboxWrite } from './mailbox-http-write.ts';
import { ApiFault, canonical, cursorPosition, fail, isId, makeCursor, pageLimit, utf8 } from './mailbox-api-input.ts';
import { apiKey, clearApiKey, fingerprintOf, ownsApiKey, replayApiKey, reserveApiKey, resultEvent, scheduleResult } from './mailbox-api-idempotency.ts';
import { idemExpiry, uploadExpiry } from './mailbox-expiry.ts';
import { CASE_EXPIRY, caseExpiry } from './mailbox-cases.ts';
import { IDEM_EXPIRY, IN_PROGRESS_TTL_MS, UPLOAD_EXPIRY, UPLOAD_TTL_MS, readUpload, uploadMediaType, uploadName, wireUpload, type UploadBody } from './mailbox-upload.ts';
import { contentRecord, type MailboxContentRecord } from './mailbox-api-messages.ts';
import { ObjectMissingError } from './object-errors.ts';
import { MailParseRefused } from './bounded-mime.ts';
import { mailAlert, type MailboxAlertCode } from './alerts.ts';
import { MailAlerts } from './mail-alerts.ts';
import { isSendEventCode, sendAlertEnvironment, stageSendEvent, suppressionOccurrence, type SendEventCode } from './send-alert-events.ts';
import { mailObjects } from './mail-objects.ts';
import { filenameBatch, IndexPending, MailboxIndex, PermanentMailError, reindexAttachmentNames, storedLifecycle } from './mailbox-index.ts';
import {
  BackupConflict, FLAGS_FLUSH_MS, MailboxRecovery, PUBLISH_BUDGET_MS, readyLife, restoringLife, SETTINGS_FLUSH_MS, SNAPSHOT_INTERVAL_MS,
  type CleanupCursor, type Lifecycle, type ReadyLife, type RestoringLife, type Scope,
} from './mailbox-recovery.ts';
import {
  JOURNAL_FLUSH, JOURNAL_FLUSH_REF, TIMER_BATCH, TIMER_HANDLER_BUDGET_MS, TIMER_LEASE_MS, TIMER_RETRY_MS, TIMER_RUN_BUDGET_MS, TimerTable,
  validTimerKind, type TimerKind, type TimerRow, type TimerRun,
} from './mailbox-timers.ts';
import { MailboxWork } from './mailbox-work.ts';
import { defaultMimeBuilders, type SendMimeBuilders } from './mailbox-send-mime.ts';
import { markSendHeld, SendApi, sendDrive, sendRequestFor, type SendCommit, type SendPorts, type SendStep } from './mailbox-send.ts';
import { SEND_DRIVE, sendRow, UnpublishedSend, unpublishedProgress, validSendId } from './mailbox-send-store.ts';
import { SendStalls } from './mailbox-send-stalls.ts';
import {
  SendDispatcher, CLOCK_SKEW_MS, type AbandonAnswer, type AuthorizeAnswer, type ClaimAnswer, type DelayAnswer, type MarkAnswer, type ProviderResult,
  type AuthorizeStep, type ReportAnswer, type RequestAnswer, type StoredAnswer,
} from './mailbox-send-dispatch.ts';
import { accountSendQuota, validFence, type QuotaPort, type SendFence } from './mailbox-send-quota.ts';
import { HANDOFF_CALL_MS, type HandoffPorts, type HandoffStep } from './internal-handoff.ts';
import { isDeliveryId, Outbox, PRUNE_PAGE } from './outbox.ts';
import { isLinkId, linkTestExpirySeconds, linkTokenHash } from './file-links.ts';
import { isLinkUploadId } from './link-values.ts';
import { LINK_UPLOAD_OPS, linkObject, linkUploadGate, objectMultipart, runLinkUpload, storedLink } from './link-uploads.ts';
import { matchesLinkIdentity, type LinkIdentity } from '../../../packages/link-storage/src/multipart.ts';
import type { LinkDatabase } from '../../../packages/link-storage/src/store.ts';
import { chargeLink, fileLink, linkBudget, linkPage, linkRow, linkStateEvent, linkTarget, liveLink, type ChargeAnswer, type LinkTarget } from './mailbox-links.ts';
import type { LinkDisposition } from './link-sweep.ts';
import { sha256 } from './bytes.ts';
import { RETENTION_MS } from './reconcile.ts';
import { mailNamespace, staffInboxOperation, staffInboxScope, staffInboxThreadChange } from './staff-inbox.ts';
import { enabled, type Env } from './worker.ts';
import { mailboxName } from './mailbox-name.ts';
import { enableRustMime, enableRustSendMime } from './rust-mime.ts';
import { enableRustContract } from './rust-contract.ts';

export type MailboxDeliveryResult = 'indexed' | 'deferred' | 'rejected';

const HELD_RECHECK_MS = 15 * 60_000;
const FILENAME_REINDEX = 'filename_reindex';
const COPY_SEARCH = 'copy_search';
type TimerClaim = TimerRow & { token: string; until: number; retained?: boolean };
const thenable = (value: unknown): value is PromiseLike<unknown> => typeof (value as { then?: unknown } | null)?.then === 'function';
const ALERT_COOLDOWN_MS = 24 * 60 * 60_000;
const MAX_FAILURE_BACKOFF_MS = 15 * 60_000;
const RESTORE_RESTART_ALERT = 3;
const backoff = (failures: number) => Math.min(MAX_FAILURE_BACKOFF_MS, 5_000 * 2 ** Math.min(Math.max(failures, 1) - 1, 16));

export class Mailbox extends DurableObject<Env> {
  private readonly work = new MailboxWork();
  private readonly backups = new MailboxWork();
  private readonly uploads = new MailboxWork();
  private readonly jsonWrites = new MailboxWork();
  protected restoreSliceMs = 10_000;
  protected reindexBatch = 16;
  private wakeRequested = false;
  private readonly timerKinds = new Map<string, TimerKind>([[JOURNAL_FLUSH, { run: async () => { await this.runLaneIfDue(); } }]]);
  private readonly inFlight = new Map<string, { started: number; id: string; token: string }>();
  private laneMoved: PromiseWithResolvers<void> | null = null;
  protected readonly publishes = new MailboxWork();
  protected sendMime: SendMimeBuilders = defaultMimeBuilders();
  protected timerHandlerBudgetMs = TIMER_HANDLER_BUDGET_MS;
  protected timerRunBudgetMs = TIMER_RUN_BUDGET_MS;
  protected timerRetryMs = TIMER_RETRY_MS;
  protected holderIoBudgetMs = PUBLISH_BUDGET_MS;
  protected barrierBudgetMs = PUBLISH_BUDGET_MS;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    enableRustMime(env.MAIL_RUST_PARSE);
    enableRustSendMime(env.MAIL_RUST_SEND_MIME);
    enableRustContract(env.MAIL_RUST_CONTRACT);
    const outbound = env.MAIL_DRAFT_UPLOADS_ENABLED === 'on';
    const ports = {
      sql: ctx.storage.sql,
      ready: () => {
        const life = storedLifecycle<Lifecycle>(ctx.storage);
        if (life?.state === 'ready') return { incarnation: life.incarnation, index: this.index(life.scope.workspaceId) };
      },
      journalDue: (timers: TimerTable) => {
        if (this.lowerJournal(timers, this.timerNow() + SETTINGS_FLUSH_MS - PUBLISH_BUDGET_MS)) this.laneMoved?.resolve();
      },
    };
    const register = (kind: string, handler: TimerKind) => this.registerTimerKind(kind, {
      ...handler,
      run: outbound ? handler.run : timer => timer.local(timers => {
        const due = timers.due(kind, timer.ref);
        if (this.lifecycleState() === 'ready' && due !== null && due <= timer.now + this.timerRetryMs) {
          timers.set(kind, timer.ref, timer.now + HELD_RECHECK_MS);
        }
      }),
    });
    register(UPLOAD_EXPIRY, uploadExpiry(ports));
    this.registerTimerKind(IDEM_EXPIRY, idemExpiry(ports, outbound, HELD_RECHECK_MS));
    this.registerTimerKind(CASE_EXPIRY, caseExpiry(ctx.storage.sql, ports.ready, ports.journalDue));
    // Keep only the last batch's part counts (at most two) while its checkpoint
    // is failing. Raw keys identify immutable originals. Eviction just rechecks them.
    let pendingParts: { incarnation: string; counts: Map<string, number> } | undefined;
    this.registerTimerKind(FILENAME_REINDEX, {
      run: async timer => {
        const plan = await timer.local(() => {
          const ready = ports.ready();
          if (ready) return { ...ready, batch: filenameBatch(ctx.storage.sql) };
        });
        if (!plan) return;
        const previous = pendingParts?.incarnation === plan.incarnation ? pendingParts.counts : undefined;
        const counts = new Map<string, number>();
        for (const row of plan.batch.rows) {
          if (row.kept !== null) continue;
          row.kept = previous?.get(row.raw_key) ?? await plan.index.visibleParts(row.raw_key);
          if (row.kept !== null) counts.set(row.raw_key, row.kept);
        }
        pendingParts = { incarnation: plan.incarnation, counts };
        await timer.local(timers => {
          if (ports.ready()?.incarnation !== plan.incarnation) return;
          const more = reindexAttachmentNames(ctx.storage.sql, plan.batch, timer.now);
          if (more === undefined) return;
          if (more) timers.set(FILENAME_REINDEX, timer.ref, timer.now + (more === 'retry' ? this.timerRetryMs : 1000));
          else timers.delete(FILENAME_REINDEX, timer.ref);
        });
        pendingParts = undefined;
      },
    });
    this.registerTimerKind(COPY_SEARCH, {
      run: async timer => {
        const next = await this.work.run(async () => {
          const index = ports.ready()?.index;
          const messageId = index?.messageIdFor(timer.ref);
          return index && messageId ? index.recordCopies(messageId) : null;
        });
        await timer.local(timers => {
          if (next) timers.set(COPY_SEARCH, timer.ref, timer.now);
          else timers.delete(COPY_SEARCH, timer.ref);
        });
      },
    });
    const sending = env.MAIL_SEND_ENABLED === 'on';
    const drive = sendDrive(this.sendPorts());
    this.registerTimerKind(SEND_DRIVE, {
      ...drive,
      run: sending ? drive.run : timer => timer.local(timers => {
        const due = timers.due(SEND_DRIVE, timer.ref);
        if (this.lifecycleState() === 'ready' && due !== null && due <= timer.now + this.timerRetryMs) {
          timers.set(SEND_DRIVE, timer.ref, timer.now + HELD_RECHECK_MS);
          markSendHeld(ctx.storage.sql, timer.ref);
        }
      }),
    });
    void ctx.blockConcurrencyWhile(() => mailInvocation('mailbox_startup', () => this.adoptArmedAlarm()));
  }

  private async adoptArmedAlarm(): Promise<void> {
    // Existing timers must still be adopted on startup. A cold content lookup
    // must not install a new schema or schedule filename work.
    const { sql } = this.ctx.storage;
    const existing = sql.exec("SELECT 1 FROM sqlite_schema WHERE name = 'lifecycle'").toArray().length;
    const state = existing ? this.lifecycleState() : storedLifecycle<Lifecycle>(this.ctx.storage)?.state;
    const armed = await this.ctx.storage.getAlarm();
    const timers = this.timerTable();
    const earliest = timers.earliest();
    if (armed !== null && (earliest === null ? !!state && state !== 'init' : armed < earliest)) {
      timers.lower(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, armed);
    }
    if (!enabled(this.env)) return;
    const due = timers.earliest();
    if (due !== null && (armed === null || armed > due)) await this.ctx.storage.setAlarm(due);
  }

  protected sendPorts(): SendPorts {
    const self = this;
    return {
      sql: this.ctx.storage.sql,
      ready: () => {
        const life = storedLifecycle<Lifecycle>(this.ctx.storage);
        if (life?.state !== 'ready') return;
        return { incarnation: life.incarnation, index: this.index(life.scope.workspaceId),
          scope: { ...life.scope, holderScope: this.ctx.id.toString() }, epoch: life.epoch ?? 0, restoredAt: life.restoredAt ?? 0 };
      },
      local: this.local,
      publishThrough: seq => this.publishThrough(seq),
      journalDue: timers => this.journalDue(timers),
      sweeper: workspaceId => this.sweeper(workspaceId),
      get directory() { return self.env.DIRECTORY; },
      get queue() { return self.env.SEND; },
      get mime() { return self.sendMime; },
      put: (workspaceId, key, bytes) => mailObjects(this.env, workspaceId).put(key, bytes),
      get dispatcher() { return self.sendDispatcher(); },
      quota: () => this.sendQuota(),
      alert: code => this.sendOperatorEvent(code),
      checkpoint: step => this.sendCheckpoint(step),
      get handoff() { return self.handoffPorts(); },
      get linkRoutes() { return self.linkRouteDatabase(); },
      linkFloorMs: typeof linkTestExpirySeconds(this.env) === 'number' ? 30_000 : undefined,
      headLink: async (scope, link) => {
        if (!link.uploadId) return false;
        const db = this.linkDatabase();
        const row = await linkObject(db, scope.workspaceId, scope.mailboxId, link.uploadId);
        if (!row || row.state === 'retiring' || row.state === 'deleted' || row.object_key !== link.key || row.fingerprint !== link.fingerprint) return false;
        const head = await (await objectMultipart(db, this.env, row)).head();
        return !!head && head.size === link.size && matchesLinkIdentity({ etag: row.etag, version: row.version_id }, head);
      },
      clock: () => this.mailApiNow(),
    };
  }

  protected linkRouteDatabase(): D1Database { return this.env.DIRECTORY; }

  protected handoffPorts(): HandoffPorts {
    return {
      db: this.handoffDatabase(),
      sweeper: workspaceId => this.sweeper(workspaceId),
      put: (workspaceId, key, bytes) => mailObjects(this.env, workspaceId).put(key, bytes),
      enqueue: async id => { await this.env.DELIVER?.send(id); },
      checkpoint: step => this.handoffCheckpoint(step),
      callMs: this.handoffCallMs,
    };
  }

  protected handoffCallMs = HANDOFF_CALL_MS;

  protected handoffDatabase(): D1Database { return this.env.DIRECTORY; }
  protected async handoffCheckpoint(_step: HandoffStep): Promise<void> {}

  protected sendQuota(): QuotaPort | undefined {
    const { SEND_QUOTA } = this.env;
    return SEND_QUOTA && accountSendQuota(SEND_QUOTA);
  }

  private sendDispatcher(): SendDispatcher {
    return new SendDispatcher({
      sql: this.ctx.storage.sql,
      ready: scope => this.work.run(async () => {
        if (!enabled(this.env)) throw new Error('Mail backend is disabled');
        this.verifyScope(scope);
        return this.ready(this.index(scope.workspaceId), scope);
      }),
      current: () => {
        const life = storedLifecycle<Lifecycle>(this.ctx.storage);
        if (life?.state !== 'ready') return;
        return { index: this.index(life.scope.workspaceId), epoch: life.epoch ?? 0, restoredAt: life.restoredAt ?? 0 };
      },
      local: this.local,
      exclusive: (io, step) => this.exclusiveStep(io, step),
      senderCheckpoint: phase => this.sendSenderCheckpoint(phase),
      linkFloorMs: typeof linkTestExpirySeconds(this.env) === 'number' ? 30_000 : undefined,
      beforeRecord: fence => this.sendRecordCheckpoint(fence),
      afterRecordCommit: () => this.sendRecordCommittedCheckpoint(),
      afterClaimRelease: () => this.sendReleaseCheckpoint(),
      afterResultDelete: () => this.sendResultDeleteCheckpoint(),
      afterStoredSelect: () => this.sendStoredSelectCheckpoint(),
      afterRecheckTake: () => this.sendRecheckTakeCheckpoint(),
      publishThrough: seq => this.publishThrough(seq),
      journalDue: timers => this.journalDue(timers),
      directory: this.env.DIRECTORY,
      quota: () => this.sendQuota(),
      alert: (code, occurredAt) => this.sendOperatorEvent(code, occurredAt),
      buildRequest: (record, recipients) => {
        const life = storedLifecycle<Lifecycle>(this.ctx.storage);
        const sources = () => {
          const now = storedLifecycle<Lifecycle>(this.ctx.storage);
          if (life?.state !== 'ready' || now?.state !== 'ready' || now.incarnation !== life.incarnation) throw new Error('Mailbox changed during the send request');
          return this.index(now.scope.workspaceId);
        };
        return sendRequestFor(sources, this.sendMime, record, recipients);
      },
      clockSkewMs: CLOCK_SKEW_MS,
      now: () => this.mailApiNow(),
      sending: this.env.MAIL_SEND_ENABLED === 'on',
    });
  }

  protected async sendSenderCheckpoint(_phase: 'before' | 'after'): Promise<void> {}
  protected async sendRecordCheckpoint(_fence: SendFence): Promise<void> {}
  protected async sendRecordCommittedCheckpoint(): Promise<void> {}
  protected async sendReleaseCheckpoint(): Promise<void> {}
  protected async sendResultDeleteCheckpoint(): Promise<void> {}
  protected async sendStoredSelectCheckpoint(): Promise<void> {}
  protected async sendRecheckTakeCheckpoint(): Promise<void> {}

  private exclusiveStep<A>(io: () => Promise<A>, step: (timers: TimerTable, value: A) => AuthorizeStep): Promise<AuthorizeAnswer> {
    return this.work.run(async () => {
      const value = await io();
      let result!: AuthorizeStep;
      const timers = this.timerTable();
      await this.rearm(() => {
        result = this.ctx.storage.transactionSync(() => {
          try { return step(timers, value); } finally { timers.revoke(); }
        });
      }, true);
      return typeof result === 'function' ? result() : result;
    });
  }

  async claimSend(workspaceId: string, mailboxId: string, sendId: string): Promise<ClaimAnswer> {
    return this.sendDispatcher().claim({ workspaceId, mailboxId }, sendId);
  }

  async markSend(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, recipients: number[],
    released: SendFence[]): Promise<MarkAnswer> {
    return this.sendDispatcher().mark({ workspaceId, mailboxId }, sendId, fence, recipients, released);
  }

  async authorizeDispatch(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, recipients: number[],
    quotaDayEnd: number): Promise<AuthorizeAnswer> {
    return this.sendDispatcher().authorize({ workspaceId, mailboxId }, sendId, fence, recipients, quotaDayEnd);
  }

  async sendRequest(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence): Promise<RequestAnswer> {
    return this.sendDispatcher().request({ workspaceId, mailboxId }, sendId, fence);
  }

  async recordResult(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, result: ProviderResult): Promise<ReportAnswer> {
    return this.sendDispatcher().record({ workspaceId, mailboxId }, sendId, fence, result);
  }

  async delaySend(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, cause: 'gate' | 'provider_daily',
    resetAt?: number): Promise<DelayAnswer> {
    return this.sendDispatcher().delay({ workspaceId, mailboxId }, sendId, fence, cause, resetAt);
  }


  async abandonClaim(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, retryAt: number): Promise<AbandonAnswer> {
    return this.sendDispatcher().abandon({ workspaceId, mailboxId }, sendId, fence, retryAt);
  }

  private async enqueueSendEvent(code: SendEventCode, now: number): Promise<void> {
    await new MailAlerts(this.env.DIRECTORY).recordSend(sendAlertEnvironment(this.env.MAIL_ENVIRONMENT), code, now);
  }

  private async flushSendEvent(day: number, code: string, occurredAt: number): Promise<void> {
    const suppression = suppressionOccurrence(code);
    if (suppression !== undefined) {
      await new MailAlerts(this.env.DIRECTORY).recordSuppression(sendAlertEnvironment(this.env.MAIL_ENVIRONMENT), `${this.ctx.id}:${suppression}`);
    } else if (isSendEventCode(code)) await this.enqueueSendEvent(code, occurredAt);
    this.ctx.storage.sql.exec('DELETE FROM mailbox_send_event_outbox WHERE day = ? AND code = ?', day, code);
  }

  private async sendOperatorEvent(code: SendEventCode, occurredAt = this.mailApiNow()): Promise<void> {
    try {
      const day = await this.local(timers => {
        const day = stageSendEvent(this.ctx.storage.sql, code, occurredAt);
        this.journalDue(timers);
        return day;
      });
      await this.flushSendEvent(day, code, occurredAt);
    } catch { console.error({ code: 'send_alert_store_failed' }); }
  }

  async recordSendEvent(workspaceId: string, mailboxId: string, code: unknown): Promise<void> {
    this.verifyScope({ workspaceId, mailboxId });
    if (!isSendEventCode(code)) throw new Error('Invalid send alert code');
    if (enabled(this.env) && this.env.MAIL_SEND_ENABLED === 'on') {
      sendAlertEnvironment(this.env.MAIL_ENVIRONMENT);
      await this.sendOperatorEvent(code);
    }
  }

  async recordStoredResults(workspaceId: string, mailboxId: string, sendId: string, fence?: SendFence): Promise<StoredAnswer> {
    this.verifyScope({ workspaceId, mailboxId });
    if (enabled(this.env) && fence && validFence(fence) && validSendId(sendId)) {
      const orphan = await this.env.DIRECTORY.prepare(`DELETE FROM send_results
        WHERE workspace_id = ? AND mailbox_id = ? AND send_id = ? AND fence_epoch = ? AND fence_attempt = ?
        AND NOT EXISTS (SELECT 1 FROM mailboxes WHERE workspace_id = ? AND id = ?) RETURNING 1`)
        .bind(workspaceId, mailboxId, sendId, fence.epoch, fence.attempt, workspaceId, mailboxId).first();
      if (orphan) {
        console.log({ metric: 'send_result_orphan' });
        return { status: 'none', recorded: 0 };
      }
    }
    return this.sendDispatcher().recordStored({ workspaceId, mailboxId }, sendId, fence);
  }

  protected async sendCheckpoint(_step: SendStep): Promise<void> {}

  private journalDue(timers: TimerTable): void {
    if (this.lowerJournal(timers, this.timerNow() + SETTINGS_FLUSH_MS - PUBLISH_BUDGET_MS)) this.laneMoved?.resolve();
  }

  protected async publishThrough(seq: number, wake = true): Promise<boolean> {
    const journal = () => this.ctx.storage.sql.exec<{ flushed: number }>('SELECT flushed FROM state WHERE id = 1').one().flushed;
    const deadline = Date.now() + this.barrierBudgetMs;
    for (let round = 0; round < 64 && journal() < seq; round++) {
      let progressed = false;
      try {
        const done = await this.beforeDeadline(deadline, () => this.publishes.run(async () => {
          if (journal() >= seq) { progressed = true; return true; }
          const life = storedLifecycle<Lifecycle>(this.ctx.storage);
          if (life?.state !== 'ready') return false;
          const index = this.index(life.scope.workspaceId);
          const before = journal();
          await this.recovery(index).publish(life, Date.now(), async () => { throw new Error('Barrier publishes deltas only'); }, undefined,
            { deltasOnly: true });
          progressed = journal() > before;
          return true;
        }));
        if (!done) break;
      } catch { return false; }
      if (!progressed) break;
    }
    if (journal() < seq) return false;
    if (wake) this.scheduleCoveredWake();
    return true;
  }

  private scheduleCoveredWake(): void {
    this.ctx.waitUntil(this.work.run(() => this.wakeCoveredWork()).catch(() =>
      console.error({ code: 'barrier_lane_wakeup' })));
  }

  protected async wakeCoveredWork(): Promise<void> {
    const through = this.ctx.storage.sql.exec<{ flushed: number }>('SELECT flushed FROM state WHERE id = 1').one().flushed;
    if (this.ctx.storage.sql.exec(`SELECT EXISTS (SELECT 1 FROM mailbox_pending_releases WHERE seq <= ?)
      OR EXISTS (SELECT 1 FROM mailbox_pending_confirmations WHERE seq <= ?) AS pending`, through, through).one().pending) {
      await this.lowerLane(this.timerNow() + 60_000);
    }
  }

  private async sendApi(scope: Scope, operation: 'sendDraft' | 'undoSend' | 'getSend' | 'listSends', params: Record<string, string>,
    options: MailboxApiOptions, published = false): Promise<MailboxApiResult> {
    const index = this.index(scope.workspaceId);
    const outcome = await this.work.run(async (): Promise<{ result: MailboxApiResult } | { commit: SendCommit } | { reread: number }> => {
      if (!await this.ready(index, scope)) return fail('mailbox_restoring', { retryAfterSeconds: 1 });
      const life = index.lifecycle<Lifecycle>();
      if (life?.state !== 'ready' || (operation === 'sendDraft' && index.unindexed('', 1).length)) {
        return fail('mailbox_restoring', { retryAfterSeconds: 1 });
      }
      const write = operation === 'sendDraft' || operation === 'undoSend';
      if (write) await this.armFor(SETTINGS_FLUSH_MS);
      const timers = this.timerTable();
      try {
        const api = new SendApi(index, this.ctx.storage.sql, { ...scope, holderScope: this.ctx.id.toString() }, life.incarnation, timers,
          this.sendMime, this.env.DIRECTORY, () => this.mailApiNow(), table => this.journalDue(table), this.env.LINK_HOST, linkTestExpirySeconds(this.env));
        if (operation === 'getSend' || operation === 'listSends') {
          const body = operation === 'getSend' ? api.getSend(params) : await api.listSends(params, options.cursorScope);
          const unpublished = api.unpublishedProgress('items' in body ? body.items.map(({ id }) => id) : [body.id]);
          if (!unpublished) return { result: { body } };
          return published ? fail('mailbox_restoring', { retryAfterSeconds: 1 }) : { reread: unpublished };
        }
        const key = apiKey(options.idempotencyKey);
        const pending = this.ctx.storage.sql.exec('SELECT 1 FROM mailbox_api_in_progress WHERE key = ? AND expires_at > ?', key, this.mailApiNow()).toArray();
        if (pending.length) return fail('idempotency_in_progress', { retryAfterSeconds: 1 });
        await this.assertNoLinkUploadKey(scope, key);
        if (operation === 'sendDraft') {
          const claims = this.ctx.storage.sql.exec<{ upload_id: string }>(
            'SELECT upload_id FROM mailbox_link_claims WHERE draft_id = ? AND send_id IS NULL', params.draftId ?? '').toArray();
          if (claims.length) await this.rescheduleLinkObjects(scope, claims.map(row => row.upload_id));
          return { commit: await api.sendDraft(params, options) };
        }
        return { commit: await api.undoSend(params, options) };
      } finally {
        timers.revoke();
        await this.rearm();
      }
    });
    if ('result' in outcome) return outcome.result;
    if ('reread' in outcome) {
      if (!await this.publishThrough(outcome.reread)) return { error: { code: 'mailbox_restoring', retryAfterSeconds: 1 } };
      return this.sendApi(scope, operation, params, options, true);
    }
    if (!await this.publishThrough(outcome.commit.seq, false)) return { error: { code: 'idempotency_in_progress', retryAfterSeconds: 1 } };
    const { sendId } = outcome.commit;
    const answer = () => this.work.run(async (): Promise<MailboxApiResult | { unpublished: number }> => {
      const unpublished = sendId ? unpublishedProgress(this.ctx.storage.sql, [sendId]) : 0;
      if (unpublished) return { unpublished };
      const { body, status, replayed } = await outcome.commit.answer();
      return { body, status, ...(replayed && { replayed: true }) };
    });
    let answered = answer();
    this.scheduleCoveredWake();
    for (let round = 0; round < 2; round++) {
      const result = await answered;
      if (!('unpublished' in result)) return result;
      if (round || !await this.publishThrough(result.unpublished)) break;
      answered = answer();
    }
    return { error: { code: 'idempotency_in_progress', retryAfterSeconds: 1 } };
  }

  private async linkApi(scope: Scope, operation: 'listLinks' | 'revokeLink' | 'deleteLink', params: Record<string, string>,
    options: MailboxApiOptions): Promise<MailboxApiResult> {
    const index = this.index(scope.workspaceId);
    const sql = this.ctx.storage.sql;
    const outcome = await this.work.run(async (): Promise<{ result: MailboxApiResult } | { seq: number }> => {
      if (!await this.ready(index, scope)) return fail('mailbox_restoring', { retryAfterSeconds: 1 });
      const life = index.lifecycle<Lifecycle>();
      if (life?.state !== 'ready') return fail('mailbox_restoring', { retryAfterSeconds: 1 });
      const now = this.mailApiNow();
      if (operation === 'listLinks') {
        const { cursor, ...query } = params;
        const limit = pageLimit(query.limit);
        const pageScope = await sha256(utf8(canonical([scope.workspaceId, scope.mailboxId, life.incarnation, options.cursorScope ?? null, 'listLinks', query])));
        const items = linkPage(sql, limit + 1, now, cursorPosition(cursor, pageScope));
        const more = items.length > limit;
        if (more) items.pop();
        const last = items.at(-1);
        return { result: { body: { items, nextCursor: more && last ? makeCursor(pageScope, [Date.parse(last.createdAt), last.id]) : null } } };
      }
      await this.armFor(SETTINGS_FLUSH_MS);
      let seq: number | undefined;
      try { seq = await this.commitLinkState(scope, index, params.linkId ?? '', now, operation === 'deleteLink'); }
      finally { await this.rearm(); }
      if (seq === undefined) return operation === 'deleteLink' ? { result: { status: 204 } } : fail('not_found');
      return { seq };
    });
    if ('result' in outcome) return outcome.result;
    if (!await this.publishThrough(outcome.seq)) return { error: { code: 'unavailable', retryAfterSeconds: 1 } };
    if (operation === 'deleteLink') return { status: 204 };
    const body = await this.work.run(async () => fileLink(sql, params.linkId ?? '', this.mailApiNow()));
    return body ? { body } : { error: { code: 'not_found' } };
  }

  private async commitLinkState(scope: Scope, index: MailboxIndex, linkId: string, now: number, deleting: boolean): Promise<number | undefined> {
    const sql = this.ctx.storage.sql;
    const event = linkStateEvent(sql, linkId, now, deleting);
    if (event === undefined) return undefined;
    const row = linkRow(sql, linkId);
    const uploadId = row && sendRow(sql, row.sendId)?.record.links?.[row.idx]?.uploadId;
    if (uploadId) await this.rescheduleLinkObjects(scope, [uploadId]);
    if (event === null) return index.journal.revision();
    const timers = this.timerTable();
    try {
      index.changeMany([event], () => this.journalDue(timers));
    } finally { timers.revoke(); }
    return index.journal.revision();
  }

  async linkObjectDisposition(workspaceId: string, mailboxId: string, uploadId: string): Promise<LinkDisposition> {
    const scope = { workspaceId, mailboxId };
    if (!isLinkUploadId(uploadId) || !this.scoped(scope)) return { state: 'retry' };
    const index = this.index(workspaceId), sql = this.ctx.storage.sql;
    const evaluate = () => this.work.run(async (): Promise<LinkDisposition | { publish: number; close: boolean }> => {
      if (!await this.ready(index, scope) || this.lifecycleState() !== 'ready') return { state: 'retry' };
      if (index.journal.flushed() < index.journal.revision()) return { publish: index.journal.revision(), close: false };
      const claim = sql.exec<{ send_id: string | null }>('SELECT send_id FROM mailbox_link_claims WHERE upload_id = ?', uploadId).toArray()[0];
      if (!claim) return { state: 'unused' };
      if (!claim.send_id) return { state: 'held', next: null };
      const send = sendRow(sql, claim.send_id);
      const link = send?.record.links?.find(link => link.uploadId === uploadId);
      const row = link && linkRow(sql, link.id);
      if (!send || !link || !row) return { state: 'retry' };
      if (row.revokedAt !== null || row.expiredAt !== null || (send.state === 'failed' && send.queuedSeq === null)) return { state: 'closed' };
      const now = this.mailApiNow();
      if (send.queuedSeq === null) return { state: 'held', next: now + 60_000 };
      if (link.expiresAt === null || link.expiresAt > now) return { state: 'held', next: link.expiresAt };
      await this.armFor(SETTINGS_FLUSH_MS);
      const timers = this.timerTable();
      try {
        index.changeMany([{ type: 'link_state', sendId: send.id, linkId: link.id, expiredAt: link.expiresAt }], () => this.journalDue(timers));
      } finally { timers.revoke(); await this.rearm(); }
      return { publish: index.journal.revision(), close: true };
    });
    for (let step = 0; step < 2; step++) {
      const decision = await evaluate();
      if ('state' in decision) return decision;
      if (!await this.publishThrough(decision.publish)) break;
      if (decision.close) return { state: 'closed' };
    }
    return { state: 'retry' };
  }

  private async linkIdentity(workspaceId: string, mailboxId: string, link: import('./file-links.ts').SendLink): Promise<LinkIdentity | 'gone'> {
    if (!link.uploadId) return 'gone';
    const row = await linkObject(this.linkDatabase(), workspaceId, mailboxId, link.uploadId);
    if (!row || (row.state !== 'complete' && row.state !== 'deleting') || row.object_key !== link.key || row.fingerprint !== link.fingerprint) return 'gone';
    return { etag: row.etag, version: row.version_id };
  }

  async fileLinkTarget(workspaceId: string, mailboxId: string, linkId: string, tokenHash: string): Promise<LinkTarget | { status: 'gone' | 'unavailable' }> {
    if (!enabled(this.env) || this.env.MAIL_CONTENT_ENABLED !== 'on' || !this.scoped({ workspaceId, mailboxId }) || !isLinkId(linkId)) {
      return { status: 'gone' };
    }
    if (this.lifecycleState() !== 'ready') return { status: 'unavailable' };
    const sql = this.ctx.storage.sql;
    const token = liveLink(sql, linkId, this.mailApiNow())?.link.token;
    if (!token || await linkTokenHash(token) !== tokenHash) return { status: 'gone' };
    if (this.lifecycleState() !== 'ready') return { status: 'unavailable' };
    const before = liveLink(sql, linkId, this.mailApiNow());
    if (!before) return { status: 'gone' };
    let identity;
    try { identity = await this.linkIdentity(workspaceId, mailboxId, before.link); }
    catch { return { status: 'unavailable' }; }
    if (identity === 'gone') return { status: 'gone' };
    if (this.lifecycleState() !== 'ready') return { status: 'unavailable' };
    const now = this.mailApiNow();
    const live = liveLink(sql, linkId, now);
    return live?.link.token === before.link.token ? linkTarget(live, sql, now, linkBudget(this.env), identity) : { status: 'gone' };
  }

  async chargeFileLink(workspaceId: string, mailboxId: string, linkId: string, bytes: number): Promise<ChargeAnswer | 'unavailable'> {
    if (!enabled(this.env) || this.env.MAIL_CONTENT_ENABLED !== 'on' || !this.scoped({ workspaceId, mailboxId }) || !isLinkId(linkId) ||
        !Number.isSafeInteger(bytes) || bytes < 0) return 'gone';
    if (this.lifecycleState() !== 'ready') return 'unavailable';
    const live = liveLink(this.ctx.storage.sql, linkId, this.mailApiNow());
    if (!live) return 'gone';
    try { if (await this.linkIdentity(workspaceId, mailboxId, live.link) === 'gone') return 'gone'; }
    catch { return 'unavailable'; }
    if (this.lifecycleState() !== 'ready') return 'unavailable';
    return chargeLink(this.ctx.storage.sql, linkId, bytes, this.mailApiNow(), linkBudget(this.env));
  }

  async operatorRevokeLink(workspaceId: string, mailboxId: string, linkId: string): Promise<'revoked' | 'not_found' | 'retry'> {
    const scope = { workspaceId, mailboxId };
    this.verifyScope(scope);
    const index = this.index(workspaceId);
    const seq = await this.work.run(async () => {
      if (!await this.ready(index, scope) || index.lifecycle<Lifecycle>()?.state !== 'ready') return 'retry' as const;
      await this.armFor(SETTINGS_FLUSH_MS);
      try { return await this.commitLinkState(scope, index, linkId, this.mailApiNow(), false); }
      finally { await this.rearm(); }
    });
    if (seq === 'retry') return 'retry';
    if (seq === undefined) return 'not_found';
    return await this.publishThrough(seq) ? 'revoked' : 'retry';
  }

  protected registerTimerKind(kind: string, handler: TimerKind): void {
    if (!validTimerKind(kind) || this.timerKinds.has(kind)) throw new Error('Invalid mailbox timer kind');
    this.timerKinds.set(kind, handler);
  }

  protected timerNow(): number { return Date.now(); }

  private timerTable(): TimerTable { return new TimerTable(this.ctx.storage.sql); }

  private lifecycleState(): Lifecycle['state'] | null {
    const row = this.ctx.storage.sql.exec<{ state: Lifecycle['state'] }>(
      "SELECT json_extract(value, '$.state') AS state FROM lifecycle WHERE id = 1").toArray()[0];
    return row?.state ?? null;
  }

  protected workLane<T>(operation: () => Promise<T>): Promise<T> { return this.work.run(operation); }

  private registeredKind(kind: string): void {
    if (kind === JOURNAL_FLUSH || !this.timerKinds.has(kind)) throw new Error('Unknown mailbox timer kind');
  }

  protected async setTimer(kind: string, ref: string, at: number, lowerOnly = false): Promise<void> {
    this.registeredKind(kind);
    const timers = this.timerTable();
    await this.rearm(() => {
      if (lowerOnly) timers.lower(kind, ref, at);
      else timers.set(kind, ref, at);
    });
  }

  protected async deleteTimer(kind: string, ref: string): Promise<void> {
    this.registeredKind(kind);
    const timers = this.timerTable();
    await this.rearm(() => timers.delete(kind, ref));
  }

  // Applies `write`, then arms the alarm at the earliest row (or clears it
  // when there is none). The armed alarm is read before the write, so no
  // other call can interleave between the row write and the alarm write. The
  // alarm handler forces the alarm write: a wake-up it does not set itself
  // may be cleared when it returns.
  private async rearm(write: () => void = () => {}, force = false): Promise<void> {
    const current = force ? undefined : await this.ctx.storage.getAlarm();
    write();
    const at = this.timerTable().earliest();
    if (at === null) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
    } else if (current !== at) await this.ctx.storage.setAlarm(at);
  }

  private async lowerLane(at: number): Promise<void> {
    const timers = this.timerTable();
    let moved = false;
    await this.rearm(() => { moved = this.lowerJournal(timers, at); });
    if (moved) this.laneMoved?.resolve();
  }

  private lowerJournal(timers: TimerTable, at: number): boolean {
    const before = timers.due(JOURNAL_FLUSH, JOURNAL_FLUSH_REF);
    timers.lower(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, at);
    return before === null || at < before;
  }

  private rebuildTimers(now: number): void {
    const timers = this.timerTable();
    try {
      for (const kind of this.timerKinds.values()) {
        const result: unknown = kind.rebuild?.(timers, now);
        if (thenable(result)) {
          result.then(undefined, () => {});
          throw new Error('Timer rebuilds must be synchronous');
        }
      }
    } finally {
      timers.revoke();
    }
  }

  private scoped(scope: Scope): boolean {
    const namespace = mailNamespace(this.env, scope.workspaceId, this.env.MAILBOX);
    return this.ctx.id.equals(namespace.idFromName(mailboxName(scope.workspaceId, scope.mailboxId)));
  }

  private verifyScope(scope: Scope): void {
    if (!this.scoped(scope)) throw new Error('Delivery mailbox scope mismatch');
  }

  protected mailApiNow(): number { return Date.now(); }

  async mailApi(workspaceId: string, mailboxId: string, operation: Operation, params: Record<string, string>, input: unknown,
    options: MailboxApiOptions): Promise<MailboxApiResult> {
    const scope = { workspaceId, mailboxId };
    if (!this.scoped(scope)) return { error: { code: 'not_found' } };
    if (!enabled(this.env)) return { error: { code: 'not_implemented' } };
    if (this.env.MAIL_LOCAL_API !== 'on') {
      const staff = staffInboxScope(this.env);
      if (staff?.workspaceId !== workspaceId || staff.mailboxId !== mailboxId || !staffInboxOperation(operation)) {
        return { error: { code: 'not_implemented' } };
      }
      if (operation === 'updateThreads' && !staffInboxThreadChange(input)) return { error: { code: 'forbidden' } };
    }
    const now = this.mailApiNow();
    const outbound = this.env.MAIL_DRAFT_UPLOADS_ENABLED === 'on';
    if (!outbound && (operation === 'createUpload' || operation === 'deleteUpload')) return { error: { code: 'not_implemented' } };
    try {
      if ((isIdempotentCreate(operation) || operation === 'createLinkUpload') && isId(options.idempotencyKey) && storedLifecycle<Lifecycle>(this.ctx.storage)?.state === 'ready' &&
          this.ctx.storage.sql.exec(`SELECT 1 FROM mailbox_api_in_progress p WHERE p.key = ? AND p.expires_at > ?
            AND NOT EXISTS (SELECT 1 FROM mailbox_api_idempotency r WHERE r.key = p.key AND r.expires_at > ?)`,
          options.idempotencyKey, now, now).toArray().length) {
        return { error: { code: 'idempotency_in_progress', retryAfterSeconds: 1 } };
      }
      if (operation === 'sendDraft' || operation === 'undoSend' || operation === 'getSend' || operation === 'listSends') {
        if (this.env.MAIL_SEND_ENABLED !== 'on') return { error: { code: 'not_implemented' } };
        return await this.sendApi(scope, operation, params, options);
      }
      if (operation === 'listLinks' || operation === 'revokeLink' || operation === 'deleteLink') return await this.linkApi(scope, operation, params, options);
      if (operation === 'createLinkUpload') return await this.createRegisteredLinkUpload(scope, input, options, now);
      if (LINK_UPLOAD_OPS.has(operation)) return { error: { code: 'feature_unavailable' } };
      const http = options.httpWrite;
      if (operation === 'createUpload') return await this.createUpload(scope, params, http ?? input as UploadBody, options.idempotencyKey, now, http);
      if (http && (operation === 'createDraft' || operation === 'createLabel')) {
        return await this.createJsonWrite(scope, operation, http, options, now);
      }
      try {
        const { publishCaseThrough, ...result } = await this.executeMailApi(scope, operation, params, input, options);
        if (publishCaseThrough !== undefined && !await this.publishThrough(publishCaseThrough)) {
          return { error: { code: 'unavailable', retryAfterSeconds: 1 } };
        }
        return result;
      }
      catch (error) {
        if (!(error instanceof UnpublishedSend)) throw error;
        if (!await this.publishThrough(error.seq)) return { error: { code: 'mailbox_restoring', retryAfterSeconds: 1 } };
        try { return await this.executeMailApi(scope, operation, params, input, options); }
        catch (retry) {
          if (retry instanceof UnpublishedSend) return { error: { code: 'mailbox_restoring', retryAfterSeconds: 1 } };
          throw retry;
        }
      }
    } catch (error) {
      if (error instanceof ApiFault) return { error: error.problem };
      if (error instanceof MailApiError) {
        const { code, retryAfterSeconds, limit, errors } = error.problem;
        return { error: { code, retryAfterSeconds, limit, errors } };
      }
      return { error: { code: 'unavailable', retryAfterSeconds: 1 } };
    } finally {
      const stream = options.httpWrite?.stream;
      if (stream && !stream.locked) void stream.cancel().catch(() => {});
    }
  }

  private linkDatabase(): LinkDatabase {
    return this.env.DIRECTORY.withSession('first-primary') as unknown as LinkDatabase;
  }

  private async assertNoLinkUploadKey(scope: Scope, key: string): Promise<void> {
    if (!linkUploadGate(this.env)) return;
    const prior = await this.linkDatabase().prepare(`SELECT state FROM link_objects
      WHERE workspace_id = ? AND mailbox_id = ? AND idem_key = ? AND idem_expires > ?`)
      .bind(scope.workspaceId, scope.mailboxId, key, this.mailApiNow()).first<{ state: string }>();
    if (prior?.state === 'opening') return fail('idempotency_in_progress', { retryAfterSeconds: 1 });
    if (prior) return fail('idempotency_key_reused');
  }

  private async createRegisteredLinkUpload(scope: Scope, input: unknown, options: MailboxApiOptions, now: number): Promise<MailboxApiResult> {
    if (!linkUploadGate(this.env)) return fail('feature_unavailable');
    const key = apiKey(options.idempotencyKey), sql = this.ctx.storage.sql, index = this.index(scope.workspaceId);
    const reservation = await this.work.run(async () => {
      if (!await this.ready(index, scope) || index.unindexed('', 1).length) return fail('mailbox_restoring', { retryAfterSeconds: 1 });
      const held = reserveApiKey(sql, key, this.mailApiNow());
      return 'row' in held ? fail('idempotency_key_reused') : held;
    });
    try {
      const http = options.httpWrite;
      if (http) createQuery(http, false);
      const body = http ? await this.jsonWrites.run(() => readMailboxJson(http, reservation.expiresAt - this.mailApiNow())) : input;
      if (!ownsApiKey(sql, key, reservation.token, this.mailApiNow())) return fail('idempotency_in_progress', { retryAfterSeconds: 1 });
      if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('invalid_request');
      return await runLinkUpload('createLinkUpload', { db: this.linkDatabase(), env: this.env, ws: scope.workspaceId, mb: scope.mailboxId,
        now, input: body as Record<string, unknown>, params: {}, idempotencyKey: key,
        reserve: write => this.work.run(async () => {
          if (this.lifecycleState() !== 'ready' || !ownsApiKey(sql, key, reservation.token, this.mailApiNow())) return false;
          await write();
          return true;
        }) });
    } finally { await this.work.run(async () => clearApiKey(sql, key, reservation.token)); }
  }

  private async rescheduleLinkObjects(scope: Scope, ids: string[]): Promise<void> {
    const db = this.linkDatabase(), now = this.mailApiNow();
    await db.batch(ids.map(id => db.prepare(`UPDATE link_objects SET sweep_at = MIN(COALESCE(sweep_at, ?), ?), wake_rev = wake_rev + 1,
      confirm_since = CASE WHEN confirmed = 0 THEN COALESCE(confirm_since, ?) ELSE NULL END
      WHERE workspace_id = ? AND mailbox_id = ? AND id = ? AND state IN ('complete', 'deleting')`).bind(now, now, now, scope.workspaceId, scope.mailboxId, id)));
  }

  private async resolveLinkUpload(scope: Scope, draftId: string, uploadId: string) {
    if (!isLinkUploadId(uploadId)) return fail('not_found');
    const claim = this.ctx.storage.sql.exec<{ draft_id: string; send_id: string | null }>(
      'SELECT draft_id, send_id FROM mailbox_link_claims WHERE upload_id = ?', uploadId).toArray()[0];
    if (claim && (claim.draft_id !== draftId || claim.send_id)) return fail('upload_in_use');
    const row = await linkObject(this.linkDatabase(), scope.workspaceId, scope.mailboxId, uploadId);
    if (!row || (row.state !== 'complete' && !(claim && row.state === 'deleting')) || (row.abandoned && !claim)) return fail('not_found');
    if (!claim) await this.rescheduleLinkObjects(scope, [uploadId]);
    return { name: row.name, size: row.size, link: storedLink(row) };
  }

  private async executeMailApi(scope: Scope, operation: Operation, params: Record<string, string>, input: unknown,
    options: MailboxApiOptions, preparedKey?: PreparedApiKey): Promise<MailboxApiResult> {
    return this.work.run(async () => {
      const index = this.index(scope.workspaceId);
      if (!await this.ready(index, scope)) return fail('mailbox_restoring', { retryAfterSeconds: 1 });
      const life = index.lifecycle<Lifecycle>();
      if (life?.state !== 'ready' || index.unindexed('', 1).length) return fail('mailbox_restoring', { retryAfterSeconds: 1 });
      if (!preparedKey && isIdempotentCreate(operation) && linkUploadGate(this.env)) await this.assertNoLinkUploadKey(scope, apiKey(options.idempotencyKey));
      const mutation = mailApiMutation(operation);
      const staff = staffInboxScope(this.env);
      const staffMailbox = staff?.workspaceId === scope.workspaceId && staff.mailboxId === scope.mailboxId;
      if (mutation) await this.armFor(operation === 'updateThreads' && !staffMailbox ? FLAGS_FLUSH_MS : SETTINGS_FLUSH_MS);
      const timers = mutation ? this.timerTable() : undefined;
      try {
        return await new MailboxApi(index, this.ctx.storage.sql, scope.workspaceId, scope.mailboxId, life.incarnation, this.mailApiNow(),
          timers, preparedKey, () => this.mailApiNow(), this.env.MAIL_DRAFT_UPLOADS_ENABLED === 'on',
          linkUploadGate(this.env) ? (draftId, uploadId) => this.resolveLinkUpload(scope, draftId, uploadId) : undefined,
          ids => this.rescheduleLinkObjects(scope, ids), staffMailbox).call(operation, params, input, options);
      } finally {
        if (timers) { timers.revoke(); await this.rearm(); }
      }
    });
  }

  private async createJsonWrite(scope: Scope, operation: 'createDraft' | 'createLabel', http: HttpMailboxWrite, options: MailboxApiOptions,
    arrived: number): Promise<MailboxApiResult> {
    const key = apiKey(options.idempotencyKey);
    const sql = this.ctx.storage.sql;
    const index = this.index(scope.workspaceId);
    const reservation = await this.work.run(async () => {
      if (!await this.ready(index, scope) || index.unindexed('', 1).length) return fail('mailbox_restoring', { retryAfterSeconds: 1 });
      await this.assertNoLinkUploadKey(scope, key);
      return reserveApiKey(sql, key, this.mailApiNow());
    });
    const committed = 'row' in reservation;
    try {
      const params = createQuery(http, false);
      const deadline = committed ? arrived + IN_PROGRESS_TTL_MS : reservation.expiresAt;
      return await this.jsonWrites.run(async () => {
        const input = await readMailboxJson(http, deadline - this.mailApiNow());
        const fingerprint = await fingerprintOf(operation, params, input);
        if (committed) return replayApiKey(index, reservation.row, fingerprint);
        return this.executeMailApi(scope, operation, params, input, options, { token: reservation.token, fingerprint });
      });
    } catch (error) {
      return checkReplayInput(error, committed);
    } finally {
      if ('token' in reservation) await this.work.run(async () => clearApiKey(sql, key, reservation.token));
    }
  }

  private async createUpload(scope: Scope, params: Record<string, string>, input: UploadBody, rawKey: string | undefined,
    now: number, http?: HttpMailboxWrite): Promise<MailboxApiResult> {
    const key = apiKey(rawKey);
    const sql = this.ctx.storage.sql;
    const index = this.index(scope.workspaceId);
    const reservation = await this.work.run(async () => {
      if (!await this.ready(index, scope) || index.unindexed('', 1).length) return fail('mailbox_restoring', { retryAfterSeconds: 1 });
      await this.assertNoLinkUploadKey(scope, key);
      return reserveApiKey(sql, key, this.mailApiNow());
    });
    try {
      const query = http ? createQuery(http, true) : params;
      const reserved = 'row' in reservation ? reservation : { ...reservation, name: uploadName(query.name) };
      const deadline = 'row' in reserved ? now + IN_PROGRESS_TTL_MS : reserved.expiresAt;
      return await this.uploads.run(async () => {
        const mediaType = uploadMediaType(input.mediaType);
        const { digest, size, bytes } = await readUpload(input, 'row' in reserved, deadline - this.mailApiNow());
        const fingerprint = await fingerprintOf('createUpload', query, { digest, mediaType });
        if ('row' in reserved) return replayApiKey(index, reserved.row, fingerprint);
        const { name } = reserved;
        const live = () => storedLifecycle<Lifecycle>(this.ctx.storage)?.state === 'ready' &&
          ownsApiKey(sql, key, reserved.token, this.mailApiNow());
        const remaining = () => live() ? deadline - this.mailApiNow() : 0;
        const id = crypto.randomUUID();
        const prepared = await this.beforeDeadline(Date.now() + remaining(), () => index.prepareUpload(id, digest, size, bytes, remaining));
        if (!prepared) {
          if (!bytes.locked) void bytes.cancel().catch(() => {});
          return fail('idempotency_in_progress', { retryAfterSeconds: 1 });
        }
        const { objectKey, holder } = prepared;
        let committed = false;
        try {
          return await this.localStep(timers => {
            if (!live()) return fail('idempotency_in_progress', { retryAfterSeconds: 1 });
            const createdAt = this.mailApiNow();
            const row = { id, objectKey, holder, name, mediaType, size, expiresAt: createdAt + UPLOAD_TTL_MS };
            const upload = wireUpload(row);
            const stored = resultEvent('createUpload', key, fingerprint, { upload }, createdAt);
            index.commitEvents([{ type: 'api_upload', ...row }, stored]);
            timers.set(UPLOAD_EXPIRY, id, row.expiresAt);
            scheduleResult(timers, stored);
            if (this.lowerJournal(timers, this.timerNow() + SETTINGS_FLUSH_MS - PUBLISH_BUDGET_MS)) this.laneMoved?.resolve();
            clearApiKey(sql, key, reserved.token);
            committed = true;
            return { body: upload };
          });
        } catch (error) {
          if (committed) return fail('idempotency_in_progress', { retryAfterSeconds: 1 });
          this.ctx.waitUntil(mailInvocation('upload_release', () => index.releaseUpload(holder, objectKey)));
          throw error;
        }
      });
    } catch (error) {
      if (!input.stream?.locked) void input.stream?.cancel().catch(() => {});
      return checkReplayInput(error, 'row' in reservation);
    } finally {
      if ('token' in reservation) await this.work.run(async () => clearApiKey(sql, key, reservation.token));
    }
  }

  async contentRecord(workspaceId: string, mailboxId: string, messageId: string): Promise<MailboxContentRecord | null> {
    if (!enabled(this.env) || this.env.MAIL_CONTENT_ENABLED !== 'on' || !isId(messageId) ||
        !this.scoped({ workspaceId, mailboxId }) || this.lifecycleState() !== 'ready') return null;
    return contentRecord(this.ctx.storage.sql, messageId, this.mailApiNow());
  }

  async mailContent(workspaceId: string, mailboxId: string, messageId: string, part?: number): Promise<MailContentResult> {
    const scope = { workspaceId, mailboxId };
    if (!enabled(this.env) || !this.scoped(scope)) return { error: { code: 'not_found' } };
    const local = this.env.MAIL_LOCAL_API === 'on';
    const staff = staffInboxScope(this.env);
    if (!local && (staff?.workspaceId !== workspaceId || staff.mailboxId !== mailboxId || part === undefined)) {
      return { error: { code: 'not_found' } };
    }
    try {
      return await this.work.run(async () => {
        const index = this.index(workspaceId);
        const life = index.lifecycle<Lifecycle>();
        if (life?.state !== 'ready') return { error: { code: 'not_found' } };
        return new MailboxApi(index, this.ctx.storage.sql, workspaceId, mailboxId, life.incarnation, this.mailApiNow())
          .content(messageId, part);
      });
    } catch (error) {
      if (error instanceof ApiFault) return { error: error.problem };
      if (error instanceof ObjectMissingError || error instanceof MailParseRefused) return { error: { code: 'not_found' } };
      return { error: { code: 'unavailable', retryAfterSeconds: 1 } };
    }
  }

  private sweeper(workspaceId: string) {
    return mailNamespace(this.env, workspaceId, this.env.SWEEPER).getByName(workspaceId);
  }

  private index(workspaceId: string): MailboxIndex {
    const refs = this.sweeper(workspaceId);
    return new MailboxIndex(this.ctx.storage, {
      ...mailObjects(this.env, workspaceId),
      register: (kind, digest, holder) => refs.register(kind, digest, holder),
      holdProvisional: (target, holder) => refs.holdProvisional(target, holder),
      hold: (key, holder) => refs.hold(key, holder), release: (key, holder) => refs.release(key, holder),
    }, this.ctx.id.toString(), this.env.MAIL_LOCAL_API === 'on' || staffInboxScope(this.env)?.workspaceId === workspaceId,
    this.env.MAIL_STAFF_WORKSPACE_ID === workspaceId);
  }

  private recovery(index: MailboxIndex): MailboxRecovery {
    if (!this.env.MAIL_STATE) throw new Error('Mailbox journal binding missing');
    return new MailboxRecovery(index, this.env.MAIL_STATE, this.ctx.id.toString());
  }

  private async armSoon(): Promise<void> {
    this.wakeRequested = true;
    const now = Date.now();
    const due = this.timerTable().due(JOURNAL_FLUSH, JOURNAL_FLUSH_REF);
    if (due !== null && due <= now + 1000) {
      const armed = await this.ctx.storage.getAlarm();
      if (armed !== null && armed <= now + 1000) return;
    }
    await this.lowerLane(now);
  }

  private scheduleFilenameRepair(timers: TimerTable, now: number, index?: MailboxIndex) {
    if (timers.due(FILENAME_REINDEX, 'attachments') !== null) return false;
    if (!this.ctx.storage.sql.exec('SELECT 1 FROM mailbox_filename_reindex WHERE through_id IS NOT NULL').toArray().length &&
        !index?.resumeFilenameRetries(this.mailApiNow())) return false;
    timers.set(FILENAME_REINDEX, 'attachments', now);
    return true;
  }

  private async ready(index: MailboxIndex, scope: Scope): Promise<boolean> {
    let life = index.lifecycle<Lifecycle>();
    if (life?.state === 'ready') {
      if (this.scheduleFilenameRepair(this.timerTable(), this.timerNow(), index)) await this.rearm();
      return true;
    }
    if (life && life.state !== 'init') {
      if (this.timerTable().due(JOURNAL_FLUSH, JOURNAL_FLUSH_REF) === null || await this.ctx.storage.getAlarm() === null) {
        await this.lowerLane(Date.now());
      }
      return false;
    }
    if (!life) {
      life = { state: 'init', scope, incarnation: crypto.randomUUID() };
      index.setLifecycle(life);
    }
    const recovery = this.recovery(index);
    const now = Date.now();
    let current = await recovery.read();
    if (!current) {
      const outbox = new Outbox(this.env.DIRECTORY);
      const established = await outbox.backupInitialized(scope.workspaceId, scope.mailboxId) ||
        await outbox.deliveryCursor(scope.workspaceId, scope.mailboxId) > 0;
      if (established) {
        await outbox.resetBackupWatermark(scope.workspaceId, scope.mailboxId);
        index.setLifecycle({ state: 'missing', scope: life.scope, incarnation: life.incarnation, since: now, failures: 0 });
        await this.armSoon();
        return false;
      }
      const etag = await recovery.create(life.incarnation);
      if (etag) {
        await new Outbox(this.env.DIRECTORY).markBackedUp(scope.workspaceId, scope.mailboxId);
        index.setLifecycle(readyLife(life.scope, life.incarnation, etag, 1, now));
        return true;
      }
      current = await recovery.read();
      if (!current) throw new Error('Mailbox backup manifest unavailable');
    }
    const { manifest } = current;
    if (manifest.incarnation === life.incarnation && manifest.rev === 1 && manifest.last_seq === 0 && index.journal.revision() === 0) {
      await new Outbox(this.env.DIRECTORY).markBackedUp(scope.workspaceId, scope.mailboxId);
      index.setLifecycle(readyLife(life.scope, life.incarnation, current.etag, 1, now));
      return true;
    }
    await new Outbox(this.env.DIRECTORY).resetBackupWatermark(scope.workspaceId, scope.mailboxId);
    index.setLifecycle(restoringLife(life.scope, life.incarnation, now));
    await this.armSoon();
    return false;
  }

  private async armFor(delay: number): Promise<void> {
    await this.lowerLane(Date.now() + delay - PUBLISH_BUDGET_MS);
  }

  async deliver(id: string): Promise<MailboxDeliveryResult> {
    if (!isDeliveryId(id)) throw new Error('Invalid mailbox delivery id');
    return this.work.run(async () => {
      if (!enabled(this.env)) throw new Error('Mail backend is disabled');
      if (!this.env.MAIL_STATE) throw new Error('Mailbox journal binding missing');
      const row = await new Outbox(this.env.DIRECTORY).get(id);
      if (!row || row.state !== 'pending') return 'indexed';
      const scope = { workspaceId: row.workspaceId, mailboxId: row.mailboxIds[0] };
      this.verifyScope(scope);
      const index = this.index(row.workspaceId);
      if (!await this.ready(index, scope)) return 'deferred';
      await this.armFor(FLAGS_FLUSH_MS);
      try {
        if (row.kind === 'file_sent') index.fileSent(row.id, row.fileMessageId!, row.fileFolderRev!);
        else await index.ingest(row.id, row.rawKey, row.createdAt, row.authResults, row.source === 'internal');
      } catch (error) {
        if (error instanceof PermanentMailError) return 'rejected';
        if (error instanceof IndexPending) {
          const { next } = error;
          if (next) await this.rearm(() => this.timerTable().set(COPY_SEARCH, next, this.timerNow()));
          return 'deferred';
        }
        throw error;
      }
      return 'indexed';
    });
  }

  protected async mutate<T>(workspaceId: string, mailboxId: string, delay: number, operation: (index: MailboxIndex) => T): Promise<T> {
    const scope = { workspaceId, mailboxId };
    this.verifyScope(scope);
    return this.work.run(async () => {
      if (!enabled(this.env)) throw new Error('Mail backend is disabled');
      if (!this.env.MAIL_STATE) throw new Error('Mailbox journal binding missing');
      const index = this.index(workspaceId);
      if (!await this.ready(index, scope)) throw new Error('Mailbox not ready; retry');
      await this.armFor(delay);
      return operation(index);
    });
  }

  async setLabel(workspaceId: string, mailboxId: string, id: string, name: string) {
    return this.mutate(workspaceId, mailboxId, SETTINGS_FLUSH_MS, index => index.setLabel(id, name));
  }

  async setSetting(workspaceId: string, mailboxId: string, kind: 'filter' | 'send-as', id: string, definition: string) {
    return this.mutate(workspaceId, mailboxId, SETTINGS_FLUSH_MS, index => index.setSetting(kind, id, definition));
  }

  async setFlags(workspaceId: string, mailboxId: string, id: string, flags: number, labels: string[]) {
    return this.mutate(workspaceId, mailboxId, FLAGS_FLUSH_MS, index => index.setFlags(id, flags, labels));
  }

  async restoreFromBackup(workspaceId: string, mailboxId: string, bootstrap = false): Promise<Lifecycle['state']> {
    if (!enabled(this.env) || this.env.MAIL_RECOVERY_ENABLED !== 'on') throw new Error('Mailbox restore is disabled');
    const scope = { workspaceId, mailboxId };
    this.verifyScope(scope);
    return this.work.run(async () => {
      const index = this.index(workspaceId);
      let life = index.lifecycle<Lifecycle>();
      if (!life || life.state === 'init') {
        if (await this.ready(index, scope)) return 'ready';
        life = index.lifecycle<Lifecycle>()!;
      }
      if (life.state === 'ready') throw new Error('Mailbox restore requires an empty target');
      if (life.state === 'missing') {
        if (!bootstrap) return 'missing';
        index.setLifecycle(restoringLife(life.scope, life.incarnation, Date.now(), true));
      } else if (life.state === 'restoring' && bootstrap && !life.bootstrap) {
        index.setLifecycle({ ...life, bootstrap: true });
      }
      await this.armSoon();
      return 'restoring';
    });
  }

  async alarm(): Promise<void> {
    if (!enabled(this.env)) {
      // A returning handler clears the alarm; keep a wake-up for when the backend
      // is enabled again, without publishing or restoring while it is off.
      if (storedLifecycle<Lifecycle>(this.ctx.storage)) await this.ctx.storage.setAlarm(Date.now() + HELD_RECHECK_MS);
      return;
    }
    await this.backups.run(async () => {
      const life = storedLifecycle<Lifecycle>(this.ctx.storage);
      if (life && life.state !== 'init') this.verifyScope(life.scope);
      // Cloudflare retries a thrown alarm only a few times; keep a durable
      // wake-up before any work. Each row this call runs is first claimed: it
      // moves to its retry time (journal_flush to the settings recovery point,
      // as before) under this call's token, so a crash in a handler or before
      // the final re-arm runs it again on the next alarm, a row is never run
      // twice by one call, and any later write to the row ends the claim.
      const started = this.timerNow();
      const claims = await this.work.run(async () => {
        const timers = this.timerTable();
        const now = this.timerNow();
        if (life?.state === 'ready') this.scheduleFilenameRepair(timers, now);
        const lane = timers.due(JOURNAL_FLUSH, JOURNAL_FLUSH_REF);
        const laneDue = lane !== null && lane <= now;
        const due: TimerRow[] = timers.dueRows(now, TIMER_BATCH - (laneDue ? 1 : 0), JOURNAL_FLUSH);
        if (laneDue || !due.length) due.unshift({ due_at: lane ?? now, kind: JOURNAL_FLUSH, ref: JOURNAL_FLUSH_REF });
        const running = new Set([...this.inFlight.values()].filter(entry => now - entry.started < TIMER_LEASE_MS).map(entry => entry.token));
        const claimed: TimerClaim[] = due.map(({ due_at, kind, ref, claim }) => {
          const retained = !!claim && running.has(claim);
          return { due_at, kind, ref, retained, token: retained ? claim! : crypto.randomUUID(),
            until: now + (kind === JOURNAL_FLUSH ? SETTINGS_FLUSH_MS : this.timerRetryMs) };
        });
        await this.rearm(() => this.ctx.storage.transactionSync(() => {
          for (const row of claimed) timers.claim(row.kind, row.ref, row.until, row.token);
        }), true);
        return claimed;
      });
      let dispatched = 0;
      let handlerRan = false;
      for (let i = 0; i < claims.length; i++) {
        const claim = claims[i];
        if (claim.kind === JOURNAL_FLUSH) {
          dispatched++;
          await this.runLane(claim.token);
          continue;
        }
        if (dispatched < TIMER_BATCH && await this.runLaneIfDue()) {
          dispatched++;
          handlerRan = false;
        }
        if (dispatched >= TIMER_BATCH || this.timerNow() - started >= this.timerRunBudgetMs) {
          await this.releaseClaims(claims.slice(i));
          break;
        }
        const result = await this.runTimer(claim, started + this.timerRunBudgetMs);
        if (result === 'budget') {
          await this.releaseClaims(claims.slice(i));
          break;
        }
        if (result === 'lane') {
          i--;
          continue;
        }
        if (result === 'ran') {
          dispatched++;
          handlerRan = true;
        }
      }
      if (handlerRan && dispatched < TIMER_BATCH) await this.runLaneIfDue();
      await this.work.run(() => this.rearm(undefined, true));
    });
  }

  private async releaseClaims(claims: TimerClaim[]): Promise<void> {
    await this.work.run(async () => {
      const timers = this.timerTable();
      await this.rearm(() => this.ctx.storage.transactionSync(() => {
        for (const claim of claims) if (!claim.retained) timers.setIfOwned(claim.kind, claim.ref, claim.token, claim.due_at);
      }));
    });
  }

  private laneDue(): boolean {
    const due = this.timerTable().due(JOURNAL_FLUSH, JOURNAL_FLUSH_REF);
    return due !== null && due <= this.timerNow();
  }

  private async runLaneIfDue(): Promise<boolean> {
    if (!this.laneDue()) return false;
    const token = crypto.randomUUID();
    await this.work.run(async () => {
      const timers = this.timerTable();
      await this.rearm(() => timers.claim(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, this.timerNow() + SETTINGS_FLUSH_MS, token));
    });
    await this.runLane(token);
    return true;
  }

  private async runLane(token: string): Promise<void> {
    try {
      await this.flushLane(token);
    } catch {
      await this.work.run(async () => {
        const timers = this.timerTable();
        await this.rearm(() => timers.setIfOwned(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, token, this.timerNow() + TIMER_RETRY_MS));
      });
    }
  }

  private localStep<T>(step: (timers: TimerTable) => T): Promise<T> {
    return this.work.run(async () => {
      let value!: T;
      const timers = this.timerTable();
      await this.rearm(() => {
        value = this.ctx.storage.transactionSync(() => {
          let result: T;
          try {
            result = step(timers);
          } finally {
            timers.revoke();
          }
          if (thenable(result)) {
            result.then(undefined, () => {});
            throw new Error('Timer steps must be synchronous');
          }
          return result;
        });
      });
      return value;
    });
  }

  private readonly local = ((step: (timers: TimerTable) => unknown) => this.localStep(step)) as TimerRun['local'];

  private async runTimer(claim: TimerClaim, runDeadline: number): Promise<'ran' | 'skipped' | 'lane' | 'budget'> {
    const handler = this.timerKinds.get(claim.kind);
    const key = JSON.stringify([claim.kind, claim.ref]);
    const id = crypto.randomUUID();
    const start = await this.work.run(async () => {
      const timers = this.timerTable();
      const now = this.timerNow();
      if (!timers.owned(claim.kind, claim.ref, claim.token)) return 'skipped';
      const running = this.inFlight.get(key);
      if (running && now - running.started < TIMER_LEASE_MS) return 'skipped';
      if (this.laneDue()) return 'lane';
      if (now >= runDeadline) return 'budget';
      if (!handler || this.lifecycleState() !== 'ready') {
        await this.rearm(() => timers.setIfOwned(claim.kind, claim.ref, claim.token, now + HELD_RECHECK_MS));
        return 'skipped';
      }
      if (claim.retained) {
        claim.token = crypto.randomUUID();
        claim.retained = false;
        timers.claim(claim.kind, claim.ref, claim.until, claim.token);
      }
      this.inFlight.set(key, { started: now, id, token: claim.token });
      return 'start';
    });
    if (start !== 'start' || !handler) return start === 'start' ? 'skipped' : start;
    const now = this.timerNow();
    const call = (async () => handler.run({ ref: claim.ref, now, local: this.local }))();
    const outcome = call.then(() => ({ failed: false }), () => ({ failed: true }));
    void outcome.then(() => {
      if (this.inFlight.get(key)?.id === id) this.inFlight.delete(key);
    });
    const result = await this.race(outcome, now + this.timerHandlerBudgetMs);
    if (result === 'failed') await this.retryFailed(claim);
    else if (result === 'lost') void outcome.then(({ failed }) => failed ? this.retryFailed(claim) : undefined).catch(() => {});
    return 'ran';
  }

  private async retryFailed(claim: TimerClaim): Promise<void> {
    await this.work.run(async () => {
      const timers = this.timerTable();
      await this.rearm(() => timers.setIfOwned(claim.kind, claim.ref, claim.token, this.timerNow() + this.timerRetryMs));
    });
  }

  private async race(outcome: Promise<{ failed: boolean }>, budget: number): Promise<'settled' | 'failed' | 'lost'> {
    for (;;) {
      const lane = this.timerTable().due(JOURNAL_FLUSH, JOURNAL_FLUSH_REF);
      const until = Math.min(budget, lane ?? Infinity);
      const wait = until - this.timerNow();
      if (wait <= 0) return 'lost';
      const moved = this.laneMoved = Promise.withResolvers<void>();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const tick = new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), wait); });
      try {
        const result = await Promise.race([outcome, tick, moved.promise.then(() => null)]);
        if (result) return result.failed ? 'failed' : 'settled';
      } finally {
        clearTimeout(timeout);
        if (this.laneMoved === moved) this.laneMoved = null;
      }
    }
  }

  private async flushLane(token: string): Promise<void> {
    this.wakeRequested = false;
    const life = storedLifecycle<Lifecycle>(this.ctx.storage);
    if (!life || life.state === 'init') {
      let held = false;
      try { await this.checkBackupAlerts(null); } catch { held = true; }
      await this.work.run(async () => {
        const timers = this.timerTable();
        const state = this.lifecycleState();
        await this.rearm(() => {
          if (state && state !== 'init') timers.settleIfOwned(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, token, Date.now());
          else if (held) timers.setIfOwned(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, token, Date.now() + HELD_RECHECK_MS);
          else timers.deleteIfOwned(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, token);
        }, true);
      });
      return;
    }
    this.verifyScope(life.scope);
    const index = this.index(life.scope.workspaceId);
    const now = Date.now();
    let next: number;
    let failed = false;
    try {
      if (life.state === 'restoring') next = await this.restoreSlice(index, life);
      else if (life.state === 'ready') {
        if (this.env.MAIL_LOCAL_API === 'on' || staffInboxScope(this.env)?.workspaceId === life.scope.workspaceId) {
          await this.work.run(async () => index.pruneApiKeys(this.mailApiNow()));
        }
        next = await this.backupSlice(index, life, now);
      }
      else next = now + HELD_RECHECK_MS;
    } catch {
      failed = true;
      next = now + this.failed(index);
    }
    try { next = Math.min(next, await this.checkBackupAlerts(index)); }
    catch { next = Math.min(next, Date.now() + HELD_RECHECK_MS); }
    await this.work.run(async () => {
      const current = index.lifecycle<Lifecycle>();
      const pending = current?.state === 'ready' && index.journal.flushed() < index.journal.revision();
      const soon = Date.now() + (failed ? SETTINGS_FLUSH_MS - PUBLISH_BUDGET_MS : 1000);
      const requested = this.wakeRequested ? Date.now() : Infinity;
      this.wakeRequested = false;
      const timers = this.timerTable();
      await this.rearm(() => {
        timers.set(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, Math.min(pending ? Math.min(next, soon) : next, requested));
        if (current?.state === 'ready') {
          const through = index.journal.flushed();
          if (this.ctx.storage.sql.exec(`SELECT EXISTS (SELECT 1 FROM mailbox_pending_releases WHERE seq <= ?)
            OR EXISTS (SELECT 1 FROM mailbox_pending_confirmations WHERE seq <= ?) AS pending`, through, through)
            .one().pending) timers.lower(JOURNAL_FLUSH, JOURNAL_FLUSH_REF, this.timerNow() + 60_000);
        }
      }, true);
    });
  }

  private async checkBackupAlerts(index: MailboxIndex | null): Promise<number> {
    const now = Date.now();
    const life = index?.lifecycle<Lifecycle>();
    const stale = index && life?.state === 'ready' && (now - life.lastSnapshotAt > 2 * SNAPSHOT_INTERVAL_MS ||
      (index.journal.flushed() < index.journal.revision() && now - life.lastPublishedAt > 2 * FLAGS_FLUSH_MS));
    const blocked = life?.state === 'missing' || (life?.state === 'restoring' &&
      (this.env.MAIL_RECOVERY_ENABLED !== 'on' || life.failures >= 5 || (life.restarts ?? 0) >= RESTORE_RESTART_ALERT));
    const sql = this.ctx.storage.sql;
    const skipped = life?.state === 'ready' && (life.restoreSkipped ?? 0) > 0;
    const refused = life?.state === 'ready' && (life.restoreRefused ?? 0) > 0;
    const conflict = life?.state === 'ready' && !!life.conflict;
    const oldestConfirmation = index ? sql.exec<{ published_at: number }>(`SELECT published_at FROM mailbox_pending_confirmations
      WHERE published_at IS NOT NULL ORDER BY published_at LIMIT 1`).toArray()[0]?.published_at : undefined;
    const confirmStaleAt = oldestConfirmation === undefined ? Infinity : oldestConfirmation + FLAGS_FLUSH_MS;
    const holderLost = life?.state === 'ready' && sql.exec(`SELECT EXISTS (SELECT 1 FROM mailbox_unusable_sources)
      OR EXISTS (SELECT 1 FROM mailbox_alerts WHERE code = 'holder_source_lost' AND sent_at IS NULL) AS active`).one().active !== 0;
    const breach = life?.state === 'ready' && sql.exec('SELECT EXISTS (SELECT 1 FROM mailbox_send_breaches) AS active').one().active !== 0;
    const held = life?.state === 'ready' && sql.exec(`SELECT EXISTS (SELECT 1 FROM mailbox_send_dispatch d JOIN mailbox_sends s ON s.id = d.send_id
      WHERE d.held_at IS NOT NULL AND s.state NOT IN ('sent', 'partial', 'failed', 'cancelled')) AS active`).one().active !== 0;
    const resultAlert = (code: string) => life?.state === 'ready' &&
      sql.exec('SELECT EXISTS (SELECT 1 FROM mailbox_send_result_alerts WHERE code = ?) AS active', code).one().active !== 0;
    const unapplied = resultAlert('unapplied');
    const stuck = resultAlert('stuck');
    const stalls = new SendStalls(sql);
    const stallAt = life?.state === 'ready' && this.env.MAIL_SEND_ENABLED === 'on' ? Math.min(stalls.next(), stalls.handoffNext()) : Infinity;
    const conditions: Array<[MailboxAlertCode | SendEventCode, boolean]> = [
      ['backup_stale', !!stale], ['restore_blocked', blocked], ['restore_skipped', skipped], ['restore_refused', refused], ['backup_conflict', conflict],
      ['holder_confirm_stale', confirmStaleAt <= now], ['holder_source_lost', holderLost], ['send_invariant', breach], ['send_held', held],
      ['send_result_unapplied', unapplied], ['send_result_stuck', stuck], ['send_stalled', stallAt <= now]];
    let next = Math.min(confirmStaleAt > now ? confirmStaleAt : Infinity, stallAt > now ? stallAt : Infinity);
    for (const [code, active] of conditions) {
      if (!active) {
        sql.exec('DELETE FROM mailbox_alerts WHERE code = ?', code);
        continue;
      }
      sql.exec('INSERT OR IGNORE INTO mailbox_alerts (code, since) VALUES (?, ?)', code, now);
      const { sent_at } = sql.exec<{ sent_at: number | null }>('SELECT sent_at FROM mailbox_alerts WHERE code = ?', code).one();
      if (sent_at !== null && now < sent_at + ALERT_COOLDOWN_MS) {
        next = Math.min(next, sent_at + ALERT_COOLDOWN_MS);
        continue;
      }
      try {
        if (isSendEventCode(code)) await this.enqueueSendEvent(code, now);
        else await mailAlert(this.env.ALERTS)({ code, key: this.ctx.id.toString() });
      } catch { next = Math.min(next, Date.now() + HELD_RECHECK_MS); continue; }
      const sentAt = Date.now();
      sql.exec('UPDATE mailbox_alerts SET sent_at = ? WHERE code = ?', sentAt, code);
      const field = code === 'restore_skipped' ? 'restoreSkipped' : code === 'restore_refused' ? 'restoreRefused' : null;
      if (field && index && life?.state === 'ready') index.transaction(() => {
        const current = index.lifecycle<Lifecycle>();
        if (current?.state !== 'ready' || current.incarnation !== life.incarnation) return;
        index.setLifecycle({ ...current, [field]: Math.max(0, (current[field] ?? 0) - (life[field] ?? 0)) });
      });
      next = Math.min(next, sentAt + ALERT_COOLDOWN_MS);
    }
    const pendingPage = 12;
    const pending = sql.exec<{ day: number; code: string; occurred_at: number }>(`SELECT day, code, occurred_at
      FROM mailbox_send_event_outbox ORDER BY day, code LIMIT ?`, pendingPage).toArray();
    if (pending.length === pendingPage) next = Math.min(next, now + SETTINGS_FLUSH_MS);
    for (const { day, code, occurred_at } of pending) {
      try { await this.flushSendEvent(day, code, occurred_at); }
      catch { next = Math.min(next, now + HELD_RECHECK_MS); }
    }
    return next;
  }

  private failed(index: MailboxIndex): number {
    return index.transaction(() => {
      const life = index.lifecycle<Lifecycle>();
      if (!life || life.state === 'init') return MAX_FAILURE_BACKOFF_MS;
      const failures = life.failures + 1;
      index.setLifecycle({ ...life, failures });
      return backoff(failures);
    });
  }

  private async restoreSlice(index: MailboxIndex, start: RestoringLife): Promise<number> {
    if (this.env.MAIL_RECOVERY_ENABLED !== 'on') return Date.now() + HELD_RECHECK_MS;
    const recovery = this.recovery(index);
    const outbox = new Outbox(this.env.DIRECTORY);
    const { workspaceId, mailboxId } = start.scope;
    const refs = this.sweeper(workspaceId);
    const deadline = Date.now() + this.restoreSliceMs;
    let life: Lifecycle = start;
    // The Workers clock advances only across I/O, and each step performs I/O.
    do {
      const restarts = life.restarts ?? 0;
      life = await recovery.restoreStep(life, {
        now: Date.now,
        fence: () => outbox.bumpRecoveryEpoch(workspaceId, mailboxId),
        replayPage: after => outbox.replayPage(workspaceId, mailboxId, after),
        confirm: async entries => {
          const answers = await this.beforeDeadline(deadline, () => refs.confirm(entries));
          if (!answers) throw new Error('Holder confirmation exceeded restore slice');
          return answers;
        },
        rebuild: now => this.rebuildTimers(now),
      });
      if (life.state === 'restoring' && (life.restarts ?? 0) > restarts) return Date.now() + backoff(life.restarts ?? 1);
    } while (life.state === 'restoring' && Date.now() < deadline);
    if (life.state === 'ready') {
      await this.work.run(() => this.rearm());
      await outbox.markBackedUp(workspaceId, mailboxId).catch(() => {});
    }
    return Date.now() + (life.state === 'restoring' ? 0 : 1000);
  }

  private async beforeDeadline<T>(deadline: number, io: () => Promise<T>): Promise<T | null> {
    const timeLeft = deadline - Date.now();
    if (timeLeft <= 0) return null;
    let handle: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([io(), new Promise<null>(resolve => { handle = setTimeout(() => resolve(null), timeLeft); })]);
    } finally { clearTimeout(handle); }
  }

  private async confirmPublishedHolders(index: MailboxIndex, workspaceId: string, lastSeq: number, deadline: number): Promise<void> {
    const rows = index.pendingConfirmations(lastSeq);
    if (!rows.length) return;
    const refs = this.sweeper(workspaceId);
    const answers = await this.beforeDeadline(deadline, () => refs.confirm(rows.map(({ key, holder }) => ({ key, holder })))).catch(() => null);
    if (!answers) return;
    await this.work.run(async () => {
      if (this.lifecycleState() === 'ready') index.finishConfirmations(rows, answers, false);
    });
  }

  private async releasePublishedHolders(workspaceId: string, lastSeq: number, journalDeadline: number): Promise<void> {
    type Pending = { seq: number; key: string; holder: string; retry_at: number };
    const sql = this.ctx.storage.sql;
    const rows = sql.exec<Pending>(`SELECT seq, object_key AS key, holder, retry_at FROM mailbox_pending_releases
      WHERE retry_at <= ? AND seq <= ? ORDER BY retry_at, seq, object_key, holder LIMIT 64`, Date.now(), lastSeq).toArray();
    if (!rows.length) return;
    const sweeper = this.sweeper(workspaceId);
    const timeLeft = Math.min(PUBLISH_BUDGET_MS, journalDeadline - Date.now());
    if (timeLeft <= 0) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), timeLeft); });
    try {
      for (let offset = 0; offset < rows.length && Date.now() < journalDeadline; offset += 6) {
        const batch = await this.work.run(async () => this.ctx.storage.transactionSync(() => {
          const retryAt = Date.now() + TIMER_RETRY_MS;
          return rows.slice(offset, offset + 6).filter(row => sql.exec(`UPDATE mailbox_pending_releases SET retry_at = ?
            WHERE seq = ? AND object_key = ? AND holder = ? AND retry_at = ?`, retryAt, row.seq, row.key, row.holder, row.retry_at).rowsWritten);
        }));
        if (Date.now() >= journalDeadline) break;
        const acks = Promise.allSettled(batch.map(async ({ seq, key, holder }) => {
          await sweeper.release(key, holder, this.env.MAIL_STAFF_WORKSPACE_ID === workspaceId && holder.startsWith('message:'));
          await this.work.run(async () => {
            sql.exec('DELETE FROM mailbox_pending_releases WHERE seq = ? AND object_key = ? AND holder = ?', seq, key, holder);
          });
        }));
        if (!await Promise.race([budget, acks])) break;
      }
    } finally { clearTimeout(timeout); }
  }

  // Stored before a snapshot can switch, so a crash at any later step still leaves the cleanup owed.
  private async oweCleanup(incarnation: string): Promise<void> {
    if (await this.ctx.storage.get<CleanupCursor>('backupCleanup')) return;
    await this.ctx.storage.put<CleanupCursor>('backupCleanup', { incarnation, snapshot: null, snapshots: '', deltas: '' });
  }

  private async cleanBackup(index: MailboxIndex, recovery: MailboxRecovery): Promise<boolean> {
    const prior = await this.ctx.storage.get<CleanupCursor>('backupCleanup');
    const life = index.lifecycle<Lifecycle>();
    if (!prior || life?.state !== 'ready' || life.upload) return false;
    const next = await recovery.cleanup(life, prior);
    if (next) {
      await this.ctx.storage.put('backupCleanup', next);
      return true;
    }
    // Cleanup also returns null when a send barrier replaced the manifest under it, and that is not a finished cleanup.
    if ((await recovery.read())?.etag !== life.etag) return true;
    await this.ctx.storage.delete('backupCleanup');
    return false;
  }

  private async backupSlice(index: MailboxIndex, life: ReadyLife, now: number): Promise<number> {
    const outbox = new Outbox(this.env.DIRECTORY);
    const { workspaceId, mailboxId } = life.scope;
    const recovery = this.recovery(index);
    if (life.upload) await this.oweCleanup(life.incarnation);
    const mark = await this.work.run(async () => {
      const cursor = await outbox.deliveryCursor(workspaceId, mailboxId);
      return { cursor, seq: index.journal.revision() };
    });
    let published: Awaited<ReturnType<MailboxRecovery['publish']>>;
    try {
      published = await this.publishes.run(async () => {
        const stored = index.lifecycle<Lifecycle>();
        if (stored?.state !== 'ready' || stored.incarnation !== life.incarnation) throw new Error('Mailbox lifecycle changed');
        life = !stored.upload && index.casePurgeSequence() > (stored.caseCompactedSeq ?? 0)
          ? { ...stored, nextSnapshotAt: now } : stored;
        return recovery.publish(life, now, () => this.work.run(async () => {
          const deliveryCursor = await outbox.deliveryCursor(workspaceId, mailboxId);
          await this.oweCleanup(life.incarnation);
          return { deliveryCursor, seq: index.captureSnapshot() };
        }), () => outbox.resetBackupWatermark(workspaceId, mailboxId).catch(() => {}));
      });
    } catch (error) {
      if (error instanceof BackupConflict) {
        const stored = index.lifecycle<Lifecycle>();
        if (stored?.state === 'ready') index.setLifecycle({ ...stored, conflict: error.message });
      }
      throw error;
    }
    if (published.reestablishing) await outbox.resetBackupWatermark(workspaceId, mailboxId).catch(() => {});
    let prunedPage = false;
    if (published.lastSeq >= mark.seq) {
      try {
        await outbox.markBackedUp(workspaceId, mailboxId, mark.cursor);
        prunedPage = await outbox.pruneCovered(workspaceId, mailboxId, Date.now() - RETENTION_MS, mark.cursor) === PRUNE_PAGE;
      } catch {}
    }
    let current = published.life;
    let cleanupPending = false;
    let cleanupRetry = false;
    try { cleanupPending = await this.cleanBackup(index, recovery); }
    catch { cleanupRetry = true; }
    const reindexDue = (current.reindexRetryAt ?? 0) <= Date.now();
    const pending = reindexDue ? index.unindexed(current.reindexAfter, this.reindexBatch) : [];
    let reindexError: unknown = null;
    for (const message of pending) {
      try { await index.reindex(message.id, message.rawKey); } catch (error) { reindexError ??= error; }
    }
    const reindexFailures = reindexError ? (current.reindexFailures ?? 0) + 1 : reindexDue ? 0 : current.reindexFailures ?? 0;
    const reindexRetryAt = reindexError ? Date.now() + backoff(reindexFailures) : reindexDue ? 0 : current.reindexRetryAt ?? 0;
    const reindexAfter = !reindexDue ? current.reindexAfter : pending.length === this.reindexBatch ? pending[pending.length - 1].id : '';
    const failures = published.snapshotError ? current.failures : 0;
    if (reindexAfter !== current.reindexAfter || failures !== current.failures ||
        reindexFailures !== (current.reindexFailures ?? 0) || reindexRetryAt !== (current.reindexRetryAt ?? 0)) {
      const stored = index.lifecycle<Lifecycle>();
      current = { ...(stored?.state === 'ready' ? stored : current), reindexAfter, failures, reindexFailures, reindexRetryAt };
      index.setLifecycle(current);
    }
    const soon = Date.now() + 1000;
    const reindexAt = reindexRetryAt ? Math.max(reindexRetryAt, soon) : Infinity;
    const next = Math.min(Math.max(current.nextSnapshotAt, soon), reindexAt, cleanupRetry ? Date.now() + 60_000 : Infinity);
    const more = published.more || cleanupPending || prunedPage || index.casePurgeSequence() > (current.caseCompactedSeq ?? 0) ||
      (reindexDue && !reindexError && pending.length > 0);
    const deadline = published.snapshotError ? Math.min(Date.now() + backoff(current.failures), reindexAt) : more ? soon : next;
    const armed = this.timerTable().due(JOURNAL_FLUSH, JOURNAL_FLUSH_REF);
    const holderNow = Date.now();
    const holderDeadline = Math.min(deadline, armed ?? Infinity, holderNow + this.holderIoBudgetMs);
    const releasable = this.ctx.storage.sql.exec(`SELECT 1 FROM mailbox_pending_releases
      WHERE retry_at <= ? AND seq <= ? LIMIT 1`, holderNow, published.lastSeq).toArray().length !== 0;
    const confirmDeadline = releasable ? holderNow + Math.floor((holderDeadline - holderNow) / 2) : holderDeadline;
    await this.confirmPublishedHolders(index, workspaceId, published.lastSeq, confirmDeadline);
    await this.releasePublishedHolders(workspaceId, published.lastSeq, holderDeadline);
    return deadline;
  }
}
