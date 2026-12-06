import { ulid } from 'ulid';
import { mailAlert, type AlertBinding } from './alerts.ts';
import type { ObjectKind } from './object-key.ts';
import type { ConfirmAnswer, ConfirmEntry, HoldTarget, SendHolders, SendRegistration, SendReleaseMode } from './sweep-ledger.ts';
import { deliver, dlq } from './deliver.ts';
import { lookupRecipient } from './directory.ts';
import { receive, type InboundMail } from './inbound.ts';
import type { KofraConfig } from './kofra.ts';
import { mailObjects } from './mail-objects.ts';
import { MailAlerts } from './mail-alerts.ts';
import { mailboxName } from './mailbox-name.ts';
import type { SendQuotaBinding } from './mailbox-send-quota.ts';
import { deliveryHolder, reconcileHandoffs, type HandoffPorts } from './internal-handoff.ts';
import { Outbox, type DeliverySource } from './outbox.ts';
import { reconcile } from './reconcile.ts';
import { reconcileSendResults, type NoticeBatchProducer } from './reconcile-send-results.ts';
import { sendAlertEnvironment } from './send-alert-events.ts';
import { sweepLinkObjects, type LinkDisposition } from './link-sweep.ts';
import type { LinkDatabase } from '../../../packages/link-storage/src/store.ts';
import { observeMailInvocation, type MailObservationEnv, type MailOutcome } from '../../../packages/mail-core/src/observability.ts';
import { mailNamespace, staffInboxScope, type StaffInboxEnvironment } from './staff-inbox.ts';

export type ObjectReferences = {
  register(kind: ObjectKind, digest: string, holder: string): Promise<string>;
  hold(key: string, holder: string): Promise<void>;
  release(key: string, holder: string): Promise<void>;
};
// The Sweeper Durable Object's RPC surface, including provisional holders
// (docs/m3-outbound-plan.md, section 2.7).
export type SweeperReferences = ObjectReferences & {
  release(key: string, holder: string, caseRetention?: boolean): Promise<void>;
  holdProvisional(target: HoldTarget, holder: string): Promise<string>;
  confirm(entries: ConfirmEntry[]): Promise<ConfirmAnswer[]>;
  // The send registration of section 2.4, release step 3 (M3-3).
  registerSend(mailbox: string, sendId: string, digest: string, holders: SendHolders): Promise<SendRegistration>;
  releaseSend(mailbox: string, sendId: string, mode: SendReleaseMode): Promise<void>;
  // Releases a handoff's or an internal delivery's holder as a tombstone (M3-8).
  releaseTombstoned(key: string, holder: string): Promise<void>;
};
// The send queue's dispatch message (section 1): ids only.
export type SendDispatch = { kind: 'dispatch'; ws: string; mb: string; sendId: string };
export type MailboxDelivery = { deliver(id: string): Promise<'indexed' | 'deferred' | 'rejected'>;
  linkObjectDisposition?(ws: string, mb: string, upload: string): Promise<LinkDisposition> };
type Namespace<T> = { getByName(name: string): T };

export type Env = KofraConfig & import('./link-uploads.ts').LinkUploadEnv & MailObservationEnv & StaffInboxEnvironment & {
  MAIL_BACKEND_ENABLED?: string;
  MAIL_LOCAL_API?: string;
  MAIL_DRAFT_UPLOADS_ENABLED?: string;
  MAIL_CONTENT_ENABLED?: string;
  MAIL_RECOVERY_ENABLED?: string;
  MAIL_SWEEP_ENABLED?: string;
  // Rust parsing module (docs/rust-port-plan.md, slice 1): off unless exactly 'on'. Not in the
  // production config generator, so production has it unset (off) until a separate change adds it.
  MAIL_RUST_PARSE?: string;
  // Rust outbound MIME (slice 2): off unless exactly 'on', and likewise unset in production until a
  // separate change adds it. Sending itself stays gated on launch approval.
  MAIL_RUST_SEND_MIME?: string;
  // Rust small helpers (slice 3): off unless exactly 'on'. Not in the production config generator,
  // so production has it unset (off) until a separate change adds it.
  MAIL_RUST_CONTRACT?: string;
  // The send path (docs/m3-outbound-plan.md, section 1): off unless 'on'.
  MAIL_SEND_ENABLED?: string;
  // The bound on clock differences of the send path, in seconds (default 30).
  MAIL_SEND_CLOCK_SKEW_SECONDS?: string;
  MAIL_ENVIRONMENT?: string;
  // Secret: the link storage credential KEK (packages/link-storage, kek.ts).
  LINK_CRED_KEK?: string;
  // File links (M3-13): the host new links are made on (a DNS name; each link freezes it),
  // and the per-link download budgets as multiples of the file size (100 per hour, 1,000 in total by default).
  LINK_HOST?: string;
  LINK_TEST_EXPIRY_SECONDS?: string;
  LINK_HOURLY_FACTOR?: string;
  LINK_TOTAL_FACTOR?: string;
  SEND?: { send(message: SendDispatch): Promise<unknown> } & Partial<NoticeBatchProducer>;
  SEND_QUOTA?: SendQuotaBinding;
  DIRECTORY: D1Database;
  DELIVER: Queue<string>;
  DELIVERY_QUEUE_NAME: string;
  DEAD_LETTER_QUEUE_NAME: string;
  ALERTS?: AlertBinding;
  SWEEPER: Namespace<SweeperReferences> & { jurisdiction?(region: 'eu'): Namespace<SweeperReferences> };
  MAILBOX: MailboxNamespace & { jurisdiction?(region: 'eu'): MailboxNamespace };
  MAIL_STATE: R2Bucket;
};
type MailboxNamespace = Namespace<MailboxDelivery> & { idFromName(name: string): DurableObjectId };

export { mailboxName } from './mailbox-name.ts';

// A delivery's holder after its mailbox indexed it: an internal child's is
// tombstoned (section 2.4, release step 6), an inbound one's deleted.
export function releaseDeliveryHolder(sweeper: Pick<SweeperReferences, 'release' | 'releaseTombstoned'>, key: string, id: string,
  source: DeliverySource): Promise<void> {
  const holder = deliveryHolder(id);
  return source === 'internal' ? sweeper.releaseTombstoned(key, holder) : sweeper.release(key, holder);
}

export function enabled(env: { MAIL_BACKEND_ENABLED?: string }): boolean {
  return env.MAIL_BACKEND_ENABLED === 'on';
}

function queueNames(env: Partial<Env>): void {
  if (!env.DELIVERY_QUEUE_NAME || !env.DEAD_LETTER_QUEUE_NAME || env.DELIVERY_QUEUE_NAME === env.DEAD_LETTER_QUEUE_NAME) {
    throw new Error('Mail queue names missing or not distinct');
  }
}

export async function handleEmail(message: InboundMail, env: Partial<Env>): Promise<'rejected' | 'ok'> {
  if (!enabled(env)) throw new Error('Mail backend is disabled');
  const { DIRECTORY, DELIVER, SWEEPER, MAILBOX, MAIL_STATE } = env;
  if (!DIRECTORY || !DELIVER || !SWEEPER || !MAILBOX || !MAIL_STATE) throw new Error('Mail ingress bindings missing');
  queueNames(env);
  const outbox = new Outbox(DIRECTORY);
  const staff = staffInboxScope(env);
  return receive(message, {
    lookup: async to => {
      const target = await lookupRecipient(DIRECTORY, to);
      if (env.MAIL_STAFF_INBOX_ENABLED !== 'on') return target?.workspaceId === env.MAIL_STAFF_WORKSPACE_ID ? null : target;
      return target && staff && target.workspaceId === staff.workspaceId && target.mailboxId === staff.mailboxId ? target : null;
    },
    register: (workspaceId, digest, id) => mailNamespace(env, workspaceId, SWEEPER).getByName(workspaceId).register('raw', digest, `delivery:${id}`),
    put: (workspaceId, key, bytes) => mailObjects(env, workspaceId).put(key, bytes),
    insert: row => outbox.insert(row),
    send: async id => { await DELIVER.send(id); },
    newId: now => ulid(now),
    now: Date.now,
  });
}

export async function handleQueue(batch: MessageBatch<unknown>, env: Env): Promise<'retry' | 'ok'> {
  if (!enabled(env)) throw new Error('Mail backend is disabled');
  queueNames(env);
  if (batch.queue !== env.DELIVERY_QUEUE_NAME && batch.queue !== env.DEAD_LETTER_QUEUE_NAME) {
    throw new Error('Unexpected mail queue');
  }
  const outbox = new Outbox(env.DIRECTORY);
  const mailAlerts = new MailAlerts(env.DIRECTORY);
  let outcome: 'retry' | 'ok' = 'ok';
  for (const message of batch.messages) {
    try {
      if (batch.queue === env.DEAD_LETTER_QUEUE_NAME) {
        await dlq(message.body, ({ deliveryId }) => mailAlerts.recordDlq(deliveryId ?? null, message.id, Date.now()));
      } else {
        await deliver(message.body, {
          outbox,
          index: (workspaceId, mailboxId, id) => mailNamespace(env, workspaceId, env.MAILBOX).getByName(mailboxName(workspaceId, mailboxId)).deliver(id),
          release: (workspaceId, key, id, source) => releaseDeliveryHolder(mailNamespace(env, workspaceId, env.SWEEPER).getByName(workspaceId), key, id, source),
          now: Date.now,
        }, message.id);
      }
      message.ack();
    } catch {
      outcome = 'retry';
      message.retry();
    }
  }
  return outcome;
}

// The pipeline's handoff ports in the backend Worker.
export function handoffPorts(env: Env): HandoffPorts {
  return {
    db: env.DIRECTORY,
    sweeper: workspaceId => mailNamespace(env, workspaceId, env.SWEEPER).getByName(workspaceId),
    put: (workspaceId, key, bytes) => mailObjects(env, workspaceId).put(key, bytes),
    enqueue: async id => { await env.DELIVER.send(id); },
  };
}

export async function handleScheduled(_event: ScheduledController, env: Env, now = Date.now): Promise<MailOutcome> {
  if (!enabled(env)) return 'disabled';
  queueNames(env);
  let failed = false;
  const recordFailure = (code: string) => {
    failed = true;
    console.error({ code });
  };
  // Delayed cron invocations reserve work from the time they actually run.
  const sendBatch = env.SEND?.sendBatch?.bind(env.SEND);
  const outbound = env.MAIL_SEND_ENABLED === 'on' && sendBatch
    ? (async () => {
      sendAlertEnvironment(env.MAIL_ENVIRONMENT);
      await reconcileSendResults(env.DIRECTORY, { sendBatch }, now());
    })().catch(() => recordFailure('send_result_reconcile_failed'))
    : undefined;
  // Internal handoffs (M3-8): unexpanded accepted handoffs, pending holder releases and old tombstones.
  const handoffs = reconcileHandoffs(handoffPorts(env), now()).catch(() => recordFailure('handoff_reconcile_failed'));
  const links = env.MAIL_FILE_LINK_SWEEP_ENABLED === 'on' && sweepLinkObjects(env.DIRECTORY.withSession('first-primary') as unknown as LinkDatabase,
    env, now(), (ws, mb, id) => env.MAILBOX.getByName(mailboxName(ws, mb)).linkObjectDisposition?.(ws, mb, id) ?? Promise.resolve({ state: 'retry' }))
    .catch(() => recordFailure('link_sweep_failed'));
  const alert = mailAlert(env.ALERTS);
  const [result] = await Promise.all([reconcile({
    outbox: new Outbox(env.DIRECTORY), mailAlerts: new MailAlerts(env.DIRECTORY), now,
    send: async id => { await env.DELIVER.send(id); }, alert, sendAlert: alert,
  }), outbound, handoffs, links]);
  if (result.enqueueErrors || result.alertErrors) {
    failed = true;
    console.error({ code: 'mail_reconcile_partial', ...result });
  }
  return failed ? 'failed' : 'ok';
}

export default {
  email(message: InboundMail, env: Env, ctx: ExecutionContext) {
    return observeMailInvocation(ctx, env, 'mail-backend', 'email', () => handleEmail(message, env));
  },
  queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext) {
    const operation = batch.queue === env.DELIVERY_QUEUE_NAME ? 'delivery'
      : batch.queue === env.DEAD_LETTER_QUEUE_NAME ? 'delivery_dlq' : 'unexpected_queue';
    return observeMailInvocation(ctx, env, 'mail-backend', operation, () => handleQueue(batch, env));
  },
  scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    return observeMailInvocation(ctx, env, 'mail-backend', 'scheduled', () => handleScheduled(event, env));
  },
};
