import { createHash } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { errors, expect, test as playwright, type Frame, type Page } from '@playwright/test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { build } from 'vite';
import { createSignedRuntime } from '../../../workers/mail-content/test/signed-runtime.ts';
import { benignMail, type BenignMail } from './fixtures/benign-mail.ts';

// Well-meant mail only: a pass says nothing about hostile mail, which content-sanitiser.spec.ts covers.
const count = Number(process.env.MAIL_RENDER_COUNT ?? 192);
const seed = Number(process.env.MAIL_RENDER_SEED ?? 1);
const perPage = 12;
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));

interface Parsed { subject: string; body: string; attachments: { part: number }[]; display?: { hasHtml: boolean; remoteImages: boolean } }
const { parseMail }: { parseMail(raw: Uint8Array<ArrayBuffer>, key: string, mailApi: boolean): Promise<Parsed> } =
  await import(new URL('../../../workers/mail-backend/src/parse-mail.ts', import.meta.url).href);

function reportFailures(errors: unknown[]) {
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Fixture requests failed');
}

async function listen(handler: (...args: Parameters<RequestListener>) => Promise<void>) {
  const pending = new Set<Promise<void>>();
  const errors: unknown[] = [];
  const server = createServer((request, response) => {
    const task = Promise.try(handler, request, response).catch((error: unknown) => {
      errors.push(error);
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end('Fixture request failed');
    }).finally(() => pending.delete(task));
    pending.add(task);
  });
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  async function drain() {
    // A disconnected browser can leave a handler waiting on the worker.
    while (pending.size) await Promise.all(pending);
    reportFailures(errors.splice(0));
  }
  let closing: Promise<void> | undefined;
  function close() {
    if (closing) return closing;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    closing = closed.then(drain);
    server.closeAllConnections();
    return closing;
  }
  return { port: (server.address() as AddressInfo).port, drain, close };
}

function deferFixtureResponse() {
  const body = Promise.withResolvers<string>();
  return {
    resolve: body.resolve,
    reject: body.reject,
    async response() { return new Response(await body.promise); },
  };
}

async function checkListenerReleased(port: number) {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => probe.listen(port, '127.0.0.1', resolve).once('error', reject));
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

playwright('fixture teardown succeeds repeatedly after a healthy request', async ({ request }) => {
  const server = await listen(async (_, response) => { response.end('ok'); });
  try {
    const result = await request.get(`http://127.0.0.1:${server.port}/`);
    expect(await result.text()).toBe('ok');
  } finally {
    await Promise.all([server.close(), server.close()]);
    await server.close();
  }
});

playwright('fixture teardown reports a synchronous throw', async ({ request }) => {
  const failure = new Error('fixture threw');
  const server = await listen(() => { throw failure; });
  try {
    const result = await request.get(`http://127.0.0.1:${server.port}/`);
    expect(result.status()).toBe(500);
  } finally {
    await expect(server.close()).rejects.toBe(failure);
  }
});

playwright('fixture teardown preserves a rejection that cannot be converted to text', async ({ request }) => {
  const failure: unknown = Object.create(null);
  const server = await listen(async () => { throw failure; });
  try {
    const result = await request.get(`http://127.0.0.1:${server.port}/`);
    expect(result.status()).toBe(500);
    expect(await result.text()).toBe('Fixture request failed');
  } finally {
    await expect(server.close()).rejects.toBe(failure);
  }
});

playwright('fixture delivers separate bodies to concurrent and repeated requests', async ({ request }) => {
  const answer = deferFixtureResponse();
  const bothStarted = Promise.withResolvers<void>();
  let started = 0;
  const server = await listen(async (_, response) => {
    if (++started === 2) bothStarted.resolve();
    response.end(await (await answer.response()).text());
  });
  const url = `http://127.0.0.1:${server.port}/`;
  try {
    const pending = Promise.all([request.get(url), request.get(url)]);
    await Promise.race([bothStarted.promise, pending]);
    answer.resolve('done');
    const results = [...await pending, await request.get(url)];
    for (const result of results) {
      expect(result.status()).toBe(200);
      expect(await result.text()).toBe('done');
    }
  } finally {
    answer.resolve('done');
    await server.close();
  }
});

async function checkDisconnect(
  page: Pick<Page, 'goto' | 'close'>,
  outcome: 'late rejection' | 'delayed success',
  timeout?: PromiseWithResolvers<never>,
  requestCount = 1,
) {
  const started = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  const answer = deferFixtureResponse();
  let startsRemaining = requestCount;
  let closesRemaining = requestCount;
  const server = await listen(async (_, response) => {
    response.once('close', () => {
      if (--closesRemaining === 0) disconnected.resolve();
    });
    if (--startsRemaining === 0) started.resolve();
    response.end(await (await answer.response()).text());
  });
  const deadline = timeout ?? Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error('Timed out waiting for disconnect')), 10_000);
  const wait = (...events: Promise<unknown>[]) => Promise.race([...events, deadline.promise]);
  let failure: Error | undefined;
  try {
    const navigation = page.goto(`http://127.0.0.1:${server.port}/`);
    // Surface navigation failures before the request starts. Closing the page then interrupts goto.
    await wait(started.promise, navigation);
    await wait(page.close());
    await wait(disconnected.promise);
    await wait(expect(navigation).rejects.toThrow());

    const closing = server.close();
    const concurrent = server.close();
    const early = await Promise.race([closing.then(() => true), setImmediate(false)]);
    if (outcome === 'late rejection') {
      failure = new Error('fixture fetch failed');
      answer.reject(failure);
      await Promise.all([closing, concurrent].map((result) => expect(result).rejects.toBe(failure)));
    } else {
      answer.resolve('done');
      await Promise.all([closing, concurrent]);
    }
    expect(early).toBe(false);
  } finally {
    clearTimeout(timer);
    // Release the handler before close drains it, even if the page never disconnected.
    answer.resolve('done');
    if (failure) await expect(server.close()).rejects.toBe(failure);
    else await server.close();
  }
}

playwright('fixture teardown preserves a navigation timeout with concurrent requests', async ({ page, request }) => {
  let port = 0;
  let navigation: ReturnType<Page['goto']>;
  let secondRequest: Promise<unknown> | undefined;
  let navigationError: unknown;
  const result = await checkDisconnect({
    goto(url) {
      port = Number(new URL(url).port);
      secondRequest = request.get(url).catch((error: unknown) => error);
      navigation = page.goto(url, { timeout: 2_000 });
      return navigation;
    },
    async close() {
      // The helper reaches this point only after both requests are waiting for the answer.
      await navigation.catch((error: unknown) => {
        navigationError = error;
        throw error;
      });
    },
  }, 'delayed success', undefined, 2).catch((error: unknown) => error);
  await secondRequest;
  await checkListenerReleased(port);
  expect(navigationError).toBeInstanceOf(errors.TimeoutError);
  expect(result).toBe(navigationError);
});

for (const outcome of ['late rejection', 'delayed success'] as const) {
  playwright(`fixture teardown waits for ${outcome} after disconnect`, async ({ page }) => {
    await checkDisconnect(page, outcome);
  });
}

for (const stage of ['navigation failure', 'close rejection', 'disconnect timeout']) {
  playwright(`fixture teardown releases the listener after ${stage}`, async ({ page }) => {
    const failure = new Error(stage);
    const deadline = Promise.withResolvers<never>();
    let port = 0;
    const result = checkDisconnect({
      async goto(url) {
        port = Number(new URL(url).port);
        if (stage === 'navigation failure') throw failure;
        return page.goto(url);
      },
      async close() {
        if (stage === 'close rejection') throw failure;
        // Leave the connection open and expire the deadline on the next turn.
        globalThis.setImmediate(() => deadline.reject(failure));
      },
    }, 'delayed success', deadline);
    await expect(result).rejects.toBe(failure);
    await checkListenerReleased(port);
  });
}

async function startReader() {
  const mail = new Map<string, BenignMail>();
  const raw = new Map<string, Uint8Array<ArrayBuffer>>();
  let fetched: string[] = [];
  const app = await listen(async (request, response) => {
    const url = new URL(request.url ?? '/', appOrigin);
    const send = (type: string, body: string) => response.writeHead(200, { 'content-type': type, 'content-security-policy': `frame-src ${contentOrigin}; object-src 'none'` }).end(body);
    if (url.pathname === '/') send('text/html; charset=utf-8', '<!doctype html><html lang="en"><title>Mail</title><meta name="viewport" content="width=device-width, initial-scale=1"><main></main><script type="module" src="/reader.js"></script></html>');
    else if (url.pathname === '/reader.js') send('text/javascript', script);
    else if (url.pathname === '/messages') send('application/json', JSON.stringify({ origin: contentOrigin, messages: await load(Number(url.searchParams.get('from'))) }));
    else if (url.pathname === '/body-url') {
      send('application/json', JSON.stringify(await worker.bodyUrl(url.searchParams.get('id')!, url.searchParams.get('images') === 'true')));
    } else response.writeHead(404).end();
  });
  const content = await listen(async (request, response) => {
    const answer = await worker.fetch(request.url!, request.method);
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
  });
  // Two loopback names, so the browser treats the content origin as another site.
  const appOrigin = `http://127.0.0.1:${app.port}`, contentOrigin = `http://localhost:${content.port}`;
  const [output, worker] = await Promise.all([
    build({
      configFile: false, logLevel: 'error', root: here('..'), plugins: [svelte({ configFile: false, preprocess: vitePreprocess(), compilerOptions: { css: 'injected' } })],
      build: { write: false, lib: { entry: here('./fixtures/reader.ts'), formats: ['es'] } },
    }),
    createSignedRuntime({ appOrigin, contentOrigin, object: (key) => raw.get(key), remote(url) { fetched.push(url); return png; } }),
  ]);
  const [built] = [output].flat();
  if (!built || !('output' in built)) throw new Error('Expected one reader bundle.');
  const script = built.output[0].code;
  async function load(from: number) {
    mail.clear();
    raw.clear();
    fetched = [];
    return Promise.all(Array.from({ length: Math.min(perPage, count - from) }, async (_, i) => {
      const item = benignMail(seed, from + i);
      const id = `m${item.index}`;
      const rawKey = `raw/${createHash('sha256').update(item.raw).digest('hex')}/01Z00000000000000000000000`;
      const parsed = await parseMail(item.raw, rawKey, true);
      mail.set(id, item);
      raw.set(rawKey, item.raw);
      await worker.record(id, rawKey, parsed.attachments.map(({ part }) => ({ part, objectKey: null })), item.verdict);
      const { hasHtml = false, remoteImages = false } = parsed.display ?? {};
      // A plain message opens in the frame only when its preview is cut short.
      return { id, subject: parsed.subject, text: parsed.body, textTruncated: !hasHtml, hasHtml, remoteImages, verdict: { level: item.verdict } };
    }));
  }
  async function settle(action: 'drain' | 'close') {
    const results = await Promise.allSettled([app[action](), content[action]()]);
    if (action === 'close') await worker.dispose();
    reportFailures(results.filter((result) => result.status === 'rejected').map((result) => result.reason));
  }
  return { appOrigin, contentOrigin, mail, fetched: () => fetched, settle };
}

type Reader = Awaited<ReturnType<typeof startReader>>;
const test = playwright.extend<{ requests: void }, { reader: Reader }>({
  // Start before the page fixture so teardown checks this batch after the page closes.
  requests: [async ({ reader }, use) => {
    try { await use(); } finally { await reader.settle('drain'); }
  }, { auto: true }],
  reader: [async ({}, use) => {
    const reader = await startReader();
    try { await use(reader); } finally { await reader.settle('close'); }
  }, { scope: 'worker', timeout: 60_000 }],
});
// The trace recorder adds its own script to every frame, and the sandbox reports each one as blocked.
test.use({ trace: 'off' });

function inspect() {
  const parsed = document.createElement('div');
  parsed.innerHTML = '<noscript><i></i></noscript>';
  const all = [...document.querySelectorAll('*')];
  return {
    origin: globalThis.origin,
    // A document that may run scripts parses noscript content as text.
    scriptsAllowed: parsed.querySelector('i') === null,
    scriptRan: 'dataLayer' in globalThis,
    active: [...document.querySelectorAll('script,noscript,template,iframe,frame,object,embed,form,input,button,select,textarea,svg,math,link,base,meta:not([charset]),audio,video,source')].map((element) => element.localName),
    handlers: all.flatMap((element) => element.getAttributeNames().filter((name) => name.startsWith('on') || name === 'srcset' || name === 'background')),
    text: document.body.textContent,
    shown: document.body.innerText,
    markup: document.documentElement.outerHTML,
    links: [...document.links].map((link) => [link.getAttribute('href'), link.target, link.rel]),
    images: [...document.images].filter((image) => image.getAttribute('src')).map((image) => [image.src.startsWith('data:') ? 'data' : new URL(image.src).pathname.split('/')[2], image.naturalWidth] as const),
  };
}

const plain = (text: string) => text.replace(/\s+/g, ' ').trim();

function check(item: BenignMail, seen: ReturnType<typeof inspect>, images: boolean): string[] {
  const problems: string[] = [];
  const same = (name: string, actual: unknown, expected: unknown) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) problems.push(`${item.family} ${item.index}: ${name} ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  };
  same('origin', seen.origin, 'null');
  same('scripts allowed', seen.scriptsAllowed, false);
  same('script ran', seen.scriptRan, false);
  same('active elements', seen.active, []);
  same('active attributes', seen.handlers, []);
  const text = plain(seen.text);
  let at = 0;
  const lost = item.kept.filter((line) => {
    const found = text.indexOf(plain(line), at);
    if (found >= 0) at = found + 1;
    return found < 0;
  });
  same('lost text', lost, []);
  const shown = plain(seen.shown);
  same('lines not shown', item.kept.filter((line) => !shown.includes(plain(line))).length, item.hidden);
  same('text that should be removed', item.dropped.filter((line) => seen.markup.includes(line.slice(line.lastIndexOf('[')))), []);
  same('links', seen.links, item.verdict === 'phishing' ? [] : item.links.map((url) => [url, '_blank', 'noopener noreferrer']));
  const loaded = (kind: string) => seen.images.filter(([source, width]) => source === kind && width > 0).length;
  same('inline images', loaded('cid'), item.inlineImages);
  same('embedded images', loaded('data'), item.dataImages);
  same('remote images', loaded('img'), images && item.verdict !== 'phishing' ? item.remoteImages.length : 0);
  same('images', seen.images.length, loaded('cid') + loaded('data') + loaded('img'));
  return problems;
}

async function frames(page: Page, reader: Reader, ids: string[]): Promise<[string, Frame][]> {
  await page.waitForFunction((all) => all.every((id) => document.querySelector(`#${id} iframe`)), ids);
  return Promise.all(ids.map(async (id) => {
    const frame = await (await page.locator(`#${id} iframe`).elementHandle())!.contentFrame();
    await frame!.waitForURL(`${reader.contentOrigin}/v1/body/*`, { waitUntil: 'load' });
    return [id, frame!];
  }));
}

for (let from = 0; from < count; from += perPage) {
  test(`ordinary mail stays inert, offline and framed: ${from} to ${Math.min(count, from + perPage) - 1}`, async ({ page, reader }, info) => {
    const problems: string[] = [];
    const requests: string[] = [];
    const navigations: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    page.on('console', (message) => problems.push(`console: ${message.text()}`));
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations.push(frame.url()); });
    page.context().on('page', () => problems.push('a window opened'));
    const started = performance.now();
    const url = `${reader.appOrigin}/?from=${from}`;
    await page.goto(url);
    await expect(page.locator('article')).toHaveCount(Math.min(perPage, count - from), { timeout: 20_000 });
    const ids = [...reader.mail.keys()];
    // By keyboard, one at a time: a frame that arrives during a mouse click moves the button away and the click is lost.
    const press = async (chosen: string[], name: string) => { for (const id of chosen) await page.locator(`#${id}`).getByRole('button', { name }).press('Enter'); };
    await press(ids.filter((id) => reader.mail.get(id)!.family === 'plain'), 'Show full message');
    const tally = { messages: ids.length, frames: 0, body: 0, cid: 0, img: 0, outside: 0, upstream: 0, blockedMs: 0, imagesMs: 0, problems };

    async function inspectAll(shown: string[], images: boolean) {
      await Promise.all((await frames(page, reader, shown)).map(async ([id, frame]) => {
        problems.push(...check(reader.mail.get(id)!, await frame.evaluate(inspect), images));
        if (frame.childFrames().length) problems.push(`${id}: a frame inside the message`);
        tally.frames++;
      }));
      const app = await page.evaluate((origin) => [...document.querySelectorAll('article')].flatMap((article) => {
        const heading = article.querySelector('h2')!, frame = article.querySelector('iframe')!;
        heading.scrollIntoView();
        const { left, top, height } = heading.getBoundingClientRect();
        return [
          document.elementFromPoint(left + 2, top + height / 2) === heading || 'the heading is covered',
          frame.contentDocument === null || 'the app can read the frame',
          frame.getAttribute('sandbox') === 'allow-popups allow-popups-to-escape-sandbox' || 'the sandbox changed',
          frame.referrerPolicy === 'no-referrer' || 'the referrer policy changed',
          frame.src.startsWith(`${origin}/v1/body/`) || 'the frame left the content origin',
          article.querySelector('.plain-message *') === null || 'the plain text preview holds markup',
        ].filter((result) => result !== true).map((result) => `${article.id}: ${result}`);
      }), reader.contentOrigin);
      problems.push(...app);
    }

    await inspectAll(ids, false);
    tally.blockedMs = performance.now() - started;
    const early = requests.filter((request) => request.includes('/v1/img/')).length + reader.fetched().length;
    if (early) problems.push(`${early} remote image requests before anyone asked`);

    const remote = ids.filter((id) => reader.mail.get(id)!.remoteImages.length + reader.mail.get(id)!.remoteBackgrounds.length);
    const refused = remote.filter((id) => reader.mail.get(id)!.verdict === 'phishing');
    for (const id of refused) {
      await expect(page.locator(`#${id}`).getByText('Remote images stay blocked because this message may be phishing.')).toBeVisible();
      await expect(page.locator(`#${id}`).getByRole('button', { name: 'Show images' })).toHaveCount(0);
    }
    const withImages = remote.filter((id) => !refused.includes(id));
    const again = performance.now();
    await press(withImages, 'Show images');
    await Promise.all(withImages.map((id) => expect(page.locator(`#${id}`).getByText('Remote images shown')).toBeVisible()));
    await inspectAll(withImages, true);
    tally.imagesMs = performance.now() - again;

    const wanted = withImages.map((id) => reader.mail.get(id)!).flatMap((item) => [...item.remoteImages, ...item.remoteBackgrounds]);
    for (const request of requests) {
      const { origin, pathname } = new URL(request);
      const kind = origin === reader.contentOrigin && /^\/v1\/(body|cid|img)\//.exec(pathname)?.[1];
      if (kind) tally[kind as 'body' | 'cid' | 'img']++;
      else if (origin !== reader.appOrigin && !request.startsWith('data:')) { tally.outside++; problems.push(`outside request: ${request}`); }
    }
    tally.upstream = reader.fetched().length;
    expect.soft(reader.fetched().toSorted()).toEqual(wanted.toSorted());
    expect.soft(navigations).toEqual([url]);
    expect.soft(problems).toEqual([]);
    await info.attach('tally', { body: JSON.stringify(tally), contentType: 'application/json' });
  });
}
