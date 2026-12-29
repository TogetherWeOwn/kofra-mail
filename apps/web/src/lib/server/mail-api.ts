import { API_PREFIX, LIMITS, ROUTES, STAFF_TARGETS, MailApiError, attachmentDisposition, mailboxContext, problem } from '@riaklo/mail-contract';
import type { ContentUrl, MailErrorCode, Member, Operation, Problem, RouteSpec, Session } from '@riaklo/mail-contract';
import { contentFrameUrl, separateContentOrigin } from '../content-origin.ts';
import { LINK_STORAGE_OPS, runLinkStorage, type LinkStorageEnvironment } from './link-storage.ts';
import { Directory, type DirectoryDatabase } from './mail-directory.ts';
import { resolveStaffInbox } from './staff-inbox-access.ts';
import { saveAttachmentToDrive, type DriveBinding } from './drive-save.ts';
import { LINK_UPLOAD_OPS, linkUploadsAvailable, runLinkUpload, workspaceLinkLimits, type LinkUploadEnv } from '../../../../../workers/mail-backend/src/link-uploads.ts';
import { mailNamespace, staffInboxOperation, type StaffInboxEnvironment } from '../../../../../workers/mail-backend/src/staff-inbox.ts';
import { mailboxName } from '../../../../../workers/mail-backend/src/mailbox-name.ts';
import type { LinkDatabase } from '@riaklo/mail-link-storage';
import type { MailObservationEnv } from '../../../../../packages/mail-core/src/observability.ts';

export interface LocalPrincipal {
  userId: string;
  /** The core account id, which Drive keys files on. */
  accountId?: string;
  name: string;
  workspaceId: string;
  role: 'member' | 'admin';
  authTime: number;
  credentialEpoch: number;
  csrfToken: string;
}
export interface ContentClaims {
  ws: string; mb: string; msg: string; sub: string; ep: number; ri?: boolean; part?: number;
}
export type OperationResult = {
  body?: unknown;
  status?: number;
  replayed?: boolean;
  idempotencyKey?: string;
  error?: { code: MailErrorCode } & Pick<Partial<Problem>, 'errors' | 'limit' | 'retryAfterSeconds'>;
};
const rateBindings = {
  reads: 'MAIL_RATE_READS',
  writes: 'MAIL_RATE_WRITES',
  uploads: 'MAIL_RATE_UPLOADS',
  sends: 'MAIL_RATE_SENDS',
  undo: 'MAIL_RATE_UNDO',
  undo_flood: 'MAIL_RATE_UNDO_FLOOD',
  admin_writes: 'MAIL_RATE_ADMIN_WRITES',
} as const;
type RateBucket = keyof typeof rateBindings;
interface RateLimitBinding {
  limit(input: { key: string }): Promise<{ success: boolean }>;
}
type RateLimitBindings = Partial<Record<(typeof rateBindings)[RateBucket], RateLimitBinding>>;

interface MailboxNamespace {
  getByName(name: string): {
    mailApi(ws: string, mb: string, operation: Operation, params: Record<string, string>, input: unknown,
      options: { idempotencyKey?: string; ifMatch?: string; canSendAs: string[]; pendingPrimary?: string; cursorScope?: string; userId?: string;
        httpWrite?: { stream: ReadableStream<Uint8Array> | null; mediaType: string; contentLength: string | null;
          query: [string, string][] } }): Promise<OperationResult>;
    mailContent?(ws: string, mb: string, messageId: string, part: number): Promise<{
      body?: { stream: ReadableStream<Uint8Array>; name: string; sizeBytes: number } | { auth: string };
      error?: { code: MailErrorCode };
    }>;
  };
}

export interface MailApiEnvironment extends RateLimitBindings, LinkStorageEnvironment, LinkUploadEnv, MailObservationEnv, StaffInboxEnvironment {
  MAIL_RATE_LINK_PARTS?: RateLimitBinding;
  MAIL_LOCAL_API?: string;
  MAIL_ACCESS_ISSUER?: string;
  MAIL_ACCESS_AUDIENCE?: string;
  MAIL_DRAFT_UPLOADS_ENABLED?: string;
  MAIL_SEND_ENABLED?: string;
  MAIL_DEV_SESSION?: {
    resolve(request: Request): Promise<LocalPrincipal | null>;
    members?(workspaceId: string): Promise<Omit<Member, 'hasMailbox'>[]>;
  };
  DIRECTORY?: DirectoryDatabase;
  MAILBOX?: MailboxNamespace & { jurisdiction?(region: 'eu'): MailboxNamespace };
  MAIL_CONTENT_ENABLED?: string;
  MAIL_CONTENT_ORIGIN?: string;
  MAIL_CONTENT?: { mintForWeb(purpose: 'body' | 'att', claims: ContentClaims): Promise<ContentUrl> };
  DRIVE?: DriveBinding;
}

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const m3 = new Set<Operation>(['sendDraft', 'listSends', 'getSend', 'undoSend']);
const uploads = new Set<Operation>(['createUpload', 'deleteUpload']);
const matchers = (Object.entries(ROUTES) as [Operation, RouteSpec][]).map(([op, route]) => ({
  op, route, pattern: new RegExp(`^${API_PREFIX}${route.path.replace(/\{([A-Za-z]+)\}/g, '(?<$1>[^/]+)')}$`),
}));
const rateLimitPeriodSeconds = 60;
const keyPattern = /^[A-Za-z0-9_-]{1,64}$/;
const jsonFields: Partial<Record<Operation, readonly string[]>> = {
  updateThreads: ['ids', 'set', 'ifFolders'], getBodyUrl: ['remoteImages'],
  createLabel: ['name'], renameLabel: ['name'], updateSettings: ['signature', 'defaultFrom', 'undoSeconds', 'replyFromReceivedAddress'],
  createDraft: ['from', 'to', 'cc', 'bcc', 'subject', 'body', 'attachments', 'inReplyTo', 'forwardOf'],
  addDomain: ['name', 'kind', 'aliasOf'], createMailbox: ['primaryAddress', 'displayName', 'ownerUserId'],
  updateMailbox: ['displayName', 'ownerUserId'], createAlias: ['mailboxId', 'address', 'sendAs'],
  rotateLinkLocationCredentials: ['read', 'write'], createLinkUpload: ['name', 'size'],
};
jsonFields.replaceDraft = jsonFields.createDraft;

export function fail(code: MailErrorCode, extra: Omit<Partial<Problem>, 'code' | 'status' | 'type'> = {}): never {
  throw new MailApiError(problem(code, extra));
}

function rateBinding(env: MailApiEnvironment, bucket: RateBucket): RateLimitBinding {
  try {
    const binding = env[rateBindings[bucket]];
    if (typeof binding?.limit === 'function') return binding;
  } catch {
  }
  return fail('unavailable');
}

async function checkRate(binding: RateLimitBinding, bucket: RateBucket | 'link_parts', key: string): Promise<void> {
  let success: unknown;
  try {
    success = (await binding.limit({ key }))?.success;
  } catch {
    fail('unavailable');
  }
  if (success === true) return;
  if (success !== false) fail('unavailable');
  console.warn({ bucket, count: 1 });
  fail('rate_limited', { retryAfterSeconds: rateLimitPeriodSeconds });
}

function parsePath(pattern: RegExp, pathname: string): Record<string, string> {
  const raw = pattern.exec(pathname)?.groups ?? {};
  try { return Object.fromEntries(Object.entries(raw).map(([name, value]) => [name, decodeURIComponent(value)])); }
  catch { return fail('not_found'); }
}

const pageQuery = (key: string, value: string): unknown => {
  if (key !== 'limit') return value;
  if (!/^\d{1,3}$/.test(value)) fail('invalid_request', { errors: [{ field: '/limit', code: 'invalid' }] });
  const limit = Number(value);
  if (limit < 1 || limit > LIMITS.pageSizeMax) fail('invalid_request', { errors: [{ field: '/limit', code: 'invalid' }] });
  return limit;
};

function parseQuery(url: URL, route: RouteSpec): Record<string, unknown> {
  // A plain object is required by DO RPC.
  const result: Record<string, unknown> = {};
  for (const [key, value] of url.searchParams) {
    if (!route.query.includes(key)) fail('unknown_field');
    if (Object.hasOwn(result, key)) fail('invalid_request', { errors: [{ field: `/${key}`, code: 'invalid' }] });
    result[key] = pageQuery(key, value);
  }
  return result;
}

async function readJson(request: Request, op: Operation): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') fail('unsupported_media_type');
  // JSON may use six-byte escape sequences for one byte of draft text.
  const max = LIMITS.bodyBytes * 6 + 512 * 1024;
  if (Number(request.headers.get('content-length')) > max) fail('payload_too_large', { limit: max });
  if (!request.body) fail('invalid_request');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let text = '';
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        void reader.cancel().catch(() => {});
        fail('payload_too_large', { limit: max });
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const input: unknown = JSON.parse(text);
    if (op === 'replaceDraft') return input as Record<string, unknown>;
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid_request');
    const fields = jsonFields[op];
    if (ROUTES[op].idempotency !== 'required' && fields && Object.keys(input).some((key) => !fields.includes(key))) fail('unknown_field');
    return input as Record<string, unknown>;
  } catch (error) {
    if (error instanceof MailApiError) throw error;
    return fail('invalid_request');
  } finally {
    reader.releaseLock();
  }
}

export async function handleMailApi(request: Request, env: MailApiEnvironment = {}, requestId: string = crypto.randomUUID()): Promise<Response> {
  const headers = new Headers({ 'cache-control': 'no-store', 'x-request-id': requestId, 'x-content-type-options': 'nosniff' });
  const respond = (body: unknown, status: number) => {
    if (status === 204) return new Response(null, { status, headers });
    headers.set('content-type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify(body), { status, headers });
  };
  try {
    const url = new URL(request.url);
    const local = env.MAIL_LOCAL_API === 'on' && loopback.has(url.hostname) ? env.MAIL_DEV_SESSION : undefined;
    if (!local && (env.MAIL_STAFF_INBOX_ENABLED !== 'on' || url.protocol !== 'https:')) fail('not_found');
    const origin = request.headers.get('origin');
    if (request.method === 'GET' && origin && origin !== url.origin) fail('forbidden');
    const matched = matchers.find(({ op, route, pattern }) => {
      if (request.method !== route.method) return false;
      if (local) return pattern.test(url.pathname);
      return staffInboxOperation(op) && url.pathname === API_PREFIX + (STAFF_TARGETS[op]?.path ?? route.path);
    });
    if (!matched) fail('not_found');
    const { route, op, pattern } = matched;
    const target = !local && STAFF_TARGETS[op];
    let staffParams: Record<string, string> | undefined;
    if (target) {
      const values = url.searchParams.getAll(target.param);
      if (values.length !== 1 || !keyPattern.test(values[0])) fail('invalid_request');
      staffParams = { [target.param]: values[0] };
      url.searchParams.delete(target.param);
    }
    if (!local && !env.DIRECTORY) fail('unavailable');
    const staff = !local && env.DIRECTORY ? await resolveStaffInbox(request, env, env.DIRECTORY) : undefined;
    const principal = local ? await local.resolve(request) : staff?.principal;
    if (!principal) fail('unauthenticated');
    if (request.method !== 'GET' && (origin !== url.origin || !principal.csrfToken || request.headers.get('x-csrf-token') !== principal.csrfToken)) fail('csrf_failed');
    if (route.access === 'admin' && principal.role !== 'admin') fail('forbidden');
    if (route.reauth && Date.now() - principal.authTime > 600_000) fail('reauth_required', { maxAgeSeconds: 600 });
    if (!env.DIRECTORY || !env.MAILBOX) fail('unavailable');
    const directory = new Directory(env.DIRECTORY, principal.workspaceId, local?.members?.bind(local));
    const mailbox = staff?.mailbox ?? await directory.byUser(principal.userId);
    if (route.access !== 'admin' && op !== 'getSession' && !mailbox) fail('forbidden');
    const expected = request.headers.get('x-mail-context');
    if (expected !== null || url.searchParams.has('bound')) {
      // The marker makes older servers reject this operation as an unknown
      // query field instead of silently ignoring its precondition.
      const markers = url.searchParams.getAll('bound');
      if (!route.query.includes('bound') || markers.length !== 1 || markers[0] !== '1') fail('invalid_request');
      if (!mailbox || expected !== mailboxContext(principal.userId, principal.workspaceId, mailbox.id)) fail('forbidden');
      url.searchParams.delete('bound');
    }
    const sendEnabled = !staff && env.MAIL_SEND_ENABLED === 'on';
    const draftUploadsEnabled = !staff && env.MAIL_DRAFT_UPLOADS_ENABLED === 'on';
    if ((m3.has(op) && !sendEnabled) || (uploads.has(op) && !draftUploadsEnabled)) fail('not_implemented');
    const linkOp = LINK_UPLOAD_OPS.has(op);
    const driveAccount = !staff && env.DRIVE && 'accountId' in principal ? principal.accountId : undefined;
    if (op === 'importFromDrive' || (op === 'saveAttachmentToDrive' && !driveAccount)) fail('feature_unavailable');
    const linkDb = (env.DIRECTORY.withSession?.('first-primary') ?? env.DIRECTORY) as unknown as LinkDatabase;
    const fileLinksAvailable = !staff && (linkOp || op === 'getSession') && !!mailbox && typeof env.MAIL_RATE_LINK_PARTS?.limit === 'function' &&
      await linkUploadsAvailable(linkDb, env, principal.workspaceId);
    if (linkOp && !fileLinksAvailable) fail('feature_unavailable');
    const contentOrigin = !staff && env.MAIL_CONTENT_ENABLED === 'on' ? separateContentOrigin(env.MAIL_CONTENT_ORIGIN, url, true) : undefined;
    const content = contentOrigin ? env.MAIL_CONTENT : undefined;
    const contentUrl = op === 'getBodyUrl' || op === 'getAttachmentUrl';
    if (contentUrl && !content) fail('feature_unavailable');

    let undoParams: Record<string, string> | undefined;
    if (op === 'sendDraft' || op === 'undoSend') {
      if (!mailbox) fail('forbidden');
      if (op === 'sendDraft') await checkRate(rateBinding(env, 'sends'), 'sends', mailbox.id);
      else {
        const undo = rateBinding(env, 'undo');
        await checkRate(rateBinding(env, 'undo_flood'), 'undo_flood', principal.userId);
        undoParams = parsePath(pattern, url.pathname);
        await checkRate(undo, 'undo', JSON.stringify([mailbox.id, undoParams.sendId]));
      }
    } else if (op === 'putLinkPart') {
      await checkRate(env.MAIL_RATE_LINK_PARTS!, 'link_parts', principal.userId);
    } else {
      const bucket = route.method === 'GET' ? 'reads' : route.access === 'admin' ? 'admin_writes'
        : op === 'createUpload' ? 'uploads' : 'writes';
      await checkRate(rateBinding(env, bucket), bucket, bucket === 'admin_writes' ? principal.workspaceId : principal.userId);
    }

    const idempotencyKey = request.headers.get('idempotency-key') ?? undefined;
    const ifMatch = request.headers.get('if-match') ?? undefined;
    if ((route.idempotency === 'required' && !idempotencyKey) || (route.ifMatch === 'required' && !ifMatch)) fail('precondition_required');
    if (idempotencyKey !== undefined && !keyPattern.test(idempotencyKey)) fail('invalid_request', { errors: [{ field: '/Idempotency-Key', code: 'invalid' }] });
    if (ifMatch !== undefined && !keyPattern.test(ifMatch)) fail('invalid_request', { errors: [{ field: '/If-Match', code: 'invalid' }] });
    const keyedMailbox = op === 'createDraft' || op === 'createLabel' || op === 'createUpload' || op === 'createLinkUpload';
    const httpWrite = keyedMailbox ? { stream: request.body, mediaType: request.headers.get('content-type') ?? '',
      contentLength: request.headers.get('content-length'), query: [...url.searchParams] } : undefined;
    const query = httpWrite ? {} : parseQuery(url, route);
    const params = staffParams ?? undoParams ?? parsePath(pattern, url.pathname);
    const input = !httpWrite && route.body === 'json' ? await readJson(request, op) : query;
    if (op === 'getBodyUrl' && (!('remoteImages' in input) || typeof input.remoteImages !== 'boolean')) fail('invalid_request', { errors: [{ field: '/remoteImages', code: 'invalid' }] });

    // Rate limiting and reading the request body can outlive an assignment.
    // Check the primary again immediately before dispatching a bound operation.
    if (expected !== null) {
      const current = staff ? await staff.lookup() : await new Directory(env.DIRECTORY, principal.workspaceId).byUser(principal.userId);
      if (!current || current.id !== mailbox?.id) fail('forbidden');
    }

    let result: OperationResult;
    if (route.access === 'admin') {
      result = LINK_STORAGE_OPS.has(op)
        ? await runLinkStorage(op, { db: env.DIRECTORY, workspaceId: principal.workspaceId, principal, env, params, input, idempotencyKey })
        : await directory.run(op, params, input, idempotencyKey);
    } else if (linkOp && op !== 'createLinkUpload' && mailbox) {
      result = await runLinkUpload(op, { db: linkDb, env, ws: principal.workspaceId, mb: mailbox.id, now: Date.now(), input, idempotencyKey, request, params });
    } else if (op === 'saveAttachmentToDrive') {
      // Every save takes this branch, so the attachment bytes never reach the generic response path.
      if (!mailbox || !driveAccount || !env.DRIVE) return fail('not_found');
      const { messageId, part } = params;
      const box = mailNamespace(env, principal.workspaceId, env.MAILBOX).getByName(mailboxName(principal.workspaceId, mailbox.id));
      result = await saveAttachmentToDrive({
        db: linkDb, drive: env.DRIVE, workspaceId: principal.workspaceId, mailboxId: mailbox.id, accountId: driveAccount,
        idempotencyKey: idempotencyKey!, messageId, part: Number(part), now: Date.now(),
        // The mailbox half of the same operation returns the bytes to this Worker only. They go to Drive, never to the browser.
        async read() {
          const { body, error } = await box.mailApi(principal.workspaceId, mailbox.id, op, params, {},
            { canSendAs: [], cursorScope: principal.userId, userId: principal.userId });
          if (error) fail(error.code, { retryAfterSeconds: error.retryAfterSeconds });
          const attachment = body as { name?: string; stream?: ReadableStream } | undefined;
          if (!attachment?.stream || typeof attachment.name !== 'string') return fail('not_found');
          return { name: attachment.name, bytes: await new Response(attachment.stream).arrayBuffer() };
        },
      });
    } else if (op === 'listIdentities' && mailbox) {
      result = { body: { items: await directory.identities(mailbox.id) } };
    } else {
      if (mailbox) {
        const draftWrite = op === 'createDraft' || op === 'replaceDraft';
        const settings = op === 'getSettings' || op === 'updateSettings';
        const identities = draftWrite || settings ? await directory.identities(mailbox.id) : [];
        const canSendAs = identities.filter((identity) => draftWrite || identity.sendAs === 'active').map((identity) => identity.email);
        const pendingPrimary = settings ? identities.find((identity) => identity.primary && identity.sendAs === 'pending')?.email : undefined;
        const namespace = mailNamespace(env, principal.workspaceId, env.MAILBOX);
        result = await namespace.getByName(mailboxName(principal.workspaceId, mailbox.id)).mailApi(
          principal.workspaceId, mailbox.id, op,
          { ...Object.fromEntries(Object.entries(query).map(([key, value]) => [key, String(value)])), ...params }, input,
          { idempotencyKey, ifMatch, canSendAs, pendingPrimary, cursorScope: principal.userId, userId: principal.userId, ...(httpWrite && { httpWrite }) },
        );
      } else result = { body: { state: 'unprovisioned' } };
      if (!result.error && op === 'getSession') {
        const session: Session = {
          user: { id: principal.userId, name: principal.name }, mailbox: mailbox ? { id: mailbox.id, primaryAddress: mailbox.primary_address } : undefined,
          workspace: { id: principal.workspaceId, role: principal.role }, csrfToken: principal.csrfToken,
          authTime: new Date(principal.authTime).toISOString(), limits: { ...LIMITS, linkFileBytes: workspaceLinkLimits(env, principal.workspaceId).file },
          features: { drive: !!driveAccount, htmlContent: Boolean(content), m3: sendEnabled, draftUploads: draftUploadsEnabled, fileLinks: fileLinksAvailable,
            ...(staff && { staffInbox: true }) },
          state: (result.body as { state: string }).state,
        };
        result = { body: session };
      }
      if (!result.error && mailbox && contentUrl && content) {
        const value = await content.mintForWeb(op === 'getBodyUrl' ? 'body' : 'att', {
          ws: principal.workspaceId, mb: mailbox.id, msg: params.messageId,
          sub: principal.userId, ep: principal.credentialEpoch,
          ...(op === 'getBodyUrl' ? { ri: input.remoteImages as boolean } : { part: Number(params.part) }),
        });
        const signedUrl = contentFrameUrl(value.url, contentOrigin);
        if (!signedUrl) fail('unavailable');
        result = { body: { url: signedUrl, expiresAt: value.expiresAt } };
      }
    }
    // The save that answered, also on its problem response.
    if (result.idempotencyKey) headers.set('idempotency-key', result.idempotencyKey);
    if (result.error) {
      const { code, ...fields } = result.error;
      fail(code, fields);
    }
    if (result.replayed) headers.set('idempotency-replayed', 'true');
    if (result.status !== undefined && result.status !== route.success) fail('unavailable');
    return respond(result.body, result.status ?? route.success);
  } catch (error) {
    const value = error instanceof MailApiError ? error.problem : problem('internal');
    if (value.retryAfterSeconds !== undefined || value.status === 429 || value.status === 503) headers.set('retry-after', String(value.retryAfterSeconds ?? 1));
    headers.set('content-type', 'application/problem+json');
    return new Response(JSON.stringify({ ...value, ...((value.status === 429 || value.status === 503) && value.retryAfterSeconds === undefined ? { retryAfterSeconds: 1 } : {}), requestId: headers.get('x-request-id') }), { status: value.status, headers });
  }
}

export async function handleStaffAttachment(request: Request, env: MailApiEnvironment): Promise<Response> {
  const headers = new Headers({
    'cache-control': 'no-store',
    'content-security-policy': "sandbox; default-src 'none'",
    'cross-origin-resource-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  });
  try {
    const url = new URL(request.url);
    const [messageId, extraId] = url.searchParams.getAll('messageId');
    const [part, extraPart] = url.searchParams.getAll('part');
    if (env.MAIL_STAFF_INBOX_ENABLED !== 'on' || url.protocol !== 'https:' ||
        url.pathname !== '/api/staff/attachment' || !messageId || !part || extraId !== undefined || extraPart !== undefined ||
        !keyPattern.test(messageId) || !/^[1-9]\d{0,8}$/.test(part)) fail('not_found');
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) fail('forbidden');
    if (!env.DIRECTORY || !env.MAILBOX) fail('unavailable');
    const staff = await resolveStaffInbox(request, env, env.DIRECTORY);
    if (!staff) fail('unauthenticated');
    const { workspaceId } = staff.principal;
    await checkRate(rateBinding(env, 'reads'), 'reads', staff.mailbox.id);
    const mailbox = mailNamespace(env, workspaceId, env.MAILBOX).getByName(mailboxName(workspaceId, staff.mailbox.id));
    if (!mailbox.mailContent) fail('unavailable');
    const { body, error } = await mailbox.mailContent(workspaceId, staff.mailbox.id, messageId, Number(part));
    if (error) fail(error.code);
    if (!body || !('stream' in body)) fail('not_found');
    headers.set('content-type', 'application/octet-stream');
    headers.set('content-disposition', attachmentDisposition(body.name));
    headers.set('content-length', String(body.sizeBytes));
    return new Response(body.stream, { headers });
  } catch (error) {
    const status = error instanceof MailApiError ? error.problem.status : 503;
    return new Response(null, { headers, status });
  }
}
