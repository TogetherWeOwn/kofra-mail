import { ERROR_STATUS, MailApiError, isMailApiError, problem } from './errors.ts';
import type { MailErrorCode, Problem } from './errors.ts';
import { mailboxContext } from './headers.ts';
import { API_PREFIX, ROUTES, STAFF_TARGETS } from './routes.ts';
import type { Conditional, Idempotent, MailService, Operation, UploadInput } from './service.ts';
import type { Session } from './wire.ts';

interface Call {
  params?: Record<string, string | number>;
  signal?: AbortSignal;
  onHttpFailure?: () => void;
  query?: object;
  json?: unknown;
  upload?: UploadInput;
  options?: Partial<Conditional & Idempotent>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProblem(value: unknown, status: number): value is Problem {
  return isObject(value) && typeof value.type === 'string' && typeof value.title === 'string'
    && typeof value.code === 'string' && Object.hasOwn(ERROR_STATUS, value.code)
    && value.status === status && ERROR_STATUS[value.code as MailErrorCode] === status;
}

function unexpected(response: Response): MailApiError {
  const requestId = response.headers.get('X-Request-Id');
  return new MailApiError({ ...problem('internal', { title: 'Unexpected mail API response', ...(requestId && { requestId }) }), status: response.status });
}

function contextOf(session: Session | undefined): string | undefined {
  return session?.mailbox && mailboxContext(session.user.id, session.workspace.id, session.mailbox.id);
}

export class MailSessionTimeoutError extends Error {
  constructor() {
    super('Mail session check timed out');
    this.name = 'MailSessionTimeoutError';
  }
}

/**
 * Same-origin browser adapter. The local HTTP harness injects `fetch`.
 * Server problems reject with a `MailApiError` carrying a catalogue code.
 * Fetch failures propagate unchanged. Local timeouts and caller cancellation
 * bypass `onProblem`. Once a session problem reaches `onProblem`, cancellation
 * cannot replace that read's failure. Exceptions from `onProblem` propagate to
 * the caller. A superseded session check adopts the latest check's result when
 * the older read settles.
 *
 * Both session options apply to `getSession()` and to the session read a
 * mutation starts or awaits for CSRF. If that read rejects, the mutation
 * rejects before sending. Neither option applies to the mutation request.
 */
export function createHttpMailService({ baseUrl = API_PREFIX, fetch: fetcher = globalThis.fetch, expectedMailbox, onProblem, sessionTimeoutMs, sessionSignal }: {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  /** Per-read deadline in milliseconds. Expiry rejects with a `MailSessionTimeoutError`. */
  sessionTimeoutMs?: number;
  /** Cancels session reads with the exact `sessionSignal.reason` value, which can be any type. */
  sessionSignal?: AbortSignal;
  expectedMailbox?: () => Session | undefined;
  /** `late`: a newer session check started after this mailbox-bound request was sent. That check may have read the session before the server refused the request. */
  onProblem?: (error: MailApiError, operation: Operation, late: boolean) => void;
} = {}): MailService {
  let end = baseUrl.length;
  while (end > 0 && baseUrl[end - 1] === '/') end--;
  const base = baseUrl.slice(0, end);
  let csrfToken: string | undefined;
  let staffInbox = false;
  let generation = 0;
  let latestSession: Promise<Session>;
  let pending = false;

  async function readSession() {
    if (sessionTimeoutMs === undefined && !sessionSignal) return request('getSession');
    const controller = new AbortController();
    const signal = sessionSignal ? AbortSignal.any([controller.signal, sessionSignal]) : controller.signal;
    signal.throwIfAborted();
    const timeout = sessionTimeoutMs === undefined ? undefined
      : setTimeout(() => controller.abort(new MailSessionTimeoutError()), sessionTimeoutMs);
    // An injected fetch (or its response body) can ignore cancellation.
    let onAbort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
    });
    signal.addEventListener('abort', onAbort);
    function stopWaitingForCancellation() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    }
    try {
      // Fetch can cancel and throw synchronously, settling both before the race starts.
      return await Promise.race([cancelled, request('getSession', { signal, onHttpFailure: stopWaitingForCancellation })]);
    } finally {
      stopWaitingForCancellation();
    }
  }

  function getSession(): Promise<Session> {
    // An explicit check must start after its caller's action. An older
    // response cannot replace the identity or token of a newer check.
    const version = ++generation;
    pending = true;
    latestSession = readSession().then(session => {
      if (version !== generation) return latestSession;
      if (typeof session.csrfToken !== 'string' || !session.csrfToken) {
        csrfToken = undefined;
        throw new MailApiError(problem('internal', { title: 'Mail session is missing a CSRF token' }));
      }
      staffInbox = session.features?.staffInbox === true;
      csrfToken = session.csrfToken;
      return session;
    }, cause => {
      if (version !== generation) return latestSession;
      throw cause;
    }).finally(() => { if (version === generation) pending = false; });
    return latestSession;
  }

  async function request<K extends Operation>(operation: K, call: Call = {}): Promise<Awaited<ReturnType<MailService[K]>>> {
    call.signal?.throwIfAborted();
    const route = ROUTES[operation];
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(call.query ?? {})) {
      if (value !== undefined) query.set(name, String(value));
    }
    const binding = route.query.includes('bound') ? expectedMailbox : undefined;
    const context = contextOf(binding?.());
    const intended = route.access === 'member' ? contextOf(expectedMailbox?.()) : undefined;
    const headers = new Headers({ Accept: 'application/json, application/problem+json' });
    if (binding) {
      if (!context) throw new MailApiError(problem('forbidden'));
      query.set('bound', '1');
      headers.set('X-Mail-Context', context);
    }
    let token = csrfToken;
    if (route.method !== 'GET' && (pending || !token)) {
      const next = await (pending ? latestSession : getSession());
      if (expectedMailbox && route.access === 'member' && (!intended || intended !== contextOf(next) || intended !== contextOf(expectedMailbox()))) {
        throw new MailApiError(problem('forbidden'));
      }
      token = next.csrfToken;
    }
    const target = staffInbox ? STAFF_TARGETS[operation] : undefined;
    const path = target?.path ?? route.path.replace(/\{([A-Za-z]+)\}/g, (_part, name: string) => {
      const segment = String(call.params?.[name]);
      // The URL parser normalizes dot segments even if they are percent-encoded.
      if (segment === '.' || segment === '..') throw new MailApiError(problem('invalid_request'));
      return encodeURIComponent(segment);
    });
    if (target) query.set(target.param, String(call.params?.[target.param]));
    const search = query.size ? `?${query}` : '';
    const version = generation;
    if (route.method !== 'GET' && token !== undefined) headers.set('X-CSRF-Token', token);
    if (route.idempotency === 'required' && call.options?.idempotencyKey !== undefined) {
      headers.set('Idempotency-Key', call.options.idempotencyKey);
    }
    if (route.ifMatch !== 'none' && call.options?.ifMatch !== undefined) headers.set('If-Match', call.options.ifMatch);

    let body: Blob | string | undefined;
    if (route.body === 'json') {
      headers.set('Content-Type', 'application/json; charset=utf-8');
      body = JSON.stringify(call.json);
    } else if (route.body === 'bytes' && call.upload) {
      headers.set('Content-Type', call.upload.type || 'application/octet-stream');
      body = call.upload.bytes;
    }

    // Under the page's no-referrer policy, Firefox and Safari send `Origin: null` with these requests and the API refuses it.
    const init: RequestInit & { credentials: 'same-origin'; mode: 'same-origin'; referrerPolicy: 'same-origin' } = {
      method: route.method, headers, body,
      ...(call.signal && { signal: call.signal }),
      credentials: 'same-origin', mode: 'same-origin', referrerPolicy: 'same-origin', redirect: 'manual', cache: 'no-store',
    };
    call.options?.onDispatch?.();
    const response = await fetcher(`${base}${path}${search}`, init);
    if (response.status === 204 && route.success === 204) return undefined as Awaited<ReturnType<MailService[K]>>;
    // The API never redirects. Cloudflare Access does, to its sign-in page, once the sign-in in front of Mail has ended.
    // The Workers types leave this response type out, and the backend compiles this file too.
    const signedOut = (response.type as string) === 'opaqueredirect';
    const status = signedOut ? ERROR_STATUS.unauthenticated : response.status;
    const value: unknown = signedOut ? problem('unauthenticated', { title: 'Your sign-in has ended' }) : await response.json().catch(() => undefined);
    // Discard a late answer before it can clear a token or trigger recovery.
    call.signal?.throwIfAborted();
    const current = version === generation;
    if (current && status === 401 && csrfToken === token) csrfToken = undefined;
    const { onAnswer, idempotencyKey } = call.options ?? {};
    if (onAnswer && idempotencyKey !== undefined) {
      onAnswer({ replayed: response.headers.get('Idempotency-Replayed') === 'true', idempotencyKey: response.headers.get('Idempotency-Key') ?? idempotencyKey });
    }
    if (status !== route.success) {
      const error = isProblem(value, status) ? new MailApiError(value) : unexpected(response);
      if (current && isMailApiError(error, 'csrf_failed') && csrfToken === token) csrfToken = undefined;
      // The response has won the race. onProblem can synchronously cancel the session signal.
      call.onHttpFailure?.();
      if (current || (!context && operation !== 'getSession')) onProblem?.(error, operation, false);
      else if (context && context === contextOf(binding?.())) onProblem?.(error, operation, true);
      throw error;
    }
    if (!isObject(value)) throw unexpected(response);
    return value as Awaited<ReturnType<MailService[K]>>;
  }

  return {
    getSession,
    listViews: () => request('listViews'),
    listThreads: (query) => request('listThreads', { query }),
    getThread: (threadId) => request('getThread', { params: { threadId } }),
    updateThreads: (json) => request('updateThreads', { json }),
    getBodyUrl: (messageId, json) => request('getBodyUrl', { params: { messageId }, json }),
    getAttachmentUrl: (messageId, part) => request('getAttachmentUrl', { params: { messageId, part } }),
    saveAttachmentToDrive: (messageId, part, options) => request('saveAttachmentToDrive', { params: { messageId, part }, options }),
    listLabels: () => request('listLabels'),
    createLabel: (json, options) => request('createLabel', { json, options }),
    renameLabel: (labelId, json) => request('renameLabel', { params: { labelId }, json }),
    deleteLabel: (labelId) => request('deleteLabel', { params: { labelId } }),
    listIdentities: (signal) => request('listIdentities', { signal }),
    getSettings: (signal) => request('getSettings', { signal }),
    updateSettings: (json) => request('updateSettings', { json }),
    listDrafts: (query) => request('listDrafts', { query }),
    getDraft: (draftId) => request('getDraft', { params: { draftId } }),
    createDraft: (json, options) => request('createDraft', { json, options }),
    replaceDraft: (draftId, json, options) => request('replaceDraft', { params: { draftId }, json, options }),
    deleteDraft: (draftId, options) => request('deleteDraft', { params: { draftId }, options }),
    sendDraft: (draftId, options) => request('sendDraft', { params: { draftId }, options }),
    listSends: (query) => request('listSends', { query }),
    getSend: (sendId) => request('getSend', { params: { sendId } }),
    undoSend: (sendId, options) => request('undoSend', { params: { sendId }, options }),
    createUpload: (upload, options) => request('createUpload', { upload, query: { name: upload.name }, options }),
    deleteUpload: (uploadId) => request('deleteUpload', { params: { uploadId } }),
    importFromDrive: (json, options) => request('importFromDrive', { json, options }),
    createLinkUpload: (json, options) => request('createLinkUpload', { json, options }),
    getLinkUpload: (uploadId) => request('getLinkUpload', { params: { uploadId } }),
    putLinkPart: (uploadId, partNumber, input) => request('putLinkPart', {
      params: { uploadId, partNumber }, upload: { name: '', type: 'application/octet-stream', bytes: input.bytes },
    }),
    completeLinkUpload: (uploadId) => request('completeLinkUpload', { params: { uploadId } }),
    deleteLinkUpload: (uploadId) => request('deleteLinkUpload', { params: { uploadId } }),
    listLinks: (query) => request('listLinks', { query }),
    revokeLink: (linkId) => request('revokeLink', { params: { linkId } }),
    deleteLink: (linkId) => request('deleteLink', { params: { linkId } }),
    listDomains: () => request('listDomains'),
    addDomain: (json, options) => request('addDomain', { json, options }),
    listMailboxes: (query) => request('listMailboxes', { query }),
    createMailbox: (json, options) => request('createMailbox', { json, options }),
    updateMailbox: (mailboxId, json) => request('updateMailbox', { params: { mailboxId }, json }),
    createAlias: (json, options) => request('createAlias', { json, options }),
    deleteAlias: (address) => request('deleteAlias', { params: { address } }),
    listMembers: (query) => request('listMembers', { query }),
    listLinkLocations: () => request('listLinkLocations'),
    createLinkLocation: (json, options) => request('createLinkLocation', { json, options }),
    rotateLinkLocationCredentials: (locationId, json) => request('rotateLinkLocationCredentials', { params: { locationId }, json }),
    deleteLinkLocation: (locationId) => request('deleteLinkLocation', { params: { locationId } }),
  };
}
