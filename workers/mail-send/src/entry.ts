import { mailAlert, type AlertBinding } from '../../mail-backend/src/alerts.ts';
import type { StoredAnswer } from '../../mail-backend/src/mailbox-send-dispatch.ts';
import { accountSendQuota, validFence, type QuotaPort, type QuotaScope, type SendFence, type SendQuotaBinding } from '../../mail-backend/src/mailbox-send-quota.ts';
import { validSendId } from '../../mail-backend/src/mailbox-send-store.ts';
import { sendAlertEnvironment } from '../../mail-backend/src/send-alert-events.ts';
import { dispatchSend, storeSendResult, type ConsumerMailbox, type EmailBinding, type ResultNotice } from '../../mail-backend/src/send-consumer.ts';
import { mailboxName } from '../../mail-backend/src/mailbox-name.ts';
import { observeMailInvocation, type MailObservationEnv, type MailOutcome } from '../../../packages/mail-core/src/observability.ts';

type Namespace<T> = { getByName(name: string): T };
type QuotaEvent = 'send_quota_failed' | 'send_stale_release_failed';
type SendMailbox = ConsumerMailbox & {
  recordStoredResults(ws: string, mb: string, sendId: string, fence: SendFence): Promise<StoredAnswer>;
  recordSendEvent(ws: string, mb: string, code: QuotaEvent): Promise<void>;
};
export type Env = MailObservationEnv & {
  MAIL_SEND_ENABLED?: string;
  MAIL_ENVIRONMENT: string;
  SEND_QUEUE_NAME: string;
  SEND_DLQ_NAME: string;
  SEND: { send(notice: ResultNotice): Promise<unknown> };
  DIRECTORY: Pick<D1Database, 'prepare'>;
  MAILBOX: Namespace<SendMailbox>;
  ALERTS: AlertBinding;
  // A missing binding refuses dispatch even if both flags are on.
  SEND_QUOTA?: SendQuotaBinding;
  EMAIL?: EmailBinding;
  MAIL_SEND_ERROR_METRICS?: AnalyticsEngineDataset;
};

function isNotice(value: unknown): value is ResultNotice {
  if (!value || typeof value !== 'object') return false;
  const { kind, ws, mb, sendId, fence } = value as Partial<ResultNotice>;
  return kind === 'result' && typeof ws === 'string' && ws.length > 0 && typeof mb === 'string' && mb.length > 0 &&
    validSendId(sendId) && validFence(fence);
}

function countError(env: Env, code: string): void {
  // A metrics failure must not change queue acknowledgements or retries.
  try { env.MAIL_SEND_ERROR_METRICS?.writeDataPoint({ indexes: [code], blobs: [code], doubles: [1] }); }
  catch { /* Analytics Engine writes are best effort. */ }
}

function logError(env: Env, code: string): void {
  countError(env, code);
  console.error({ code });
}

function quotaPort(env: Env, mailbox: (ws: string, mb: string) => SendMailbox): QuotaPort {
  const account = () => {
    if (!env.SEND_QUOTA) throw new Error('Send quota binding missing');
    return accountSendQuota(env.SEND_QUOTA);
  };
  const call = async <T>(scope: QuotaScope, code: QuotaEvent, run: (port: QuotaPort) => Promise<T>): Promise<T> => {
    try { return await run(account()); }
    catch (error) {
      const { workspaceId, mailboxId } = scope;
      try { await mailbox(workspaceId, mailboxId).recordSendEvent(workspaceId, mailboxId, code); }
      catch { logError(env, 'send_alert_store_failed'); }
      throw error;
    }
  };
  return {
    reserve: (scope, ...args) => call(scope, 'send_quota_failed', port => port.reserve(scope, ...args)),
    confirm: (scope, ...args) => call(scope, 'send_quota_failed', port => port.confirm(scope, ...args)),
    release: (scope, ...args) => call(scope, 'send_stale_release_failed', port => port.release(scope, ...args)),
    resetAt: async () => account().resetAt(),
  };
}

export async function consumeBatch(batch: Pick<MessageBatch<unknown>, 'queue' | 'messages'>, env: Env, now = Date.now): Promise<MailOutcome> {
  const mailbox = (ws: string, mb: string) => env.MAILBOX.getByName(mailboxName(ws, mb));
  let retried = false;
  let failed = false;
  let handled = false;
  const retry = (message: Message<unknown>) => {
    retried = true;
    message.retry();
  };
  for (const message of batch.messages) {
    if (batch.queue === env.SEND_DLQ_NAME) {
      handled = true;
      try {
        const environment = sendAlertEnvironment(env.MAIL_ENVIRONMENT);
        await mailAlert(env.ALERTS)({ code: 'send_dlq', environment, time: message.timestamp.getTime(),
          occurrence: JSON.stringify(['send-dlq', environment, message.id]) });
        message.ack();
      } catch {
        logError(env, 'send_dlq_alert_failed');
        retry(message);
      }
    } else if (batch.queue === env.SEND_QUEUE_NAME) {
      const value = message.body;
      if (isNotice(value)) {
        handled = true;
        try { await mailbox(value.ws, value.mb).recordStoredResults(value.ws, value.mb, value.sendId, value.fence); }
        catch {
          failed = true;
          logError(env, 'send_notice_rpc_failed');
        }
        // A notice is only a hint. The mailbox may back off its row while
        // restoring; a failed RPC still leaves the durable row for the cron.
        message.ack();
      } else if (env.MAIL_SEND_ENABLED !== 'on') {
        message.ack();
      } else {
        handled = true;
        try {
          const outcome = await dispatchSend(value, {
            mailbox, quota: () => quotaPort(env, mailbox), now,
            request: ({ ws, mb, sendId }, fence) => mailbox(ws, mb).sendRequest(ws, mb, sendId, fence),
            email: () => env.EMAIL,
            storeResult: row => storeSendResult(env.DIRECTORY, row),
            notify: async notice => { await env.SEND.send(notice); },
            countError: code => countError(env, code),
          });
          if (outcome.ack) message.ack();
          else retry(message);
        } catch {
          logError(env, 'send_dispatch_failed');
          retry(message);
        }
      }
    } else {
      logError(env, 'send_queue_unexpected');
      retry(message);
    }
  }
  return retried ? 'retry' : failed ? 'failed' : handled ? 'ok' : 'disabled';
}

export default {
  queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext) {
    const operation = batch.queue === env.SEND_DLQ_NAME ? 'send_dlq'
      : batch.queue === env.SEND_QUEUE_NAME ? 'send' : 'unexpected_queue';
    return observeMailInvocation(ctx, env, 'mail-send', operation, async () => {
      try { return await consumeBatch(batch, env); }
      catch {
        countError(env, 'send_worker_failed');
        throw new Error('Mail sender queue handler failed');
      }
    });
  },
};
