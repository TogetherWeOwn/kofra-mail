import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createHttpMailService, ERROR_STATUS, isMailApiError, LIMITS, problem } from './index.ts';
import type { DraftInput, Idempotent, MailApiError, Operation, Problem, Session } from './index.ts';

const session: Session = {
  user: { id: 'user-1', name: 'Mailbox owner' },
  mailbox: { id: 'mailbox-1', primaryAddress: 'mailbox@example.com' },
  workspace: { id: 'workspace-1', role: 'member' },
  csrfToken: 'test-csrf-token', authTime: '2026-11-24T00:00:00Z', limits: LIMITS,
  features: { drive: false, htmlContent: true, m3: false }, state: 'initial',
};
const draftInput: DraftInput = {
  from: 'mailbox@example.com', to: [], cc: [], bcc: [], subject: 'A draft', body: 'Hello', attachments: [],
};
const draft = { ...draftInput, id: 'draft-1', revision: 'r-2', updatedAt: '2026-11-24T00:00:00Z' };
const page = { items: [], nextCursor: null, state: 'state-2' };
const json = (content: unknown, status = 200) => Response.json(content, { status });

function recording(...replies: ((request: Request) => Response | Promise<Response>)[]) {
  const requests: Request[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(typeof input === 'string' ? new URL(input, 'https://mail.example.com') : input, init);
    requests.push(request);
    const reply = replies.shift();
    assert.ok(reply, 'unexpected request');
    return reply(request);
  };
  return { requests, fetch };
}

for (const behavior of ['returns', 'cancels synchronously', 'queues cancellation', 'throws', 'cancels and throws'] as const) {
  test(`session failure reaches the read and waiting mutation when onProblem ${behavior}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController();
    const reason = { message: 'inbox closed' };
    const callbackError = new Error('problem handler failed');
    const throws = behavior === 'throws' || behavior === 'cancels and throws';
    const refusal = problem('unauthenticated');
    const onProblem = t.mock.fn((_error: MailApiError, _operation: Operation, _late: boolean) => {
      if (behavior === 'cancels synchronously' || behavior === 'cancels and throws') controller.abort(reason);
      if (behavior === 'queues cancellation') queueMicrotask(() => controller.abort(reason));
      if (throws) throw callbackError;
    });
    const { fetch, requests } = recording(
      () => json(refusal, refusal.status),
      () => json(session),
      () => new Response(null, { status: 204 }),
    );
    const mail = createHttpMailService({ fetch, onProblem, sessionSignal: controller.signal, sessionTimeoutMs: 100 });
    const read = mail.getSession();
    const waiting = mail.deleteDraft(draft.id);
    const [readResult, waitingResult] = await Promise.allSettled([read, waiting]);

    assert.equal(onProblem.mock.callCount(), 1);
    const [reported, operation, late] = onProblem.mock.calls[0].arguments;
    assert.ok(isMailApiError(reported, 'unauthenticated'));
    assert.deepEqual(reported.problem, refusal);
    assert.equal(operation, 'getSession');
    assert.equal(late, false);
    assert.equal(readResult.status, 'rejected');
    assert.equal(waitingResult.status, 'rejected');
    assert.equal(waitingResult.reason, readResult.reason);
    assert.equal(readResult.reason, throws ? callbackError : reported);
    assert.deepEqual(requests.map(request => request.method), ['GET']);

    t.mock.timers.runAll();
    assert.equal(requests[0].signal.aborted, controller.signal.aborted);
    if (controller.signal.aborted) {
      await assert.rejects(mail.deleteDraft(draft.id), error => error === reason);
      assert.equal(requests.length, 1);
    } else {
      await mail.deleteDraft(draft.id);
      assert.deepEqual(requests.map(request => request.method), ['GET', 'GET', 'DELETE']);
      assert.equal(requests[2].headers.get('X-CSRF-Token'), session.csrfToken);
    }
  });
}

test('session cancellation before the problem body arrives bypasses onProblem', async t => {
  const controller = new AbortController();
  const reason = { message: 'inbox closed' };
  const refusal = problem('unauthenticated');
  let release!: (value: Problem) => void;
  const body = new Promise<Problem>(resolve => { release = resolve; });
  const onProblem = t.mock.fn();
  const { fetch, requests } = recording(() => {
    const response = json(refusal, refusal.status);
    response.json = () => body;
    return response;
  });
  const mail = createHttpMailService({ fetch, onProblem, sessionSignal: controller.signal });
  const read = mail.getSession();
  const waiting = mail.deleteDraft(draft.id);
  await nextTurn();
  controller.abort(reason);
  await Promise.all([assert.rejects(read, error => error === reason), assert.rejects(waiting, error => error === reason)]);
  release(refusal);
  await nextTurn();
  assert.equal(onProblem.mock.callCount(), 0);
  assert.deepEqual(requests.map(request => request.method), ['GET']);
});

for (const failure of ['throw', 'reject'] as const) {
  test(`cancellation takes precedence when the transport fails immediately (${failure})`, async t => {
    const controller = new AbortController();
    const reason = new Error('inbox closed');
    const transport = new TypeError('transport stopped');
    const onProblem = t.mock.fn();
    let requests = 0;
    const mail = createHttpMailService({
      sessionSignal: controller.signal,
      onProblem,
      fetch() {
        requests++;
        controller.abort(reason);
        if (failure === 'throw') throw transport;
        return Promise.reject(transport);
      },
    });
    const read = mail.getSession();
    const waiting = mail.deleteDraft(draft.id, { ifMatch: draft.revision });
    const results = await Promise.allSettled([read, waiting]);
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason, reason);
    }
    assert.equal(requests, 1);
    assert.equal(onProblem.mock.callCount(), 0);
  });
}

test('a session timeout permits retry without changing mutation deadlines', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let replyLate: (response: Response) => void = () => {};
  const late = new Promise<Response>(resolve => { replyLate = resolve; });
  const fresh = { ...session, csrfToken: 'fresh-token' };
  let attempts = 0;
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const attempt = ++attempts;
    if (attempt === 1) {
      const signal = init?.signal;
      assert.ok(signal, 'the session read has a deadline');
      return new Promise<Response>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        void late.then(resolve, reject);
      });
    }
    if (attempt === 2) return json(fresh);
    assert.equal(init?.signal, undefined);
    assert.equal(new Headers(init?.headers).get('X-CSRF-Token'), fresh.csrfToken);
    return new Response(null, { status: 204 });
  };
  const mail = createHttpMailService({ fetch, sessionTimeoutMs: 100 });
  const expired = assert.rejects(mail.getSession(), /Mail session check timed out/);
  t.mock.timers.tick(100);
  await expired;
  assert.deepEqual(await mail.getSession(), fresh);
  replyLate(json(session));
  await mail.deleteDraft(draft.id, { ifMatch: draft.revision });
});

for (const [operation, current] of [
  ['getSettings', { displayName: 'Current settings' }],
  ['listIdentities', { items: [] }],
] as const) {
  test(`HTTP skips a pre-cancelled ${operation} and allows a retry`, async t => {
    const reason = { message: 'left Settings' };
    const onProblem = t.mock.fn();
    const { fetch, requests } = recording(() => json(current));
    const mail = createHttpMailService({ fetch, onProblem });

    await assert.rejects(mail[operation](AbortSignal.abort(reason)), error => error === reason);
    assert.equal(requests.length, 0);
    assert.deepEqual(await mail[operation](new AbortController().signal), current);
    assert.equal(requests.length, 1);
    assert.equal(onProblem.mock.callCount(), 0);
  });

  test(`a late ${operation} failure after abort cannot trigger onProblem`, async t => {
    const controller = new AbortController();
    const reason = { message: 'left Settings' };
    let replyLate!: (response: Response) => void;
    const held = new Promise<Response>(resolve => { replyLate = resolve; });
    const refused = problem('forbidden');
    const onProblem = t.mock.fn();
    const { fetch, requests } = recording(() => held, () => json(current));
    const mail = createHttpMailService({ fetch, onProblem });
    const stale = assert.rejects(mail[operation](controller.signal), error => error === reason);

    controller.abort(reason);
    assert.equal(requests[0].signal.aborted, true);
    assert.deepEqual(await mail[operation](new AbortController().signal), current);
    replyLate(json(refused, refused.status));
    await stale;
    assert.equal(onProblem.mock.callCount(), 0);
  });
}

for (const outcome of ['success', 'failure', 'refusal', 'body']) test(`session deadline wins when fetch ignores abort (late ${outcome})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  const late = new Promise<void>(resolve => { release = resolve; });
  const fresh = { ...session, csrfToken: 'fresh-token' };
  const { fetch, requests } = recording(async () => {
    if (outcome === 'body') {
      const response = json({}, 401);
      response.json = async () => { await late; return {}; };
      return response;
    }
    await late;
    if (outcome === 'failure') throw new Error('late failure');
    return outcome === 'success' ? json(session) : json({}, 401);
  }, () => json(fresh), () => new Response(null, { status: 204 }));
  const onProblem = t.mock.fn();
  const mail = createHttpMailService({ fetch, sessionTimeoutMs: 100, onProblem });
  const result = mail.getSession().catch((error: unknown) => error);
  await nextTurn();
  t.mock.timers.tick(100);
  assert.ok(requests[0].signal.aborted);
  const atDeadline = await Promise.race([result, nextTurn('pending')]);
  release();
  await nextTurn();
  assert.equal(atDeadline, requests[0].signal.reason);
  assert.ok(atDeadline instanceof Error);
  assert.match(atDeadline.message, /Mail session check timed out/);
  assert.equal(onProblem.mock.callCount(), 0);
  assert.deepEqual(await mail.getSession(), fresh);
  t.mock.timers.runAll();
  assert.equal(requests[1].signal.aborted, false);
  await mail.deleteDraft(draft.id, { ifMatch: draft.revision });
  assert.equal(requests[2].headers.get('X-CSRF-Token'), fresh.csrfToken);
  assert.equal(requests.length, 3);
});

test('defaults to a same-origin session request that follows no redirect and uses no cache', async () => {
  const { fetch } = recording((request) => {
    assert.equal(request.url, 'https://mail.example.com/api/v1/session');
    assert.equal(request.method, 'GET');
    assert.equal(request.credentials, 'same-origin');
    assert.equal(request.mode, 'same-origin');
    assert.equal(request.redirect, 'manual');
    assert.equal(request.cache, 'no-store');
    assert.equal(request.headers.get('X-CSRF-Token'), null);
    return json(session);
  });
  assert.deepEqual(await createHttpMailService({ fetch }).getSession(), session);
});

test('a change carries the app origin although the page sends no referrer', async () => {
  // Firefox and Safari take `Origin` from the referrer policy here. Chromium does not, so the browser tests cannot see it.
  const { requests, fetch } = recording(() => json(session), () => json({ url: 'https://content.example.net/v1/body/x' }));
  await createHttpMailService({ fetch }).getBodyUrl('message-1', { remoteImages: false });
  assert.deepEqual(requests.map(({ method, referrerPolicy }) => [method, referrerPolicy]), [['GET', 'same-origin'], ['POST', 'same-origin']]);
});

test('uses an explicit base and preserves query values without adding absent fields', async () => {
  const { fetch } = recording(
    (request) => {
      const url = new URL(request.url);
      assert.equal(url.origin + url.pathname, 'https://mail.example.com/local/v1/threads');
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        view: 'all', q: 'subject:"A + B & é"', tz: 'Asia/Tokyo', cursor: 'a+/= test', limit: '0',
      });
      return json(page);
    },
    (request) => {
      assert.equal(new URL(request.url).search, '?active=false');
      return json(page);
    },
  );
  const mail = createHttpMailService({ baseUrl: 'https://mail.example.com/local/v1/', fetch });
  assert.deepEqual(await mail.listThreads({ view: 'all', q: 'subject:"A + B & é"', tz: 'Asia/Tokyo', cursor: 'a+/= test', limit: 0, labelId: undefined }), page);
  assert.deepEqual(await mail.listSends({ active: false }), page);
});

test('lazily obtains CSRF for mutations and sends the JSON, path and conditional headers unchanged', async () => {
  const { fetch } = recording(
    () => json(session),
    async (request) => {
      assert.equal(request.method, 'POST');
      assert.equal(new URL(request.url).pathname, '/api/v1/drafts');
      assert.equal(request.headers.get('X-CSRF-Token'), session.csrfToken);
      assert.equal(request.headers.get('Idempotency-Key'), 'create-action');
      assert.equal(request.headers.get('If-Match'), null);
      assert.equal(request.headers.get('Content-Type'), 'application/json; charset=utf-8');
      assert.deepEqual(await request.json(), draftInput);
      return json(draft, 201);
    },
    async (request) => {
      assert.equal(request.method, 'PUT');
      assert.equal(new URL(request.url).pathname, '/api/v1/drafts/draft%2F%23%3F%20%C3%A9');
      assert.equal(request.headers.get('X-CSRF-Token'), session.csrfToken);
      assert.equal(request.headers.get('Idempotency-Key'), null);
      assert.equal(request.headers.get('If-Match'), 'r-2');
      assert.deepEqual(await request.json(), draftInput);
      return json(draft);
    },
    (request) => {
      assert.equal(request.method, 'DELETE');
      assert.equal(request.headers.get('X-CSRF-Token'), session.csrfToken);
      assert.equal(request.headers.get('If-Match'), 'r-2');
      assert.equal(request.headers.get('Content-Type'), null);
      assert.equal(request.body, null);
      return new Response(null, { status: 204 });
    },
  );
  const mail = createHttpMailService({ fetch });
  assert.deepEqual(await mail.createDraft(draftInput, { idempotencyKey: 'create-action' }), draft);
  const id = 'draft/#? é';
  assert.deepEqual(await mail.replaceDraft(id, draftInput, { ifMatch: draft.revision }), draft);
  assert.equal(await mail.deleteDraft(id, { ifMatch: draft.revision }), undefined);
});

test('sendDraft calls onDispatch immediately before fetch once its session check succeeds', async () => {
  const events: string[] = [];
  const sessionRefusal = problem('unauthenticated');
  const sendRefusal = problem('invalid_recipients');
  const { fetch } = recording(
    () => {
      events.push('session refused');
      return json(sessionRefusal, sessionRefusal.status);
    },
    () => {
      events.push('session accepted');
      return json(session);
    },
    request => {
      assert.equal(new URL(request.url).pathname, '/api/v1/drafts/draft-1/send');
      events.push('send fetched');
      return json(sendRefusal, sendRefusal.status);
    },
  );
  const mail = createHttpMailService({ fetch });
  const options = {
    idempotencyKey: 'send', ifMatch: draft.revision,
    onDispatch: () => { events.push('dispatched'); },
  };
  await assert.rejects(mail.sendDraft(draft.id, options), { code: 'unauthenticated' });
  assert.deepEqual(events, ['session refused']);
  await assert.rejects(mail.sendDraft(draft.id, options), { code: 'invalid_recipients' });
  assert.deepEqual(events, ['session refused', 'session accepted', 'dispatched', 'send fetched']);
});

test('uses fresh CSRF after an explicit session read and never replays a rejected write', async () => {
  const denied = {
    type: 'urn:kofra-mail:problem:csrf_failed', title: 'CSRF failed', status: 403, code: 'csrf_failed',
  } satisfies Problem;
  const { fetch, requests } = recording(
    () => json(session),
    () => json({ ...session, csrfToken: 'rotated-csrf-token' }),
    (request) => {
      assert.equal(request.headers.get('X-CSRF-Token'), 'rotated-csrf-token');
      assert.equal(request.headers.get('Idempotency-Key'), null);
      assert.equal(request.headers.get('If-Match'), null);
      assert.equal(request.body, null);
      return Response.json(denied, { status: 403, headers: { 'Content-Type': 'application/problem+json' } });
    },
    () => json({ ...session, csrfToken: 'renewed-csrf-token' }),
    (request) => {
      assert.equal(request.headers.get('X-CSRF-Token'), 'renewed-csrf-token');
      return new Response(null, { status: 204 });
    },
  );
  const mail = createHttpMailService({ fetch });
  await mail.getSession();
  await mail.getSession();
  await assert.rejects(mail.sendDraft('draft-1', {} as Idempotent & { ifMatch: string }), (err) => isMailApiError(err, 'csrf_failed'));
  assert.equal(requests.length, 3);
  await mail.deleteDraft('draft-1');
});

test('uploads put names in the query and send the raw bytes with their media type', async () => {
  const bytes = Uint8Array.of(0, 255, 13, 10);
  const name = 'A + B & é.txt';
  const mediaType = 'text/plain';
  const upload = { id: 'u1', name, type: mediaType, size: 4, sha256: 'sha', expiresAt: '2026-11-25T00:00:00Z' };
  const { fetch } = recording(
    () => json(session),
    async (request) => {
      const url = new URL(request.url);
      assert.equal(url.pathname, '/api/v1/uploads');
      assert.deepEqual(Object.fromEntries(url.searchParams), { name });
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.get('Idempotency-Key'), 'upload-action');
      assert.equal(request.headers.get('X-CSRF-Token'), session.csrfToken);
      assert.equal(request.headers.get('Content-Type'), mediaType);
      assert.deepEqual(new Uint8Array(await request.arrayBuffer()), bytes);
      return json(upload, 201);
    },
  );
  assert.deepEqual(await createHttpMailService({ fetch }).createUpload({ name, type: mediaType, bytes: new Blob([bytes]) }, { idempotencyKey: 'upload-action' }), upload);
});

test('preserves typed problems, status, request id and extension fields from the wire', async () => {
  assert.equal(ERROR_STATUS.not_implemented, 501);
  const problems: Problem[] = [
    { type: 'https://mail.example.com/problems/not_implemented', title: 'Unavailable in M2', status: 501, code: 'not_implemented', requestId: 'r-1' },
    { type: 'urn:kofra-mail:problem:invalid_request', title: 'Invalid request', status: 400, code: 'invalid_request', errors: [{ field: '/limit', code: 'invalid' }] },
    { type: 'urn:kofra-mail:problem:mailbox_restoring', title: 'Restoring', status: 503, code: 'mailbox_restoring', detail: 'Please try later', retryAfterSeconds: 15 },
  ];
  const { fetch } = recording(...problems.map((problem) => () => Response.json(problem, {
    status: problem.status,
    headers: { 'Content-Type': 'application/problem+json', ...(problem.retryAfterSeconds && { 'Retry-After': String(problem.retryAfterSeconds) }) },
  })));
  const mail = createHttpMailService({ fetch });
  for (const expected of problems) {
    await assert.rejects(mail.listSends({}), (err) => {
      assert.ok(isMailApiError(err, expected.code));
      assert.equal(err.status, expected.status);
      assert.deepEqual(err.problem, expected);
      return true;
    });
  }
});

test('rejects invalid HTTP replies without exposing their body as an error message', async () => {
  const { fetch } = recording(
    () => new Response('<html>unexpected response body</html>', { status: 502, headers: { 'X-Request-Id': 'edge-1' } }),
    () => json(page, 202),
    () => new Response('invalid JSON', { status: 200 }),
  );
  const mail = createHttpMailService({ fetch });
  for (const [status, requestId] of [[502, 'edge-1'], [202, undefined], [200, undefined]] as const) {
    await assert.rejects(mail.listSends({}), (err) => {
      assert.ok(isMailApiError(err, 'internal'));
      assert.equal(err.status, status);
      assert.equal(err.problem.requestId, requestId);
      assert.ok(!err.message.includes('response body') && !err.message.includes('invalid JSON'));
      return true;
    });
  }
});

test('refuses dot segments rather than allowing URL normalization to route the request elsewhere', async () => {
  const { fetch, requests } = recording();
  const mail = createHttpMailService({ fetch });
  await assert.rejects(mail.getThread('..'), (err) => isMailApiError(err, 'invalid_request'));
  assert.equal(requests.length, 0);
});

test('a later session check is independent and a late answer cannot replace its write token', async () => {
  for (const expired of [false, true]) {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const current = { ...session, csrfToken: 'next-token', user: { ...session.user, id: 'next' } };
    const problems: string[] = [];
    const { fetch, requests } = recording(
      async () => {
        await pending;
        return expired ? Response.json({ code: 'unauthenticated', title: 'Expired', status: 401, type: 'expired' }, { status: 401 }) : json(session);
      },
      () => json(current),
      request => {
        assert.equal(request.headers.get('X-CSRF-Token'), current.csrfToken);
        return json({ state: 'updated' });
      },
    );
    const mail = createHttpMailService({ fetch, onProblem: error => problems.push(error.code) });
    const focus = mail.getSession();
    const action = mail.getSession();
    assert.equal(requests.length, 2);
    assert.deepEqual(await action, current);
    release();
    assert.deepEqual(await focus, current);
    await mail.updateThreads({ ids: ['one'], set: { unread: false } });
    assert.equal(requests.length, 3);
    assert.deepEqual(problems, []);
  }
});

test('a missing session cannot downgrade a bound operation to an unbound request', async () => {
  const { requests, fetch } = recording();
  const mail = createHttpMailService({ fetch, expectedMailbox: () => undefined });
  await assert.rejects(mail.listThreads({ view: 'inbox' }), error => isMailApiError(error, 'forbidden'));
  await assert.rejects(mail.saveAttachmentToDrive('message', 1, { idempotencyKey: 'save' }), error => isMailApiError(error, 'forbidden'));
  assert.equal(requests.length, 0);
});

test('a bound write cannot use a different mailbox discovered while obtaining CSRF', async () => {
  const { requests, fetch } = recording(() => json({ ...session, mailbox: { ...session.mailbox, id: 'other' } }));
  const mail = createHttpMailService({ fetch, expectedMailbox: () => session });
  await assert.rejects(mail.updateThreads({ ids: ['one'], set: { unread: false } }), error => isMailApiError(error, 'forbidden'));
  assert.equal(requests.length, 1);
});

test('a bound refusal that follows a newer session check is reported as late only for the mailbox it was sent to', async () => {
  const refusals = [
    { type: 'about:blank', title: 'Forbidden', status: 403, code: 'forbidden' },
    { type: 'about:blank', title: 'Expired', status: 401, code: 'unauthenticated' },
  ];
  for (const refusal of refusals) for (const later of ['no check', 'the same mailbox', 'another mailbox', 'no mailbox'] as const) {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let current: Session = session;
    const reports: unknown[] = [];
    const { requests, fetch } = recording(
      () => json(session),
      async () => { await held; return json(refusal, refusal.status); },
      () => json(session),
    );
    const mail = createHttpMailService({ fetch, expectedMailbox: () => current, onProblem: (error, operation, late) => reports.push([error.code, operation, late]) });
    await mail.getSession();
    const update = mail.updateThreads({ ids: ['one'], set: { folder: 'archive' } });
    if (later !== 'no check') await mail.getSession();
    if (later === 'another mailbox') current = { ...session, mailbox: { ...session.mailbox!, id: 'other' } };
    if (later === 'no mailbox') current = { ...session, mailbox: undefined };
    release();
    await assert.rejects(update, error => isMailApiError(error, refusal.code as 'forbidden'));
    assert.deepEqual(reports, later === 'no check' || later === 'the same mailbox' ? [[refusal.code, 'updateThreads', later !== 'no check']] : []);
    assert.equal(requests.length, later === 'no check' ? 2 : 3);
  }
});

test('a member write cannot use a different mailbox discovered while waiting on a session check', async () => {
  for (const outcome of ['another mailbox', 'no mailbox', 'switched locally', 'the same mailbox'] as const) {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let current: Session = session;
    const replies: ((request: Request) => Response | Promise<Response>)[] = [
      () => json(session),
      async () => {
        await held;
        return json({
          ...session,
          csrfToken: 'rotated',
          mailbox: outcome === 'another mailbox' ? { ...session.mailbox!, id: 'other' } : outcome === 'no mailbox' ? undefined : session.mailbox,
        });
      },
    ];
    if (outcome === 'the same mailbox') {
      replies.push(request => {
        assert.equal(request.headers.get('X-CSRF-Token'), 'rotated');
        return json({ id: 'label-1', name: 'Planning' }, 201);
      });
    }
    const { requests, fetch } = recording(...replies);
    const mail = createHttpMailService({ fetch, expectedMailbox: () => current });
    await mail.getSession();
    const checking = mail.getSession();
    const write = mail.createLabel({ name: 'Planning' }, { idempotencyKey: 'label-1' });
    const expectation = outcome === 'the same mailbox'
      ? write.then(label => assert.deepEqual(label, { id: 'label-1', name: 'Planning' }))
      : assert.rejects(write, error => isMailApiError(error, 'forbidden'));
    if (outcome === 'switched locally') current = { ...session, mailbox: { ...session.mailbox!, id: 'other' } };
    release();
    await checking;
    await expectation;
    assert.equal(requests.length, outcome === 'the same mailbox' ? 3 : 2);
  }
});

test('an admin write still runs after a session check when the caller has no mailbox', async () => {
  const adminSession: Session = { ...session, mailbox: undefined, workspace: { ...session.workspace, role: 'admin' } };
  const { requests, fetch } = recording(
    () => json(adminSession),
    () => json({ id: 'mailbox-2', primaryAddress: 'admin@example.com', displayName: 'Admin', ownerUserId: 'user-1', aliases: [] }, 201),
  );
  const mail = createHttpMailService({ fetch, expectedMailbox: () => adminSession });
  const created = await mail.createMailbox({ primaryAddress: 'admin@example.com', displayName: 'Admin', ownerUserId: 'user-1' }, { idempotencyKey: 'mb-1' });
  assert.equal(created.id, 'mailbox-2');
  assert.equal(requests.length, 2);
});
