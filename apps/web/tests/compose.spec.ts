import AxeBuilder from '@axe-core/playwright';
import { LIMITS, type Send } from '@riaklo/mail-contract';
import type { APIResponse, Page, Request } from '@playwright/test';
import { expect, test } from './fixtures/mail';

async function noSeriousIssues(page: Page) {
  expect((await new AxeBuilder({ page }).exclude('iframe').analyze()).violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}
async function folder(page: Page, name: 'Drafts' | 'Sent') {
  const button = page.getByRole('button', { name, exact: true });
  if (!(await button.isVisible())) await page.getByRole('button', { name: 'Navigation menu' }).click();
  await button.click();
}
const drafts = (page: Page) => folder(page, 'Drafts');

async function editor(page: Page) {
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  return page.getByRole('dialog', { name: 'New message' });
}

async function queue(page: Page, subject: string, to = 'friend@example.net') {
  const compose = await editor(page);
  await compose.getByLabel('To', { exact: true }).fill(to);
  await compose.getByLabel('Subject').fill(subject);
  return submit(page);
}

async function submit(page: Page, keyboard = false) {
  const initiated = new Set<import('@playwright/test').Request>();
  const track = (req: import('@playwright/test').Request) => {
    const { pathname } = new URL(req.url());
    const method = req.method();
    if (
      (method === 'POST' && (pathname === '/api/v1/drafts' || /^\/api\/v1\/drafts\/[^/]+\/send$/.test(pathname))) ||
      (method === 'PUT' && /^\/api\/v1\/drafts\/[^/]+$/.test(pathname))
    ) {
      initiated.add(req);
    }
  };
  page.on('request', track);
  try {
    const response = page.waitForResponse(res => {
      if (!initiated.has(res.request())) return false;
      const { pathname } = new URL(res.url());
      const method = res.request().method();
      if (method === 'POST' && /^\/api\/v1\/drafts\/[^/]+\/send$/.test(pathname)) return true;
      // Compose saves before sending. If the save fails there will be no send response.
      return !res.ok() && (
        (method === 'POST' && pathname === '/api/v1/drafts') ||
        (method === 'PUT' && /^\/api\/v1\/drafts\/[^/]+$/.test(pathname))
      );
    });
    const button = page.getByRole('button', { name: 'Send', exact: true });
    const [sent] = await Promise.all([response, keyboard ? button.press('Enter') : button.click()]);
    if (sent.status() !== 202) {
      const { pathname } = new URL(sent.url());
      throw new Error(`${sent.request().method()} ${pathname} returned ${sent.status()}\n${await sent.text()}`);
    }
    await expect(page.getByRole('dialog', { name: 'New message' })).toBeHidden();
    return sent.json();
  } finally {
    page.off('request', track);
  }
}

async function release(page: Page, id: string, outcome: 'sending' | 'sent' | 'delayed' | 'partial' | 'failed') {
  const response = await page.request.post('/__fixture/release-send', { data: { id, outcome } });
  expect(response.ok(), await response.text()).toBe(true);
  const send = await response.json();
  expect(send.state).toBe(outcome);
}

test.describe('real outbound compose', () => {
  test.use({ sending: true });

  test('sends an edited alias draft and undoes with its attachments and new revision', async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByRole('combobox', { name: 'From', exact: true }).selectOption('hello@example.com');
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Alias message');
    await compose.getByLabel('Subject').press('Enter');
    await expect(compose).toBeVisible();
    await compose.getByLabel('Upload attachments').setInputFiles({
      name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('restore this attachment'),
    });
    await expect(compose.getByText('notes.txt')).toBeVisible();
    await noSeriousIssues(page);
    await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(compose).toBeHidden();
    await drafts(page);
    await page.getByRole('button', { name: 'Open draft Alias message' }).click();
    await compose.getByLabel('Message body').fill('An edit before sending.');
    const replacing = page.waitForResponse(res => res.request().method() === 'PUT' && /\/api\/v1\/drafts\//.test(res.url()));
    const sending = page.waitForRequest(req => /\/api\/v1\/drafts\/[^/]+\/send$/.test(new URL(req.url()).pathname));
    const sent = await submit(page, true);
    const saved = await (await replacing).json();
    expect(sent.draftId).toBe(saved.id);
    expect((await sending).headers()['if-match']).toContain(saved.revision);
    expect((await sending).headers()['idempotency-key']).toBeTruthy();
    await expect(page.getByText('No drafts.')).toBeVisible();
    const undoButton = page.getByRole('button', { name: 'Undo send' });
    await expect(undoButton).toBeFocused();
    await noSeriousIssues(page);
    const undoResponse = page.waitForResponse(res => res.url().endsWith(`/sends/${sent.id}/undo`));
    await undoButton.press('Enter');
    const undone = await undoResponse;
    expect(undone.status()).toBe(200);
    expect(undone.request().headers()['idempotency-key']).toBeTruthy();
    const restored = await undone.json();
    expect(restored.id).toBe(saved.id);
    expect(restored.revision).not.toBe(saved.revision);
    await expect(compose.getByRole('combobox', { name: 'From', exact: true })).toHaveValue('hello@example.com');
    await expect(compose.getByLabel('Message body')).toHaveValue('An edit before sending.');
    await expect(compose.getByText('notes.txt')).toBeVisible();
    await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(compose).toBeHidden();
    await expect(page.getByRole('button', { name: 'Open draft Alias message' })).toBeVisible();
  });

  test('undo is available in the next composer and preserves the open draft', async ({ page }) => {
    await page.goto('/');
    await queue(page, 'First draft');
    const compose = await editor(page);
    await compose.getByLabel('Subject').fill('Second draft');
    await compose.getByRole('button', { name: 'Undo send' }).click();
    await expect(compose.getByText('Send undone. Saved to Drafts.')).toBeVisible();
    await expect(compose.getByLabel('Subject')).toHaveValue('Second draft');
    await compose.getByRole('button', { name: 'Discard draft' }).click();
    await drafts(page);
    await page.getByRole('button', { name: 'Open draft First draft' }).click();
    await expect(compose.getByLabel('To', { exact: true })).toHaveValue('friend@example.net');
  });

  for (const action of ['Save draft', 'Send']) test(`${action} keeps edits to a draft that another tab already sent`, async ({ page, context }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Open twice');
    await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(compose).toBeHidden();
    const other = await context.newPage();
    await other.goto('/');
    for (const tab of [page, other]) {
      await drafts(tab);
      await tab.getByRole('button', { name: 'Open draft Open twice' }).click();
    }
    await submit(other);
    await compose.getByLabel('Message body').fill('Edits in the first tab.');
    await compose.getByRole('button', { name: action, exact: true }).click();
    await expect(compose.getByRole('alert')).toHaveText(/This draft was already sent or discarded/);
    await expect(compose.getByLabel('Message body')).toHaveValue('Edits in the first tab.');
    await compose.getByRole('button', { name: 'Close and save draft' }).click();
    await expect(compose).toBeHidden();
    await page.getByRole('button', { name: 'Open draft Open twice' }).click();
    await expect(compose.getByLabel('Message body')).toHaveValue('Edits in the first tab.');
    const sends = await (await page.request.get('/api/v1/sends')).json();
    expect(sends.items).toHaveLength(1);
  });

  for (const action of ['Send', 'Discard draft', 'Save draft']) test(`Discard handles a draft after ${action} in another tab`, async ({ page, context }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Discard from a second tab');
    await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(compose).toBeHidden();

    const other = await context.newPage();
    await other.goto('/');
    for (const tab of [page, other]) {
      await drafts(tab);
      await tab.getByRole('button', { name: 'Open draft Discard from a second tab' }).click();
    }
    const second = other.getByRole('dialog', { name: 'New message' });
    if (action === 'Save draft') await second.getByLabel('Message body').fill('Newer draft');
    await second.getByRole('button', { name: action, exact: true }).click();
    await expect(second).toBeHidden();

    if (action === 'Send') {
      // The current server returns 204 when the draft is gone. Also cover a
      // confirmed not_found response without relying on that server behavior.
      await page.route(/\/api\/v1\/drafts\/[^/?]+(?:\?[^#]*)?$/, route => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        return route.fulfill({ status: 404, json: { type: 'about:blank', title: 'Not found', status: 404, code: 'not_found' } });
      });
    }
    await compose.getByRole('button', { name: 'Discard draft', exact: true }).click();
    if (action === 'Save draft') {
      await expect(compose.getByRole('alert')).toHaveText(/This draft changed elsewhere/);
      expect(await items(page, 'drafts')).toMatchObject([{ body: 'Newer draft' }]);
    } else {
      await expect(compose).toBeHidden();
      const message = action === 'Send' ? 'This draft was already sent or discarded.' : 'Draft closed.';
      await expect(page.getByText(message, { exact: true })).toBeVisible();
      expect(await items(page, 'drafts')).toEqual([]);
      expect(await items(page, 'sends')).toHaveLength(action === 'Send' ? 1 : 0);
    }
  });

  test('shows transient undo feedback alongside the retry action', async ({ page }) => {
    await page.goto('/');
    const send = await queue(page, 'Try undo again');
    const path = `/api/v1/sends/${send.id}/undo`;
    await page.route(`**${path}`, route => route.fulfill({ status: 503 }), { times: 1 });
    const notifications = page.getByRole('region', { name: 'Send notifications' });
    const undo = notifications.getByRole('button', { name: 'Undo send' });
    await undo.click();
    await expect(notifications.getByText(/Undo could not be confirmed/)).toBeVisible();
    await expect(undo).toBeEnabled();
    await undo.click();
    await expect(page.getByRole('dialog', { name: 'New message' }).getByLabel('Subject')).toHaveValue('Try undo again');
  });

  test('uses remaining time on a skewed clock and replies from the sent copy’s sender', async ({ page }) => {
    await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByRole('button', { name: 'Cc and Bcc' }).click();
    await compose.getByLabel('Cc', { exact: true }).fill('copied@example.net');
    await compose.getByLabel('Subject').fill('Follow up');
    const sent = await submit(page);
    const undoButton = page.getByRole('button', { name: 'Undo send' });
    await expect(undoButton).toBeVisible();
    await page.clock.fastForward(sent.undoRemainingMs + 100);
    await expect(undoButton).toBeHidden();
    await release(page, sent.id, 'sent');
    await folder(page, 'Sent');
    await page.getByRole('button', { name: /^Alex Morgan.*Follow up/ }).click();
    await expect(page.getByText('Cc copied@example.net')).toBeVisible();
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(compose.getByRole('combobox', { name: 'From', exact: true })).toHaveValue('alex@example.com');
    await expect(compose.getByLabel('To', { exact: true })).toHaveValue('friend@example.net');
  });

  test('reports sending, delayed, partly sent and failed with suppressed recipient details', async ({ page }) => {
    await page.goto('/');
    const partial = await queue(page, 'Some recipients', 'friend@example.net, blocked@example.net');
    await release(page, partial.id, 'sending');
    await folder(page, 'Sent');
    const activity = page.getByRole('region', { name: 'Recent send activity' });
    await expect(activity.getByText('Sending', { exact: true })).toBeVisible();
    await release(page, partial.id, 'partial');
    await expect(activity.getByText('Partly sent', { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(activity.getByText(/Delivery was blocked for blocked@example.net/)).toBeVisible();
    const delayed = await queue(page, 'Waiting for quota', 'later@example.net');
    await release(page, delayed.id, 'delayed');
    const failed = await queue(page, 'Provider rejected', 'rejected@example.net');
    await release(page, failed.id, 'failed');
    await page.getByRole('button', { name: 'Refresh mail' }).click();
    await expect(activity.getByText('Delayed', { exact: true })).toBeVisible();
    await expect(activity.getByText(/Next attempt/)).toBeVisible();
    await expect(activity.getByText('Failed', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo send' })).toHaveCount(0);
    await noSeriousIssues(page);
    await page.getByRole('button', { name: /^Alex Morgan.*Some recipients/ }).click();
    const conversation = page.getByRole('region', { name: 'Conversation' });
    await expect(conversation.getByText('Partly sent', { exact: true })).toBeVisible();
    await expect(conversation.getByText(/Delivery was blocked for blocked@example.net/)).toBeVisible();
    await noSeriousIssues(page);
  });

  test('reports a draft write failure when sending a second message', async ({ page }) => {
    await page.goto('/');
    const first = await queue(page, 'First message');
    await page.route('**/api/v1/drafts', route => {
      if (route.request().method() !== 'POST') return route.fallback();
      return route.fulfill({ status: 503, json: {
        type: 'urn:kofra-mail:problem:unavailable', title: 'Draft storage unavailable', status: 503, code: 'unavailable',
      } });
    });

    await expect(queue(page, 'Second message')).rejects.toThrow(
      /POST \/api\/v1\/drafts returned 503[\s\S]*Draft storage unavailable/,
    );
    const compose = page.getByRole('dialog', { name: 'New message' });
    await expect(compose.getByRole('alert')).toHaveText('Draft storage unavailable');
    await expect(compose.getByLabel('Subject')).toHaveValue('Second message');
    expect(await items(page, 'sends')).toMatchObject([{ id: first.id }]);
  });

  test('warns about the inline budget and keeps the saved draft when the server refuses it', async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    const picker = compose.getByLabel('Upload attachments');
    await picker.setInputFiles({
      name: 'over-limit.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(LIMITS.outboundMessageBytes + 1),
    });
    await expect(compose.getByRole('alert')).toHaveText('This file is too large to upload as an attachment.');
    await expect(compose.getByText('over-limit.bin')).toBeHidden();
    await picker.setInputFiles({
      name: 'large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(4 * 1024 * 1024, 91),
    });
    const send = compose.getByRole('button', { name: 'Send', exact: true });
    await expect(send).toHaveAccessibleDescription(/may be too large/);
    await send.click();
    await expect(compose.getByRole('alert')).toHaveText(/too large to send/);
    await expect(compose.getByLabel('To', { exact: true })).toHaveValue('friend@example.net');
    await expect(compose.getByText('large.bin')).toBeVisible();
    await noSeriousIssues(page);
    await compose.getByRole('button', { name: 'Remove large.bin' }).click();
    await expect(compose.getByText(/may be too large/)).toBeHidden();
    await submit(page);
  });

  test('retries a lost send response without replacing the consumed draft or queuing again', async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    let id: string;
    let key: string;
    await page.route('**/api/v1/drafts/*/send', async route => {
      const committed = await route.fetch();
      expect(committed.status()).toBe(202);
      id = (await committed.json()).id;
      key = route.request().headers()['idempotency-key'];
      await route.abort();
    }, { times: 1 });
    await compose.getByRole('button', { name: 'Send', exact: true }).click();
    const retry = compose.getByRole('button', { name: 'Retry send' });
    await expect(retry).toBeEnabled();
    await release(page, id!, 'sent');
    const replay = page.waitForResponse(res => res.url().endsWith('/send') && res.status() === 202);
    await retry.click();
    const result = await replay;
    expect(result.headers()['idempotency-replayed']).toBe('true');
    expect(result.request().headers()['idempotency-key']).toBe(key!);
    expect((await result.json()).id).toBe(id!);
    await expect(page.getByText('Message sent.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo send' })).toBeHidden();
  });

  async function expireAfterSend(page: Page) {
    const compose = page.getByRole('dialog', { name: 'New message' });
    await compose.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(compose.getByRole('button', { name: 'Retry send' })).toBeEnabled();
    await page.route('**/api/v1/session', route => route.fulfill({ status: 401, json: {
      type: 'urn:kofra-mail:problem:unauthenticated', title: 'Mail session expired', status: 401, code: 'unauthenticated',
    } }), { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(compose).toHaveCount(0);
  }

  test('a send with a lost reply stays one message after the session expires', async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Only once');
    let id: string;
    let key: string;
    await page.route('**/api/v1/drafts/*/send', async route => {
      const committed = await route.fetch();
      expect(committed.status()).toBe(202);
      id = (await committed.json()).id;
      key = route.request().headers()['idempotency-key'];
      await route.abort();
    }, { times: 1 });
    await expireAfterSend(page);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(compose.getByLabel('Subject')).toHaveValue('Only once');
    await expect(compose.getByRole('alert')).toHaveText('Send could not be confirmed. Retry send to check its status.');
    const replay = page.waitForResponse(res => res.url().endsWith('/send') && res.status() === 202);
    await compose.getByRole('button', { name: 'Retry send' }).click();
    const result = await replay;
    expect(result.request().headers()['idempotency-key']).toBe(key!);
    expect((await result.json()).id).toBe(id!);
    await expect(compose).toBeHidden();
    const sends = await (await page.request.get('/api/v1/sends')).json();
    expect(sends.items).toHaveLength(1);
  });

  const forbidden = { status: 403, json: { type: 'urn:kofra-mail:problem:forbidden', title: 'Forbidden', status: 403, code: 'forbidden' } };
  const items = async (page: Page, name: 'drafts' | 'sends') => (await (await page.request.get(`/api/v1/${name}`)).json()).items;

  function countWrites(page: Page) {
    const writes: string[] = [];
    page.on('request', req => {
      const path = new URL(req.url()).pathname;
      if (req.method() !== 'GET' && path.startsWith('/api/v1/drafts')) writes.push(`${req.method()}${path.endsWith('/send') ? ' send' : ''}`);
    });
    return writes;
  }
  /** Lets the server act on the next matching write and keeps its reply back. */
  async function holdReply(page: Page, url: string, method: 'POST' | 'PUT' = 'POST') {
    let held = false;
    const reached = Promise.withResolvers<{ request: Request; response: APIResponse }>();
    const released = Promise.withResolvers<boolean>();
    const settled = Promise.withResolvers<void>();
    // Keep this route registered until the test ends: expiring a `{ times: 1 }` route
    // lets Playwright disable interception and auto-continue the held request.
    await page.route(url, async route => {
      if (held || route.request().method() !== method) return route.fallback();
      held = true;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      reached.resolve({ request: route.request(), response });
      const lost = await released.promise;
      try { await (lost ? route.abort() : route.fulfill({ response })); }
      finally { settled.resolve(); }
    });
    return {
      reached: reached.promise,
      release: async (lost = false) => {
        released.resolve(lost);
        await settled.promise;
      },
    };
  }
  async function hangFocusCheck(page: Page) {
    const check = page.waitForRequest('**/api/v1/session');
    await page.route('**/api/v1/session', () => {}, { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await check;
  }

  const sessionTimeout = 'Mail session check timed out';
  const pageAlert = (page: Page) => page.locator('#mail-content').getByRole('alert', { includeHidden: true });

  for (const warningView of [undefined, 'inbox', 'search']) test(`acknowledged retry after a session timeout ${warningView ? `keeps a later warning in ${warningView}` : 'clears the timeout'}`, async ({ page }) => {
    await page.clock.install();
    await page.goto('/');
    if (warningView === 'search') {
      const search = page.getByRole('searchbox', { name: 'Search mail' });
      await search.fill('floor');
      await search.press('Enter');
      await expect(page.getByRole('heading', { name: 'Search results' })).toBeFocused();
    }
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    const writes = countWrites(page);
    const reply = await holdReply(page, '**/api/v1/drafts/*/send');
    await compose.getByRole('button', { name: 'Send', exact: true }).click();
    const first = await reply.reached;
    await reply.release(true);
    const pending: Send = await first.response.json();
    const key = first.request.headers()['idempotency-key'];
    expect(key).toBeTruthy();
    expect(pending.state).toBe('pending');
    expect(pending.undoRemainingMs).toBeGreaterThan(0);
    const retry = compose.getByRole('button', { name: 'Retry send' });
    await expect(retry).toBeEnabled();

    await hangFocusCheck(page);
    await retry.click();
    await page.clock.fastForward(10_500);
    await expect(compose.getByRole('alert')).toHaveText('Send could not be confirmed. Retry send to check its status.');
    await expect(pageAlert(page)).toHaveText(sessionTimeout);
    expect(writes).toEqual(['POST', 'POST send']);
    await release(page, pending.id, 'sending');

    const replyToRetry = await holdReply(page, '**/api/v1/drafts/*/send');
    await retry.click();
    const { request, response: replay } = await replyToRetry.reached;
    const warning = 'Could not refresh mailbox counts';
    try {
      expect(replay.status()).toBe(202);
      expect(replay.headers()['idempotency-replayed']).toBe('true');
      expect(request.headers()['idempotency-key']).toBe(key);
      expect(await replay.json()).toMatchObject({ id: pending.id, state: 'sending', undoRemainingMs: 0 });
      await expect(pageAlert(page)).toHaveText(sessionTimeout);
      if (warningView) {
        await page.route('**/api/v1/session', route => route.fulfill({ status: 503, json: {
          type: 'urn:kofra-mail:problem:unavailable', title: warning, status: 503, code: 'unavailable',
        } }), { times: 1 });
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect(pageAlert(page)).toHaveText(warning);
      }
    } finally { await replyToRetry.release(); }
    await expect(compose).toBeHidden();
    await expect(page.getByText('Sending', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo send' })).toHaveCount(0);
    expect(writes).toEqual(['POST', 'POST send', 'POST send']);
    expect(await items(page, 'sends')).toMatchObject([{ id: pending.id, state: 'sending' }]);
    expect(await items(page, 'drafts')).toEqual([]);
    if (warningView) await expect(pageAlert(page)).toHaveText(warning, { timeout: 1_000 });
    else {
      await expect.soft(pageAlert(page)).toHaveCount(0, { timeout: 1_000 });
      await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(pageAlert(page)).toHaveCount(0);
    }
  });

  for (const action of ['Send', 'Save draft']) test(`session timeout before dispatch keeps the saved draft ready for ${action}`, async ({ page }) => {
    await page.clock.install();
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Still here');
    const writes = countWrites(page);
    const save = await holdReply(page, '**/api/v1/drafts');
    await compose.getByRole('button', { name: 'Send', exact: true }).click();
    await save.reached;

    // Start the focus check after the server saves, before Compose gets the revision.
    await hangFocusCheck(page);
    const saved = page.waitForResponse('**/api/v1/drafts');
    await save.release();
    await (await saved).finished();
    await page.clock.fastForward(10_500);

    await expect(compose.getByLabel('Subject')).toBeEnabled();
    expect(writes).toEqual(['POST']);
    expect(await items(page, 'sends')).toEqual([]);
    expect(await items(page, 'drafts')).toMatchObject([{ subject: 'Still here' }]);
    await expect(compose.getByRole('alert')).toHaveText(sessionTimeout);
    await expect(pageAlert(page)).toHaveText(sessionTimeout);
    await expect(compose.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
    if (action === 'Send') {
      await submit(page);
      expect(writes).toEqual(['POST', 'POST send']);
      expect(await items(page, 'sends')).toHaveLength(1);
      expect(await items(page, 'drafts')).toEqual([]);
      await expect(pageAlert(page)).toHaveCount(0, { timeout: 1_000 });
    } else {
      await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
      await expect(page.getByText('Draft saved.', { exact: true })).toBeVisible();
      expect(writes).toEqual(['POST', 'PUT']);
      expect(await items(page, 'drafts')).toMatchObject([{ subject: 'Still here' }]);
    }
  });

  /** The fields stay disabled while the first Compose waits, so an enabled one is the reopened Compose. */
  const reopened = (compose: ReturnType<Page['getByRole']>) => expect(compose.getByLabel('Subject')).toBeEnabled();
  async function interrupt(page: Page, compose: ReturnType<Page['getByRole']>, status: 401 | 403) {
    let blocked = false;
    if (status === 403) {
      await page.route('**/api/v1/views*', route => {
        if (blocked) return route.fallback();
        blocked = true;
        return route.fulfill(forbidden);
      });
    } else {
      await page.route('**/api/v1/session', route => {
        if (blocked) return route.fallback();
        blocked = true;
        return route.fulfill({ status, json: {
          type: 'urn:kofra-mail:problem:unauthenticated', title: 'Mail session expired', status, code: 'unauthenticated',
        } });
      });
    }
    await expect(page.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    if (status === 401) await page.getByRole('button', { name: 'Try again' }).click();
    await reopened(compose);
  }

  for (const scenario of ['same text', 'new edits', 'save before reply', 'other tab edits', 'other tab saves identical text', 'lost reply']) {
    test(`interrupted draft replacement with ${scenario}`, async ({ page, context }) => {
      await page.goto('/');
      const compose = await editor(page);
      const save = compose.getByRole('button', { name: 'Save draft', exact: true });
      const body = compose.getByLabel('Message body');
      await compose.getByLabel('Subject').fill('Reopen');
      await body.fill('Original');
      await save.click();
      await expect(compose).toBeHidden();
      await drafts(page);
      await page.getByRole('button', { name: 'Open draft Reopen' }).click();
      await body.fill('Stored before interruption');
      const reply = await holdReply(page, '**/api/v1/drafts/*', 'PUT');
      await save.click();
      await reply.reached;
      const [saved] = await items(page, 'drafts');
      expect(saved.body).toBe('Stored before interruption');

      const otherTab = scenario.startsWith('other tab');
      const stored = scenario === 'other tab edits' ? 'Other tab' : 'Stored before interruption';
      if (otherTab) {
        const other = await context.newPage();
        await other.goto('/');
        await drafts(other);
        await other.getByRole('button', { name: 'Open draft Reopen' }).click();
        await other.getByLabel('Message body').fill(stored);
        await other.getByRole('button', { name: 'Save draft', exact: true }).click();
        await expect(other.getByRole('dialog')).toBeHidden();
        expect((await items(page, 'drafts'))[0].revision).not.toBe(saved.revision);
      }

      await interrupt(page, compose, scenario === 'same text' ? 401 : 403);
      await expect(body).toHaveValue(saved.body);
      const local = scenario === 'same text' ? 'Stored before interruption' : 'Edited after reopening';
      if (local !== saved.body) await body.fill(local);
      const early = scenario === 'save before reply' || scenario === 'other tab saves identical text';
      if (early) await save.click();
      const lost = scenario === 'lost reply';
      const answered = lost ? page.waitForEvent('requestfailed', req => req.method() === 'PUT')
        : page.waitForResponse(res => res.request().method() === 'PUT').then(res => res.finished());
      await reply.release(lost);
      await answered;
      if (lost) await expect(compose.getByRole('alert')).toBeVisible();
      if (!early) await save.click();
      if (otherTab || lost) {
        await expect(compose.getByRole('alert')).toContainText('This draft changed elsewhere');
        await expect(body).toHaveValue(local);
      } else {
        await expect(compose).toBeHidden();
      }
      expect(await items(page, 'drafts')).toMatchObject([{ id: saved.id, body: otherTab || lost ? stored : local }]);
    });
  }

  for (const status of [401, 403] as const) {
    for (const edited of [false, true]) test(`a save that a ${status} interrupts leaves one draft when ${edited ? 'edited text' : 'the same text'} is saved again`, async ({ page }) => {
      await page.goto('/');
      const compose = await editor(page);
      await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
      await compose.getByLabel('Subject').fill('Saved once');
      const writes = countWrites(page);
      const reply = await holdReply(page, '**/api/v1/drafts');
      await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
      await reply.reached;
      await interrupt(page, compose, status);
      await reply.release();
      await expect(compose.getByLabel('Subject')).toHaveValue('Saved once');
      expect(writes).toEqual(['POST']);
      if (edited) await compose.getByLabel('Message body').fill('Added after Compose reopened.');
      await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
      await expect(compose).toBeHidden();
      expect(writes).toEqual(['POST', 'POST', 'PUT']);
      const saved = await items(page, 'drafts');
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ subject: 'Saved once', ...(edited && { body: 'Added after Compose reopened.' }) });
    });

    test(`a send that a ${status} interrupts goes out once`, async ({ page }) => {
      await page.goto('/');
      const compose = await editor(page);
      await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
      await compose.getByLabel('Subject').fill('Sent once');
      const writes = countWrites(page);
      const reply = await holdReply(page, '**/api/v1/drafts/*/send');
      await compose.getByRole('button', { name: 'Send', exact: true }).click();
      await reply.reached;
      await interrupt(page, compose, status);
      await reply.release();
      await expect(compose.getByRole('alert')).toHaveText('Send could not be confirmed. Retry send to check its status.');
      expect(writes).toEqual(['POST', 'POST send']);
      await compose.getByRole('button', { name: 'Retry send' }).click();
      await expect(compose).toBeHidden();
      expect(await items(page, 'sends')).toHaveLength(1);
      expect(await items(page, 'drafts')).toEqual([]);
    });
  }

  for (const status of [401, 403] as const) test(`a late refusal of a send that a ${status} interrupted does not free the newer send`, async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Sent once');
    await compose.getByLabel('Message body').fill('First text');
    let sends = 0;
    const refuse = Promise.withResolvers<void>();
    await page.route('**/api/v1/drafts/*/send', async route => {
      if (sends++) return route.fallback();
      await refuse.promise;
      await route.fulfill(forbidden);
    });
    const first = page.waitForRequest(request => request.url().endsWith('/send'));
    await compose.getByRole('button', { name: 'Send', exact: true }).click();
    await first;
    await interrupt(page, compose, status);

    await compose.getByLabel('Message body').fill('Newer text');
    const reply = await holdReply(page, '**/api/v1/drafts/*/send');
    await compose.getByRole('button', { name: 'Retry send' }).click();
    await reply.reached;
    const refused = page.waitForResponse(response => response.url().endsWith('/send') && response.status() === 403);
    refuse.resolve();
    await refused;
    await expect(compose.getByRole('alert')).toHaveText('Send could not be confirmed. Retry send to check its status.');
    await expect(compose.getByLabel('Message body')).toHaveValue('Newer text');
    await reply.release();
    await compose.getByRole('button', { name: 'Retry send' }).click();
    await expect(compose).toBeHidden();
    expect(await items(page, 'sends')).toHaveLength(1);
    expect(await items(page, 'drafts')).toEqual([]);
  });

  for (const action of ['Discard draft', 'Save draft', 'Send']) test(`text saved again after ${action} in another tab is not lost`, async ({ page, context }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Two tabs');
    await compose.getByLabel('Message body').fill('First tab.');
    const save = compose.getByRole('button', { name: 'Save draft', exact: true });
    const reply = await holdReply(page, '**/api/v1/drafts');
    await save.click();
    await reply.reached;
    await interrupt(page, compose, 401);
    await reply.release();

    const other = await context.newPage();
    await other.goto('/');
    await expect(other.locator('#mail-content')).toHaveAttribute('aria-busy', 'false');
    await drafts(other);
    await other.getByRole('button', { name: 'Open draft Two tabs' }).click();
    const second = other.getByRole('dialog', { name: 'New message' });
    if (action === 'Save draft') await second.getByLabel('Message body').fill('Second tab.');
    await second.getByRole('button', { name: action, exact: true }).click();
    await expect(second).toBeHidden();

    await save.click();
    const changed = action === 'Save draft';
    await expect(compose.getByRole('alert')).toHaveText(changed ? /This draft changed elsewhere/ : /This draft was already sent or discarded/);
    await expect(compose.getByLabel('Message body')).toHaveValue('First tab.');
    if (!changed) {
      await save.click();
      await expect(compose).toBeHidden();
    }
    expect(await items(page, 'drafts')).toMatchObject([{ body: changed ? 'Second tab.' : 'First tab.' }]);
    expect(await items(page, 'sends')).toHaveLength(action === 'Send' ? 1 : 0);
  });

  test('a Compose that closed while Send was saving does not send by itself', async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    const writes = countWrites(page);
    const reply = await holdReply(page, '**/api/v1/drafts');
    await compose.getByRole('button', { name: 'Send', exact: true }).click();
    await reply.reached;
    await interrupt(page, compose, 403);
    const answered = page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/v1/drafts');
    await reply.release();
    await (await answered).finished();
    await page.waitForTimeout(250);
    expect(writes).toEqual(['POST']);
    expect(await items(page, 'sends')).toEqual([]);
    await submit(page);
    expect(await items(page, 'sends')).toHaveLength(1);
    expect(await items(page, 'drafts')).toEqual([]);
  });

  for (const lost of [false, true]) test(`a ${lost ? 'repeated send refused after a lost reply still asks for a retry' : 'refused send reopens as not sent'}`, async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Refused');
    if (lost) {
      let aborted = false;
      await page.route('**/api/v1/drafts/*/send', async route => {
        if (aborted) return route.fallback();
        aborted = true;
        expect((await route.fetch()).status()).toBe(202);
        await route.abort();
      });
      await compose.getByRole('button', { name: 'Send', exact: true }).click();
      await expect(compose.getByRole('button', { name: 'Retry send' })).toBeEnabled();
    }
    let refused = false;
    await page.route('**/api/v1/drafts/*/send', route => {
      if (refused) return route.fallback();
      refused = true;
      return route.fulfill(forbidden);
    });
    const rechecked = page.waitForResponse('**/api/v1/session');
    await compose.getByRole('button', { name: lost ? 'Retry send' : 'Send', exact: true }).click();
    await rechecked;
    await reopened(compose);
    await expect(compose.getByRole('alert')).toHaveCount(lost ? 1 : 0);
    expect(await items(page, 'sends')).toHaveLength(lost ? 1 : 0);
    await compose.getByRole('button', { name: lost ? 'Retry send' : 'Send', exact: true }).click();
    await expect(compose).toBeHidden();
    expect(await items(page, 'sends')).toHaveLength(1);
  });

  for (const status of [401, 403] as const) test(`a send refused after a ${status} reopened Compose shows as not sent`, async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Refused late');
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let refused = false;
    await page.route('**/api/v1/drafts/*/send', async route => {
      if (refused) return route.fallback();
      refused = true;
      reached.resolve();
      await released.promise;
      await route.fulfill(forbidden);
    });
    const send = compose.getByRole('button', { name: 'Send', exact: true });
    await send.click();
    await reached.promise;
    await interrupt(page, compose, status);
    await expect(compose.getByRole('button', { name: 'Retry send' })).toBeEnabled();
    released.resolve();
    await expect(send).toBeEnabled();
    await expect(compose.getByRole('alert')).toHaveCount(0);
    expect(await items(page, 'sends')).toEqual([]);
    await send.click();
    await expect(compose).toBeHidden();
    expect(await items(page, 'sends')).toHaveLength(1);
  });

  test('newer text is saved when the server refuses the save that got no answer', async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('Subject').fill('First try');
    const save = compose.getByRole('button', { name: 'Save draft', exact: true });
    await page.route('**/api/v1/drafts', route => route.request().postDataJSON().subject === 'First try' ? route.fulfill({ status: 422, json: {
      type: 'urn:kofra-mail:problem:too_many_recipients', title: 'Too many recipients', status: 422, code: 'too_many_recipients',
    } }) : route.continue());
    await page.route('**/api/v1/drafts', route => route.abort(), { times: 1 });
    await save.click();
    await expect(compose.getByRole('alert')).toBeVisible();
    await compose.getByLabel('Subject').fill('Second try');
    await save.click();
    await expect(compose).toBeHidden();
    expect(await items(page, 'drafts')).toMatchObject([{ subject: 'Second try' }]);
  });

  test('Save draft works on the first click after a recovered send retry loses its reply', async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await page.route('**/api/v1/drafts/*/send', async route => {
      expect((await route.fetch()).status()).toBe(202);
      await route.abort();
    }, { times: 1 });
    await expireAfterSend(page);
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.route('**/api/v1/drafts/*/send', route => route.abort(), { times: 1 });
    const dropped = page.waitForEvent('requestfailed', request => request.url().endsWith('/send'));
    await compose.getByRole('button', { name: 'Retry send' }).click();
    await dropped;
    await compose.getByLabel('Message body').fill('Keep me');
    await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(compose).toBeHidden();
    const saved = await (await page.request.get('/api/v1/drafts')).json();
    expect(saved.items).toMatchObject([{ body: 'Keep me' }]);
    const sends = await (await page.request.get('/api/v1/sends')).json();
    expect(sends.items).toHaveLength(1);
  });

  for (const edited of [false, true]) test(`Reload saved draft works when a recovered ${edited ? 'edited ' : ''}retry finds a newer draft`, async ({ page, context }) => {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Undone elsewhere');
    await page.route('**/api/v1/drafts/*/send', route => route.abort(), { times: 1 });
    await expireAfterSend(page);

    const other = await context.newPage();
    await other.goto('/');
    await expect(other.getByRole('searchbox')).toBeEnabled();
    await drafts(other);
    await other.getByRole('button', { name: 'Open draft Undone elsewhere' }).click();
    await submit(other);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(compose.getByRole('button', { name: 'Retry send' })).toBeEnabled();
    await other.getByRole('button', { name: 'Undo send' }).click();
    await other.getByLabel('Message body').fill('Other tab');
    await other.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(other.getByRole('dialog')).toHaveCount(0);

    if (edited) await compose.getByLabel('Message body').fill('Local text');
    await compose.getByRole('button', { name: 'Retry send' }).click();
    await expect(compose.getByRole('alert')).toContainText('This draft changed elsewhere');
    await compose.getByRole('button', { name: 'Reload saved draft' }).click();
    await expect(compose.getByLabel('Message body')).toHaveValue('Other tab');
    await submit(page);
  });

  async function recoverUnsentDraft(page: Page, change: 'delete' | 'edit') {
    await page.goto('/');
    const compose = await editor(page);
    await compose.getByLabel('To', { exact: true }).fill('friend@example.net');
    await compose.getByLabel('Subject').fill('Unconfirmed');
    await compose.getByLabel('Message body').fill('Local text');
    await page.route('**/api/v1/drafts/*/send', route => route.abort(), { times: 1 });
    await expireAfterSend(page);

    const other = await page.context().newPage();
    await other.goto('/');
    await expect(other.getByRole('searchbox')).toBeEnabled();
    await drafts(other);
    await other.getByRole('button', { name: 'Open draft Unconfirmed' }).click();
    if (change === 'edit') await other.getByLabel('Message body').fill('Other tab');
    await other.getByRole('button', { name: change === 'edit' ? 'Save draft' : 'Discard draft', exact: true }).click();
    await expect(other.getByRole('dialog')).toHaveCount(0);
    await other.close();

    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(compose.getByLabel('Message body')).toHaveValue('Local text');
    await compose.getByRole('button', { name: 'Save draft', exact: true }).click();
    return compose;
  }

  test('Save after an unconfirmed send keeps the text when another tab deleted the draft', async ({ page }) => {
    const compose = await recoverUnsentDraft(page, 'delete');
    await expect(compose).toBeHidden();
    const saved = await (await page.request.get('/api/v1/drafts')).json();
    expect(saved.items).toMatchObject([{ body: 'Local text' }]);
    const sends = await (await page.request.get('/api/v1/sends')).json();
    expect(sends.items).toHaveLength(0);
  });

  test('Save after an unconfirmed send shows a conflict when another tab edited the draft', async ({ page }) => {
    const compose = await recoverUnsentDraft(page, 'edit');
    await expect(compose.getByRole('alert')).toContainText('This draft changed elsewhere');
    await expect(compose.getByLabel('Message body')).toHaveValue('Local text');
    await compose.getByRole('button', { name: 'Reload saved draft' }).click();
    await expect(compose.getByLabel('Message body')).toHaveValue('Other tab');
    const sends = await (await page.request.get('/api/v1/sends')).json();
    expect(sends.items).toHaveLength(0);
  });
});

test.describe('independent upload flag', () => {
  test.use({ draftUploads: true });
  test('allows inline uploads with sending off', async ({ page }) => {
    await page.goto('/');
    const compose = await editor(page);
    await expect(compose.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    const picker = compose.getByLabel('Upload attachments');
    await expect(picker).toBeEnabled();
    await picker.setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft attachment') });
    await expect(compose.getByText('draft.txt')).toBeVisible();
  });
});

test('creates a draft with an idempotency key, replaces it with If-Match and discards it', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'New message' });
  await editor.getByLabel('To', { exact: true }).fill('recipient@example.com');
  await editor.getByLabel('Subject').fill('Demo message');
  await editor.getByLabel('Subject').press('Enter');
  await expect(editor).toBeVisible();
  await editor.getByLabel('Message body').fill('Hello from the composer.');
  await noSeriousIssues(page);
  const create = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/drafts') && res.request().method() === 'POST');
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  const created = await create;
  expect(created.ok()).toBe(true);
  expect(created.request().headers()['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  const { id, revision } = await created.json();
  await expect(editor).toBeHidden();
  await drafts(page);
  await page.getByRole('button', { name: 'Open draft Demo message' }).click();
  await expect(editor.getByLabel('Message body')).toHaveValue('Hello from the composer.');
  await editor.getByLabel('Subject').fill('Edited message');
  const replace = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith(`/drafts/${id}`) && res.request().method() === 'PUT');
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  const replaced = await replace;
  expect(replaced.ok()).toBe(true);
  expect(replaced.request().headers()['if-match']).toContain(revision);
  await page.getByRole('button', { name: 'Open draft Edited message' }).click();
  await editor.getByRole('button', { name: 'Discard draft' }).click();
  await expect(page.getByText('No drafts.')).toBeVisible();
});

test('a stale draft cannot overwrite the newer saved draft', async ({ page, origins }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'New message' });
  await editor.getByLabel('Subject').fill('Shared draft');
  const create = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/drafts') && res.request().method() === 'POST');
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  const written = await create;
  const { id, revision } = await written.json();
  await drafts(page);
  await page.getByRole('button', { name: 'Open draft Shared draft' }).click();
  await editor.getByLabel('Subject').fill('Local edit');
  const { subject: _subject, ...inserted } = written.request().postDataJSON();
  const updated = await page.request.put(`/api/v1/drafts/${id}`, {
    data: { ...inserted, subject: 'Other editor' },
    headers: { Origin: origins.appOrigin, 'If-Match': revision, 'X-CSRF-Token': written.request().headers()['x-csrf-token'] },
  });
  expect(updated.ok()).toBe(true);
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(editor.getByRole('alert')).toHaveText(/This draft changed elsewhere/);
  await expect(editor.getByLabel('Subject')).toHaveValue('Local edit');
  await editor.getByRole('button', { name: 'Reload saved draft' }).click();
  await expect(editor.getByLabel('Subject')).toHaveValue('Other editor');
});

test('locks draft fields while a save is in flight', async ({ page }) => {
  let resume: () => void = () => {};
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  await page.route('**/api/v1/drafts', async (route) => {
    if (route.request().method() === 'POST') await paused;
    await route.continue();
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'New message' });
  await editor.getByLabel('Subject').fill('Save in progress');
  await editor.getByLabel('Message body').fill('Safe draft text');
  const request = page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/drafts') && req.method() === 'POST');
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  await request;
  try {
    await expect(editor.getByLabel('Subject')).toBeDisabled();
    await expect(editor.getByLabel('Message body')).toBeDisabled();
  } finally { resume(); }
  await expect(editor).toBeHidden();
});

// Assertions count as user activation in Playwright, which hides this. Use only keys and network events between the two presses.
for (const slow of [false, true]) test(`a second Escape keeps the message when a ${slow ? 'slow ' : ''}save fails`, async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Compose', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'New message' });
  await editor.getByLabel('Subject').fill('Kept draft');
  await editor.getByLabel('Message body').fill('Text that must survive.');
  let drop: () => void = () => {};
  const dropped = new Promise<void>((resolve) => { drop = resolve; });
  if (!slow) drop();
  await page.route('**/api/v1/drafts', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await dropped;
    await route.abort();
  });
  const isCreate = (req: Request) => req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/drafts');
  const saving = slow ? page.waitForRequest(isCreate) : page.waitForEvent('requestfailed', isCreate);
  await page.keyboard.press('Escape');
  await saving;
  await page.keyboard.press('Escape');
  drop();
  await expect(editor.getByRole('alert')).toBeVisible();
  await expect(editor.getByLabel('Message body')).toHaveValue('Text that must survive.');
  await page.unroute('**/api/v1/drafts');
  await editor.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(editor).toBeHidden();
  await drafts(page);
  await expect(page.getByRole('button', { name: 'Open draft Kept draft' })).toBeVisible();
});

test('browser Back from settings restores the open conversation', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('link', { name: 'Mail settings' }).click();
  await expect(page.getByRole('heading', { name: 'Mail settings' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Floor plan revisions' })).toBeVisible();
});

test('patches only the changed setting and preserves reply and forwarded attachment refs', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('searchbox')).toBeEnabled();
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('link', { name: 'Mail settings' }).click();
  await page.getByLabel('Signature').fill('Regards, Alex');
  const skip = page.getByRole('link', { name: 'Skip to mail' });
  await skip.focus();
  await skip.press('Enter');
  await expect(page.getByLabel('Signature')).toHaveValue('Regards, Alex');
  const patch = page.waitForRequest((req) => new URL(req.url()).pathname.endsWith('/settings') && req.method() === 'PATCH');
  await page.getByRole('button', { name: 'Save settings' }).click();
  expect((await patch).postDataJSON()).toEqual({ signature: 'Regards, Alex' });
  await expect(page.getByText('Settings saved.')).toBeVisible();
  await noSeriousIssues(page);
  await page.getByRole('button', { name: 'Back to mail' }).click();
  await page.getByRole('button', { name: /^Mira Chen.*Floor plan revisions/ }).click();
  // The message body moves the button when it loads.
  await expect(page.locator('iframe')).toBeVisible();
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(page.getByLabel('To', { exact: true })).toHaveValue('mira@example.net');
  await expect(page.getByLabel('Message body')).toHaveValue(/Regards, Alex/);
  await page.getByRole('button', { name: 'Discard draft' }).click();
  await page.getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(page.getByLabel('Subject')).toHaveValue('Fwd: Floor plan revisions');
  await expect(page.getByRole('dialog').getByText('floor-plan-notes.txt')).toBeVisible();
  const created = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/drafts') && res.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(501);
  expect(await response.json()).toMatchObject({ code: 'not_implemented' });
  const body = response.request().postDataJSON();
  expect(body.attachments).toHaveLength(1);
  expect(body.attachments[0]).toEqual({ kind: 'message', messageId: body.forwardOf, part: expect.any(Number) });
  await expect(page.getByText('Draft attachments are not available yet. Remove the attachments to save this draft.')).toBeVisible();
  await page.getByRole('button', { name: 'Remove floor-plan-notes.txt' }).click();
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
});
