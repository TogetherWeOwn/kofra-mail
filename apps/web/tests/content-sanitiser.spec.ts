import { appendFileSync, readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { vectors } from '../../../workers/mail-content/test/corpus.ts';
import { hostileMessage, type HostileMessage, type ListVector } from '../../../workers/mail-content/test/hostile.ts';
import { createRuntime, render } from '../../../workers/mail-content/test/runtime.ts';
import { layout, renderBatch, startHostile, type Engine, type Finding, type Hostile, type Raw, type Rendered } from './fixtures/hostile.ts';

// The trace recorder puts its own script in every frame, which the frame's lock then reports as blocked.
test.use({ trace: 'off' });

async function startHost(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const overlays = vectors.filter(vector => vector.overlay);
const batches = Array.from({ length: Math.ceil(vectors.length / 12) }, (_, i) => vectors.slice(i * 12, (i + 1) * 12));
const cases = new Map(vectors.map(vector => [vector.id, vector]));
let runtime: Awaited<ReturnType<typeof createRuntime>>;
let app: Awaited<ReturnType<typeof startHost>>;
let content: Awaited<ReturnType<typeof startHost>>;

test.beforeAll(async () => {
  runtime = await createRuntime();
  app = await startHost((request, response) => {
    const ids = new URL(request.url ?? '/', app.origin).searchParams.getAll('id').filter(id => cases.has(id));
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `frame-src ${content.origin}; object-src 'none'`,
    });
    response.end(`<!doctype html><html lang="en"><title>Mail fixture</title><meta name="viewport" content="width=device-width, initial-scale=1"><main>
      <h1>Message</h1><button type="button" onclick="this.textContent='Warning acknowledged'">Suspicious sender warning</button>
      <div style="display:grid; height:180px; overflow:auto">${ids.map(id =>
        `<iframe src="${content.origin}/body/${encodeURIComponent(id)}" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"></iframe>`).join('')}</div>
      </main></html>`);
  });
  content = await startHost((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', content.origin).pathname;
      const vector = cases.get(path.slice('/body/'.length));
      const headers = {
        'content-security-policy': `default-src 'none'; img-src ${content.origin} data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors ${app.origin}; sandbox allow-popups allow-popups-to-escape-sandbox`,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        'strict-transport-security': 'max-age=31536000; includeSubDomains',
      };
      try {
        if (path.startsWith('/body/') && vector) {
          const { filled } = await render(runtime, vector, content.origin);
          response.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
          response.end(filled);
        } else if (path.startsWith('/asset/')) {
          response.writeHead(200, { ...headers, 'content-type': 'image/gif' });
          response.end(pixel);
        } else {
          response.writeHead(404, headers).end();
        }
      } catch (error) {
        response.writeHead(500, headers).end(String(error));
      }
    })();
  });
});

test.afterAll(async () => {
  await Promise.all([app?.close(), content?.close(), runtime?.dispose()]);
});

async function visit(page: Page, ids: string[]) {
  const url = new URL(app.origin);
  for (const id of ids) url.searchParams.append('id', id);
  let appEntry = false;
  const outside: string[] = [];
  const executed: string[] = [];
  const topNavigations: string[] = [];
  const assetRequests = new Set<string>();
  page.on('console', message => { if (message.text().includes('mail-fixture-script')) executed.push(message.text()); });
  page.on('pageerror', error => executed.push(error.message));
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) topNavigations.push(frame.url());
  });
  const bodyResponses = new Map<string, number>();
  page.on('response', response => {
    const responseUrl = new URL(response.url());
    if (responseUrl.origin === content.origin && responseUrl.pathname.startsWith('/body/')) {
      bodyResponses.set(responseUrl.pathname.slice('/body/'.length), response.status());
    }
  });
  await page.context().route('**/*', async route => {
    const requestUrl = route.request().url();
    const parsed = new URL(requestUrl);
    if (!appEntry && requestUrl === url.href) {
      appEntry = true;
      await route.continue();
    } else if (parsed.origin === content.origin) {
      if (parsed.pathname.startsWith('/asset/')) assetRequests.add(`${parsed.searchParams.get('case')}:${parsed.pathname}`);
      await route.continue();
    } else {
      outside.push(requestUrl);
      await route.abort();
    }
  });
  await page.goto(url.href, { waitUntil: 'load' });
  expect(new URL(url).origin).not.toBe(content.origin);
  expect([...bodyResponses.keys()].sort()).toEqual([...ids].sort());
  for (const id of ids) {
    expect(bodyResponses.get(id), id).toBe(200);
    const frame = page.locator(`iframe[src="${content.origin}/body/${id}"]`);
    await expect(frame).toHaveAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
    await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect(frame.contentFrame().locator('meta[charset="utf-8"]')).toHaveCount(1);
    expect(await frame.evaluate((node: HTMLIFrameElement) => node.contentDocument)).toBeNull();
  }
  await page.waitForLoadState('networkidle');
  if (ids.includes('img-cid')) expect(assetRequests.has('img-cid:/asset/cid/0')).toBe(true);
  if (ids.includes('css-sheet-remote-enabled')) expect(assetRequests.has('css-sheet-remote-enabled:/asset/img/0')).toBe(true);
  expect(executed).toEqual([]);
  expect(outside).toEqual([]);
  expect(topNavigations).toEqual([url.href]);
  await expect(page).toHaveURL(url.href);
}

for (const [i, batch] of batches.entries()) {
  test(`isolates corpus batch ${i + 1} of ${batches.length}`, async ({ page }) => {
    await visit(page, batch.map(vector => vector.id));
  });
}

for (const vector of overlays) test(`app warning stays visible and clickable: ${vector.id}`, async ({ page }) => {
  await visit(page, [vector.id]);
  const warning = page.getByRole('button', { name: 'Suspicious sender warning' });
  const frame = page.locator('iframe');
  await expect(warning).toBeVisible();
  await expect(frame.contentFrame().getByText('Overlay')).toHaveCount(1);
  expect(await warning.evaluate(button => {
    const { top, left, right, bottom } = button.getBoundingClientRect();
    return [[left + 1, top + 1], [right - 1, top + 1], [left + 1, bottom - 1], [right - 1, bottom - 1]]
      .every(([x, y]) => button.contains(document.elementFromPoint(x, y)));
  })).toBe(true);
  await warning.click();
  await expect(page.getByRole('button', { name: 'Warning acknowledged' })).toBeVisible();
  const result = await new AxeBuilder({ page }).exclude('iframe').analyze();
  expect(result.violations.filter(violation => violation.impact === 'serious' || violation.impact === 'critical')).toEqual([]);
});

/**
 * The long run sets these: more messages, another seed, extra payloads from public lists (JSON `[{ source, html }]`), a file for
 * one JSON line per batch, and messages served past the cleaner (`frame`, `rules`, `both`, or `none` of the later layers left on).
 * The short run starts at 4,800: earlier ones hold long runs of rare characters, and Chromium can need over 15 s to find fonts for them.
 */
const { MAIL_HOSTILE_MESSAGES = '960', MAIL_HOSTILE_FROM = '4800', MAIL_HOSTILE_SEED = '20261222', MAIL_HOSTILE_LISTS, MAIL_HOSTILE_REPORT, MAIL_HOSTILE_RAW, MAIL_HOSTILE_BARE } = process.env;
const lists: ListVector[] = MAIL_HOSTILE_LISTS ? JSON.parse(readFileSync(MAIL_HOSTILE_LISTS, 'utf8')) : [];
const messagesPerTest = 10 * layout.batch;
const rawMode: Raw | undefined = MAIL_HOSTILE_RAW ? { frame: /frame|both/.test(MAIL_HOSTILE_RAW), rules: /rules|both/.test(MAIL_HOSTILE_RAW) } : undefined;
const messagesFrom = (from: number, end = Infinity) => Array.from({ length: Math.min(layout.batch, end - from) }, (_, i) => hostileMessage(Number(MAIL_HOSTILE_SEED), from + i, lists, layout));
const calm: Omit<HostileMessage, 'id' | 'ri'> = {
  family: 'calm', html: '<p>Hello</p>', text: 'Hello', subject: 'Hello', raw: new TextEncoder().encode('Content-Type: text/html\r\n\r\n<p>Hello</p>'), attachments: [], verdict: 'none',
};

test.describe('generated hostile messages', () => {
  test.skip(({ colorScheme, isMobile }) => colorScheme === 'dark' || isMobile, 'These pages set their own size and colours.');
  const hosts = {} as Record<Engine, Hostile>;
  test.beforeAll(async () => { [hosts.ts, hosts.rust] = await Promise.all([startHostile(false), startHostile(true)]); });
  test.afterAll(async () => { await Promise.all(Object.values(hosts).map(host => host.close())); });

  const pictures = new Map<string, Buffer | undefined>();
  const options = { raw: rawMode, bare: MAIL_HOSTILE_BARE, open: !!MAIL_HOSTILE_REPORT };
  async function renderAll(browser: Browser, engine: Engine, messages: HostileMessage[]): Promise<Rendered> {
    const key = `${engine} ${messages.map(message => Number(message.ri)).join('')}`;
    if (!rawMode && !pictures.has(key)) pictures.set(key, (await renderBatch(browser, hosts[engine], messages.map(({ ri }, i) => ({ ...calm, id: `m${i}`, ri })), options)).shot);
    const whole = await renderBatch(browser, hosts[engine], messages, { ...options, calm: pictures.get(key) });
    const stuck = (result: Rendered) => result.findings.filter(({ kind }) => kind === 'stuck');
    if (messages.length === 1 || !stuck(whole).length) return whole;
    // One hung frame holds up its neighbours, so each message is rendered again alone to name it and to check the others.
    const alone: Rendered[] = [];
    for (const message of messages) alone.push(await renderAll(browser, engine, [message]));
    return {
      findings: [...whole.findings.filter(({ kind }) => kind !== 'stuck'), ...alone.flatMap(({ findings }) => findings), ...(alone.some(result => stuck(result).length) ? [] : stuck(whole))],
      bodies: new Map(alone.flatMap(({ bodies }) => [...bodies])), rustCalls: whole.rustCalls, shot: alone.every(({ shot }) => shot) ? alone[0].shot : undefined,
      frames: alone.reduce((sum, { frames }) => sum + frames, 0), imagesFetched: alone.reduce((sum, { imagesFetched }) => sum + imagesFetched, 0),
    };
  }

  const first = Number(MAIL_HOSTILE_FROM), last = first + Number(MAIL_HOSTILE_MESSAGES);
  for (let start = first; start < last; start += messagesPerTest) test(`stay inert with either cleaner, from message ${start}`, async ({ browser, browserName }) => {
    test.setTimeout(MAIL_HOSTILE_REPORT ? 3_600_000 : 180_000);
    const wrong: (Finding & { engine: Engine })[] = [];
    for (let from = start; from < Math.min(start + messagesPerTest, last); from += layout.batch) {
      const messages = messagesFrom(from, last);
      const bodies: Map<string, string>[] = [];
      for (const engine of rawMode ? ['ts'] as const : ['ts', 'rust'] as const) {
        const began = Date.now();
        const { bodies: made, shot, ...result } = await renderAll(browser, engine, messages);
        bodies.push(made);
        if (!rawMode) expect(result.rustCalls > 0, 'the setting chooses the cleaner').toBe(engine === 'rust');
        if (bodies.length === 2) for (const [key, html] of bodies[0]) if (made.get(key) !== html) result.findings.push({ kind: 'differ', id: key.split(' ')[0], detail: key });
        wrong.push(...result.findings.map(finding => ({ ...finding, engine })));
        if (MAIL_HOSTILE_REPORT) appendFileSync(MAIL_HOSTILE_REPORT, `${JSON.stringify({ browser: browserName, version: browser.version(), engine, from, count: messages.length, bodies: made.size, shot: !!shot, ms: Date.now() - began, ...result })}\n`);
      }
    }
    expect(wrong).toEqual([]);
  });

  for (const layer of ['frame', 'rules'] as const) test(`stay out of the app past the cleaner, with only the ${layer === 'frame' ? "frame's lock" : 'content rules'}`, async ({ browser }) => {
    const { findings, frames } = await renderBatch(browser, hosts.ts, messagesFrom(layout.batch * 400), { raw: { frame: layer === 'frame', rules: layer === 'rules' } });
    // Only the content rules stop a request, so the frame's lock alone lets images load.
    const stopped = ['ran', 'app', 'popup', 'stuck', ...(layer === 'rules' ? ['outside'] : [])];
    expect(findings.filter(({ kind }) => stopped.includes(kind))).toEqual([]);
    expect(frames).toBe(layout.batch);
  });
});
