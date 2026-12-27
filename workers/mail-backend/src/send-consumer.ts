import { LIMITS } from '../../../contracts/mail-api/src/limits.ts';
import type {
  AbandonAnswer, AuthorizeAnswer, ClaimAnswer, ClaimedRecipient, DelayAnswer, MarkAnswer, ProviderResult, ReportAnswer, RequestAnswer,
} from './mailbox-send-dispatch.ts';
import type { QuotaAnswer, QuotaPort, SendFence } from './mailbox-send-quota.ts';
import { validErrorCode, validProviderId, validSendId } from './mailbox-send-store.ts';
import type { SendRequest } from './send-mime.ts';
import type { SendDispatch } from './worker.ts';

export const RESERVATION_GRACE_MS = 2 * 60_000;
export const ABANDON_RETRY_MS = 60_000;
export const INVALID_RETRY_MS = 60 * 60_000;
export const STORED_NOTIFY_MS = 5 * 60_000;
export const UNCODED = 'uncoded';
// Outage codes for attempts that spent no provider time: the mailbox gives neither the provider's backoff nor its alert.
export const UNSENT = 'dispatch_unsent';
export const DAILY_LIMIT = 'E_DAILY_LIMIT_EXCEEDED';

export type ResultNotice = { kind: 'result'; ws: string; mb: string; sendId: string; fence: SendFence };

export interface ConsumerMailbox {
  claimSend(workspaceId: string, mailboxId: string, sendId: string): Promise<ClaimAnswer>;
  markSend(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, recipients: number[], released: SendFence[]): Promise<MarkAnswer>;
  sendRequest(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence): Promise<RequestAnswer>;
  authorizeDispatch(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, recipients: number[],
    quotaDayEnd: number): Promise<AuthorizeAnswer>;
  recordResult(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, result: ProviderResult): Promise<ReportAnswer>;
  delaySend(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, cause: 'gate' | 'provider_daily',
    resetAt?: number): Promise<DelayAnswer>;
  abandonClaim(workspaceId: string, mailboxId: string, sendId: string, fence: SendFence, retryAt: number): Promise<AbandonAnswer>;
}

export type EmailBinding = { send(request: SendRequest): Promise<unknown> };

export type StoredResult = { workspaceId: string; mailboxId: string; sendId: string; fence: SendFence; result: ProviderResult; createdAt: number };

export type ConsumerPorts = {
  mailbox(workspaceId: string, mailboxId: string): ConsumerMailbox;
  quota(): QuotaPort;
  request(message: SendDispatch, fence: SendFence): Promise<RequestAnswer>;
  email(): EmailBinding | undefined;
  storeResult(row: StoredResult): Promise<void>;
  notify(notice: ResultNotice): Promise<void>;
  countError?(code: string): void;
  now(): number;
};

export type DispatchOutcome =
  | { ack: true; step: 'invalid' | 'not_now' | 'refused' | 'gone' }
  | { ack: true; step: 'stale' | 'abandoned' | 'delayed' | 'recorded' | 'unrecorded' | 'stored'; fence: SendFence; cause?: string }
  | { ack: false; step: 'claim_failed' }
  | { ack: false; step: 'store_failed'; fence: SendFence };

// Error codes of the Email Service Workers binding (provisional until a provider receipt
// confirms the table): every code that is not listed is ambiguous.
const TRY_LATER = new Set(['E_RATE_LIMIT_EXCEEDED']);
const OUTAGE = new Set(['E_ACCOUNT_SUSPENDED', 'E_SENDER_NOT_VERIFIED', 'E_EMAIL_SENDING_NOT_READY']);
const OUTAGE_PREFIX = 'E_SENDER_DOMAIN_';
const REJECTED: Readonly<Record<string, string>> = {
  E_VALIDATION_ERROR: 'rejected',
  E_RECIPIENT_SUPPRESSED: 'suppressed',
  E_TOO_MANY_RECIPIENTS: 'too_many_recipients',
  E_TOO_MANY_ATTACHMENTS: 'too_many_attachments',
  E_CONTENT_TOO_LARGE: 'message_too_large',
  E_FIELD_MISSING: 'invalid_header',
  E_HEADER_NOT_ALLOWED: 'invalid_header',
  E_HEADER_USE_API_FIELD: 'invalid_header',
  E_HEADER_VALUE_INVALID: 'invalid_header',
  E_HEADER_VALUE_TOO_LONG: 'invalid_header',
  E_HEADER_NAME_INVALID: 'invalid_header',
  E_HEADERS_TOO_LARGE: 'invalid_header',
  E_HEADERS_TOO_MANY: 'invalid_header',
};
const AMBIGUOUS = new Set(['E_INTERNAL_SERVER_ERROR']);

export type SettledSend = { ok: true; value: unknown } | { ok: false; error: unknown };
export type SendClass = ProviderResult | { kind: 'provider_daily' };

// The fake binding uses the REST field. The Workers binding documents only messageId.
function droppedRecipientIndexes(dropped: unknown, recipients: readonly ClaimedRecipient[]): number[] {
  if (!Array.isArray(dropped) || dropped.length > LIMITS.recipientsPerMessage) return [];
  const addresses = new Set(recipients.map(({ email }) => email));
  const folded = new Map<string, string | null>();
  for (const address of addresses) {
    const key = address.toLowerCase();
    folded.set(key, folded.has(key) ? null : address);
  }
  const matched = new Set<string>();
  for (const address of dropped) {
    if (typeof address !== 'string' || address.length > LIMITS.addressBytes || !/^[\x21-\x7e]+$/.test(address)) continue;
    const recipient = addresses.has(address) ? address : folded.get(address.toLowerCase());
    if (recipient) matched.add(recipient);
  }
  return recipients.filter(({ email }) => matched.has(email)).map(({ idx }) => idx);
}

export function classifySend(settled: SettledSend, recipients: readonly ClaimedRecipient[] = []): SendClass {
  if (settled.ok) {
    const response = settled.value !== null && typeof settled.value === 'object'
      ? settled.value as { messageId?: unknown; suppressed_recipients?: unknown } : {};
    const id = response.messageId;
    const suppressed = droppedRecipientIndexes(response.suppressed_recipients, recipients);
    return { kind: 'accepted', messageId: typeof id === 'string' && validProviderId(id) ? id : null,
      ...(suppressed.length > 0 && { suppressed }) };
  }
  const { error } = settled;
  const raw = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (!validErrorCode(raw)) return { kind: 'ambiguous', code: UNCODED };
  if (raw === DAILY_LIMIT) return { kind: 'provider_daily' };
  if (TRY_LATER.has(raw)) return { kind: 'try_later' };
  if (OUTAGE.has(raw) || raw.startsWith(OUTAGE_PREFIX)) return { kind: 'outage', code: raw };
  if (Object.hasOwn(REJECTED, raw)) return { kind: 'rejected', reason: REJECTED[raw] };
  if (AMBIGUOUS.has(raw)) return { kind: 'ambiguous' };
  return { kind: 'ambiguous', code: raw };
}

const log = (ports: ConsumerPorts, code: string, error?: unknown) => {
  ports.countError?.(code);
  console.error({ code, ...(error !== undefined && { errorType: typeof error }) });
};

function isDispatch(value: unknown): value is SendDispatch {
  const message = value as Partial<SendDispatch> | null;
  return !!message && typeof message === 'object' && message.kind === 'dispatch' && typeof message.ws === 'string' && !!message.ws &&
    typeof message.mb === 'string' && !!message.mb && validSendId(message.sendId);
}

export async function dispatchSend(message: unknown, ports: ConsumerPorts): Promise<DispatchOutcome> {
  if (!isDispatch(message)) {
    log(ports, 'send_message_invalid');
    return { ack: true, step: 'invalid' };
  }
  const { ws, mb, sendId } = message;
  const mailbox = ports.mailbox(ws, mb);
  let claim: ClaimAnswer;
  try { claim = await mailbox.claimSend(ws, mb, sendId); }
  catch (error) {
    log(ports, 'send_claim_failed', error);
    return { ack: false, step: 'claim_failed' };
  }
  if (claim.status !== 'claimed') return { ack: true, step: claim.status };
  const { fence } = claim;
  const recipients = claim.recipients.map(({ idx }) => idx);
  const scope = { workspaceId: ws, mailboxId: mb, sendId };
  const stale = (): DispatchOutcome => ({ ack: true, step: 'stale', fence });
  const abandon = async (cause: string, retryAt = ports.now() + ABANDON_RETRY_MS): Promise<DispatchOutcome> => {
    try { await mailbox.abandonClaim(ws, mb, sendId, fence, retryAt); }
    catch (error) { log(ports, 'send_abandon_failed', error); }
    return { ack: true, step: 'abandoned', fence, cause };
  };
  // Only this consumer knows that an authorized attempt sent nothing. Unless that reaches the mailbox or D1, the attempt
  // counts as ambiguous and its quota charge stays.
  const recordUnsent = (code: string) => record(message, ports, mailbox, fence, { kind: 'outage', code });
  const abandonAuthorized = async (cause: string): Promise<DispatchOutcome> => {
    try {
      const abandoned = await mailbox.abandonClaim(ws, mb, sendId, fence, ports.now() + ABANDON_RETRY_MS);
      if (abandoned.status === 'ok') return { ack: true, step: 'abandoned', fence, cause };
    } catch (error) { log(ports, 'send_abandon_failed', error); }
    return recordUnsent(UNSENT);
  };
  const delayForGate = async (resetAt: number): Promise<DispatchOutcome> => {
    let delayed: DelayAnswer;
    try { delayed = await mailbox.delaySend(ws, mb, sendId, fence, 'gate', resetAt); }
    catch (error) {
      log(ports, 'send_delay_failed', error);
      return abandon('delay');
    }
    return delayed.status === 'delayed' ? { ack: true, step: 'delayed', fence } : stale();
  };
  if (!recipients.length) return abandon('recipients');

  const quota = ports.quota();
  let reserved: QuotaAnswer;
  try { reserved = await quota.reserve(scope, fence, recipients, claim.release, claim.leaseUntil + RESERVATION_GRACE_MS); }
  catch (error) {
    log(ports, 'send_quota_failed', error);
    return abandon('quota');
  }
  if (reserved.status === 'exhausted') return delayForGate(reserved.resetAt);
  if (reserved.status !== 'ok') return abandon('quota_stale');

  let marked: MarkAnswer;
  try { marked = await mailbox.markSend(ws, mb, sendId, fence, recipients, claim.release); }
  catch (error) {
    log(ports, 'send_mark_failed', error);
    return abandon('mark');
  }
  if (marked.status !== 'ok') return stale();

  let confirmed: QuotaAnswer;
  try { confirmed = await quota.confirm(scope, fence, recipients); }
  catch (error) {
    log(ports, 'send_quota_failed', error);
    return abandon('quota');
  }
  if (confirmed.status === 'exhausted') return delayForGate(confirmed.resetAt);
  if (confirmed.status !== 'ok') return abandon('quota_stale');
  const email = ports.email();
  if (!email) {
    log(ports, 'send_binding_missing');
    return abandon('binding');
  }
  let built: RequestAnswer;
  try { built = await ports.request(message, fence); }
  catch (error) {
    log(ports, 'send_request_failed', error);
    return abandon('request');
  }
  if (built.status === 'stale') return abandon('request_stale');
  if (built.status !== 'ok') return abandon('request_invalid', ports.now() + INVALID_RETRY_MS);

  const t0 = ports.now();
  let authorized: AuthorizeAnswer;
  try { authorized = await mailbox.authorizeDispatch(ws, mb, sendId, fence, recipients, confirmed.dayEnd); }
  catch (error) {
    log(ports, 'send_authorize_failed', error);
    return abandonAuthorized('authorize');
  }
  if (authorized.status === 'quota_window') return abandon('quota_window', authorized.retryAfter);
  if (authorized.status !== 'ok') return stale();

  const deadline = t0 + authorized.remainingMs;
  if (!(ports.now() < deadline)) {
    log(ports, 'send_deadline_missed');
    return abandonAuthorized('deadline');
  }
  let call: Promise<unknown>;
  try { call = email.send(built.request); }
  catch (error) { call = Promise.reject(error); }
  const settled = await call.then((value): SettledSend => ({ ok: true, value }), (error: unknown): SettledSend => ({ ok: false, error }));
  if (!settled.ok) ports.countError?.('send_provider_failed');
  const classified = classifySend(settled, claim.recipients);

  if (classified.kind === 'provider_daily') {
    try {
      const delayed = await mailbox.delaySend(ws, mb, sendId, fence, 'provider_daily');
      if (delayed.status === 'delayed') return { ack: true, step: 'delayed', fence };
    } catch (error) { log(ports, 'send_delay_failed', error); }
    return recordUnsent(DAILY_LIMIT);
  }
  return record(message, ports, mailbox, fence, classified);
}

async function record(message: SendDispatch, ports: ConsumerPorts, mailbox: ConsumerMailbox, fence: SendFence,
  result: ProviderResult): Promise<DispatchOutcome> {
  const { ws, mb, sendId } = message;
  let answer: ReportAnswer | undefined;
  try { answer = await mailbox.recordResult(ws, mb, sendId, fence, result); }
  catch (error) { log(ports, 'send_record_failed', error); }
  if (answer?.status === 'recorded') return { ack: true, step: 'recorded', fence };
  const final = answer?.status === 'stale' || answer?.status === 'gone';
  if (final && (result.kind === 'try_later' || result.kind === 'outage' || result.kind === 'rejected')) {
    try { await ports.quota().release({ workspaceId: ws, mailboxId: mb, sendId }, [fence]); }
    catch (error) { log(ports, 'send_stale_release_failed', error); }
    return { ack: true, step: 'unrecorded', fence };
  }
  if (final && result.kind === 'ambiguous') return { ack: true, step: 'unrecorded', fence };
  try { await ports.storeResult({ workspaceId: ws, mailboxId: mb, sendId, fence, result, createdAt: ports.now() }); }
  catch (error) {
    log(ports, 'send_result_store_failed', error);
    return { ack: false, step: 'store_failed', fence };
  }
  try { await ports.notify({ kind: 'result', ws, mb, sendId, fence }); }
  catch (error) { log(ports, 'send_notice_failed', error); }
  return { ack: true, step: 'stored', fence };
}

export async function storeSendResult(db: Pick<D1Database, 'prepare'>, row: StoredResult): Promise<void> {
  const { result } = row;
  const messageId = result.kind === 'accepted' ? result.messageId : null;
  const detail = result.kind === 'rejected' ? result.reason : result.kind === 'outage' || result.kind === 'ambiguous' ? result.code ?? null : null;
  const suppressed = result.kind === 'accepted' ? [...new Set(result.suppressed ?? [])].reduce((mask, idx) => mask + 2 ** idx, 0) : 0;
  await db.prepare(`INSERT INTO send_results (workspace_id, mailbox_id, send_id, fence_epoch, fence_attempt, kind, message_id, detail,
      suppressed, created_at, notify_after) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
    .bind(row.workspaceId, row.mailboxId, row.sendId, row.fence.epoch, row.fence.attempt, result.kind, messageId, detail, suppressed,
      row.createdAt, row.createdAt + STORED_NOTIFY_MS)
    .run();
}
