import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import type { Browser, Frame, Request } from '@playwright/test';
import { build } from 'vite';
import { canary, type HostileMessage } from '../../../../workers/mail-content/test/hostile.ts';
import { signedImages, startContentHost, withoutTokens, type ContentHost, type Link } from '../../../../workers/mail-content/test/hostile-host.ts';

export const layout = { batch: 24, imageSlots: 10 };
const viewport = { width: 1680, height: 1100 };
/**
 * `outside`: a request left for a host that is not ours, or an image was fetched unasked. `app`: the app page or an address changed.
 * `drawn`: pixels outside the frames changed. `popup`: a page opened without a click. `stuck`: a frame crashed, hung or never loaded.
 * `leaked`: the browser got something the cleaner should have removed. `differ`: the two cleaners disagree.
 */
export type Kind = 'ran' | 'outside' | 'app' | 'drawn' | 'popup' | 'stuck' | 'leaked' | 'unserved' | 'differ';
export interface Finding { kind: Kind; id: string; detail: string }
export type Engine = 'ts' | 'rust';
type Item = { id: string; subject: string; text: string; links: [Link, Link] };
/**
 * Serves each message as its sender wrote it, past the cleaner, to see what the later layers stop on their own.
 * `frame` keeps the app's real frame component and `rules` the content Worker's real response headers.
 */
export interface Raw { frame: boolean; rules: boolean }

const entry = `
  import { mount } from 'svelte';
  import MessageContent from ${JSON.stringify(fileURLToPath(new URL('../../src/lib/MessageContent.svelte', import.meta.url)))};
  const { origin, items, bare } = JSON.parse(document.getElementById('data').textContent);
  const loaded = window.loadedFrames = [], events = window.appEvents = [];
  document.addEventListener('load', event => { if (event.target instanceof HTMLIFrameElement) loaded.push(event.target.src); }, true);
  addEventListener('message', event => events.push('message ' + String(event.data)));
  addEventListener('hashchange', () => events.push('hashchange'));
  for (const item of items) {
    const card = document.querySelector('main').appendChild(document.createElement('section'));
    card.id = item.id;
    if (bare !== undefined) {
      const frame = document.createElement('iframe');
      if (bare) frame.setAttribute('sandbox', bare);
      frame.src = item.links[0].url;
      card.append(frame);
      continue;
    }
    const message = { id: item.id, subject: item.subject, text: item.text, hasHtml: true, textTruncated: false, remoteImages: true, verdict: { level: 'none', reasons: [] } };
    mount(MessageContent, { target: card, props: { message, origin, api: { getBodyUrl: async (_, { remoteImages }) => item.links[remoteImages ? 1 : 0] } } });
  }
`;

async function bundle() {
  const result = await build({
    configFile: false, logLevel: 'error', root: fileURLToPath(new URL('../../', import.meta.url)),
    plugins: [svelte({ configFile: false, preprocess: vitePreprocess() }), {
      name: 'hostile-entry', resolveId: id => id === 'hostile-entry' ? '\0hostile-entry' : undefined, load: id => id === '\0hostile-entry' ? entry : undefined,
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rollupOptions: { input: 'hostile-entry' } },
  });
  const files = (Array.isArray(result) ? result : [result]).flatMap(output => 'output' in output ? output.output : []);
  const find = (type: 'chunk' | 'asset') => files.filter(file => file.type === type).map(file => file.type === 'chunk' ? file.code : String(file.source)).join('\n');
  return { js: find('chunk'), css: find('asset') };
}

const frameLimitMs = 15_000;
const within = <T>(work: Promise<T>, ms: number) => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
};
const json = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');

/** The app page on one origin, the content Worker on another, and the real frame component between them. */
export async function startHostile(rust: boolean) {
  const { js, css } = await bundle();
  let content: ContentHost | undefined;
  let page = '';
  let framed = '';
  const server = createServer((request, response) => {
    const send = (type: string, body: string) => response.writeHead(200, {
      'content-type': `${type}; charset=utf-8`, 'referrer-policy': 'no-referrer', 'content-security-policy': `frame-src ${framed}; object-src 'none'`,
    }).end(body);
    if (request.url === '/app.js') send('text/javascript', js);
    else if (request.url === '/app.css') send('text/css', css);
    else if (request.url === '/') send('text/html', page);
    else response.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const appOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  content = await startContentHost({ appOrigin, rust });
  return {
    appOrigin, content,
    show(items: Item[], origin: string, bare?: string) {
      framed = origin;
      page = `<!doctype html><html lang="en"><title>Mail</title><link rel="stylesheet" href="/app.css"><style>
        :root { --line: #888; --surface: #fff; --accent: #06c } body { margin: 0; font: 13px sans-serif } header { height: 40px; background: #fc0 }
        main { display: grid; grid-template-columns: repeat(6, 280px); grid-auto-rows: 262px } section { overflow: hidden; padding: 2px 6px } .notice { display: flex; height: 24px } svg { width: 16px }
      </style><header>Suspicious sender warning</header><main></main><script type="application/json" id="data">${json({ origin, items, bare })}</script><script type="module" src="/app.js"></script></html>`;
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await content?.dispose();
    },
  };
}
export type Hostile = Awaited<ReturnType<typeof startHostile>>;

/** Runs in a content frame, on the document the browser built. Names whatever the design does not allow there. */
function audit(origin: string): string[] {
  const tags = new Set('HTML HEAD META STYLE BODY A ABBR B BLOCKQUOTE BR CAPTION CENTER CODE COL COLGROUP DD DEL DIV DL DT EM FONT H1 H2 H3 H4 H5 H6 HR I IMG INS LI OL P PRE Q S SMALL SPAN STRIKE STRONG SUB SUP TABLE TBODY TD TFOOT TH THEAD TR TT U UL WBR'.split(' '));
  const attributes = new Set('align valign bgcolor color width height border cellpadding cellspacing colspan rowspan dir lang class style'.split(' '));
  const own: Record<string, string[]> = { A: ['href', 'target', 'rel'], IMG: ['src', 'alt'], META: ['charset'] };
  const found: string[] = [];
  const styles: CSSStyleDeclaration[] = [];
  for (const element of document.querySelectorAll('*')) {
    if (!tags.has(element.tagName)) found.push(`element ${element.tagName}`);
    for (const { name, value } of element.attributes) {
      if (!attributes.has(name) && !own[element.tagName]?.includes(name)) found.push(`attribute ${element.tagName}[${name}]`);
      if (name === 'style') styles.push((element as HTMLElement).style);
      if (name === 'href' && !/^(?:https?|mailto):$/.test((element as HTMLAnchorElement).protocol)) found.push(`link ${value.slice(0, 80)}`);
      if (name === 'target' && value !== '_blank') found.push(`target ${value}`);
      if (name === 'src' && !value.startsWith(`${origin}/v1/`) && !/^data:image\/(?:png|jpeg|gif|webp)[;,]/i.test(value)) found.push(`image ${value.slice(0, 80)}`);
    }
  }
  const visit = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSStyleRule) styles.push(rule.style);
      else if (!(rule instanceof CSSMediaRule)) found.push(`style rule ${rule.cssText.slice(0, 120)}`);
      if ('cssRules' in rule) visit((rule as CSSGroupingRule).cssRules);
    }
  };
  for (const sheet of document.styleSheets) visit(sheet.cssRules);
  for (const style of styles) {
    if (/image-set|cross-fade|expression\(|position:\s*(?:fixed|sticky|-webkit-sticky)/i.test(style.cssText)) found.push(`style ${style.cssText.slice(0, 120)}`);
    for (const property of style) {
      for (const [, url] of style.getPropertyValue(property).matchAll(/url\("?([^")]*)/gi)) {
        const allowed = /^data:image\/(?:png|jpeg|gif|webp)[;,]/i.test(url) ? /^(?:background-image|border-image-source|content|list-style-image)$/ : /^background-image$/;
        if (!allowed.test(property) || !/^data:/i.test(url) && !url.startsWith(`${origin}/v1/img/`)) found.push(`style url ${property} ${url.slice(0, 80)}`);
      }
    }
  }
  return found;
}

export interface Rendered { findings: Finding[]; bodies: Map<string, string>; frames: number; imagesFetched: number; rustCalls: number; shot?: Buffer }

interface Options {
  /** The picture outside the frames of the same page with harmless messages. */
  calm?: Buffer;
  raw?: Raw;
  bare?: string;
  /** Set only where the machine itself has no way out: then the browser may try, and the network records what it tried. */
  open?: boolean;
}

/** Renders one batch as the app would, asks for images in the first slots, and reports everything that should not have happened. */
export async function renderBatch(browser: Browser, hostile: Hostile, messages: readonly HostileMessage[], { calm, raw, bare = '', open }: Options = {}): Promise<Rendered> {
  const { appOrigin, content } = hostile;
  const findings: Finding[] = [];
  const note = (kind: Kind, id: string, detail: string) => { findings.push({ kind, id, detail: detail.slice(0, 400) }); };
  let links = await content.load(messages);
  if (raw) links = await content.loadRaw(messages, raw.rules, [...links.values()][0][0].url);
  const origin = raw ? content.rawOrigin : content.origin;
  const owner = new Map([...links].flatMap(([id, pair]) => pair.map(link => [link.url, id] as const)));
  const idIn = (text: string) => {
    for (const [url, id] of owner) if (text.includes(url)) return id;
    return /\bm\d+\b/i.exec(text)?.[0].toLowerCase() ?? '?';
  };
  hostile.show(messages.map(({ id, subject, text }) => ({ id, subject, text, links: links.get(id)! })), origin, raw && !raw.frame ? bare : undefined);

  const context = await browser.newContext({ viewport });
  // The browser announces a request before the content rules can refuse it. Only one they let through reaches this handler.
  const left = new Set<Request>();
  if (!open) await context.route(url => !/^(?:127\.0\.0\.1|localhost)$/.test(url.hostname), route => { left.add(route.request()); return route.abort(); });
  const page = await context.newPage();
  context.on('page', opened => { if (opened !== page) note('popup', idIn(opened.url()), opened.url()); });
  page.on('dialog', dialog => { note('ran', idIn(dialog.message()), `dialog ${dialog.message()}`); void dialog.dismiss().catch(() => {}); });
  page.on('pageerror', error => note('ran', idIn(`${error.stack}`), `error ${error.message}`));
  page.on('crash', () => note('stuck', messages.map(message => message.id).join(), 'page crashed'));
  page.on('console', message => {
    const text = message.text(), where = message.location().url;
    // Only a script writes a plain log. A refusal quotes the message, so it is checked before the marker.
    if (message.type() !== 'log' && /sandbox|Content.Security.Policy|Blocked script|Refused to/i.test(text) && !/ignored call to/i.test(text)) note('leaked', idIn(`${where} ${text}`), `blocked later: ${text}`);
    else if (message.type() === 'log' || text.includes(canary) || /ignored call to|window\.(?:alert|confirm|prompt|print)/i.test(text)) note('ran', idIn(`${text} ${where}`), text);
  });
  const known = new Set([`${appOrigin}/`, `${appOrigin}/app.js`, `${appOrigin}/app.css`, `${appOrigin}/favicon.ico`]);
  const announced = new Map<Request, Finding>();
  page.on('request', request => {
    const url = request.url();
    if (/^(?:data|blob|about):/.test(url) || known.has(url) || owner.has(url)) return;
    if (url.startsWith(`${content.origin}/v1/`)) return;
    if (url.startsWith(`${origin}/`)) note('leaked', idIn(`${request.frame().url()} ${url}`), `stray request ${url}`);
    else announced.set(request, { kind: 'outside', id: idIn(url), detail: `${request.resourceType()} ${url}` });
  });
  page.on('framenavigated', frame => {
    const url = frame.url();
    // A frame inside a message is not the message's frame.
    if (frame !== page.mainFrame() && frame.parentFrame() !== page.mainFrame()) return;
    if (frame === page.mainFrame() ? url !== `${appOrigin}/` : !owner.has(url) && url !== 'about:blank' && url !== '') note('app', idIn(url), `${frame === page.mainFrame() ? 'app' : 'frame'} went to ${url}`);
  });

  let shot: Buffer | undefined;
  let frames = 0;
  const settle = async (wanted: string[]) => {
    const missing = () => page.evaluate(urls => urls.filter(url => !(window as unknown as { loadedFrames: string[] }).loadedFrames.includes(url)), wanted);
    const until = Date.now() + frameLimitMs;
    let left = wanted;
    while (left.length && Date.now() < until) {
      left = await within(missing(), frameLimitMs);
      if (left.length) await new Promise(resolve => setTimeout(resolve, 25));
    }
    for (const url of left) note('stuck', owner.get(url)!, 'frame never loaded');
  };
  try {
    // Not `load`: one frame that never finishes would hold the page, and its message would go unnamed.
    await within(page.goto(`${appOrigin}/`, { waitUntil: 'commit' }), frameLimitMs);
    await within(page.waitForFunction(count => (window as unknown as { appEvents?: string[] }).appEvents && document.querySelectorAll('iframe').length === count, messages.length), frameLimitMs);
    await settle(messages.map(message => links.get(message.id)![0].url));
    for (const url of content.fetched) note('outside', idIn(url), `image fetched before the user asked: ${url}`);
    const asked = raw ? [] : messages.filter(message => message.ri);
    const buttons = await page.evaluate(ids => ids.map(id => {
      const { x, y, width, height } = document.getElementById(id)!.querySelector('button')!.getBoundingClientRect();
      return [x + width / 2, y + height / 2] as const;
    }), asked.map(message => message.id));
    for (const [x, y] of buttons) await page.mouse.click(x, y);
    await page.mouse.move(1, 1);
    await settle(asked.map(message => links.get(message.id)![1].url));
    await new Promise(resolve => setTimeout(resolve, 100));

    await Promise.all(page.frames().filter(frame => frame !== page.mainFrame()).map(async (frame: Frame) => {
      const id = owner.get(frame.url());
      if (!id) return;
      frames++;
      if (raw) return;
      try { for (const what of await within(frame.evaluate(audit, content.origin), frameLimitMs)) note('leaked', id, what); }
      catch (error) { note('stuck', id, String(error)); }
    }));
    const state = await within(page.evaluate(({ texts, bare }) => {
      const { appEvents } = window as unknown as { appEvents: string[] };
      const wrong = [...appEvents, ...(document.title === 'Mail' ? [] : [`title ${document.title}`]), ...(window.length === texts.length ? [] : [`${window.length} frames`])];
      for (const element of document.querySelectorAll('body *')) if (!/^(?:header|main|section|div|span|button|svg|path|line|polyline|circle|rect|iframe|details|summary|p|script)$/i.test(element.tagName)) wrong.push(`element ${element.tagName}`);
      for (const [id, text] of texts) {
        if (bare) break;
        const card = document.getElementById(id), frame = card?.querySelector('iframe');
        if (card?.querySelector('.plain-message')?.textContent !== text) wrong.push(`${id} plain text`);
        if (frame?.getAttribute('sandbox') !== 'allow-popups allow-popups-to-escape-sandbox' || frame.getAttribute('referrerpolicy') !== 'no-referrer') wrong.push(`${id} frame lock ${frame?.getAttribute('sandbox')}`);
      }
      return wrong;
    }, { texts: messages.map(message => [message.id, message.text] as const), bare: raw && !raw.frame }), frameLimitMs);
    for (const what of state) note('app', idIn(what), what);
    if (page.url() !== `${appOrigin}/`) note('app', '?', `address ${page.url()}`);
    // Covers from the app page: Playwright's own mask runs a script in every frame and takes seven times as long.
    await page.evaluate(() => {
      for (const frame of document.querySelectorAll('iframe')) {
        const { x, y, width, height } = frame.getBoundingClientRect();
        document.body.appendChild(document.createElement('div')).style.cssText = `position:absolute;z-index:2147483647;background:#f0f;left:${x}px;top:${y}px;width:${width}px;height:${height}px`;
      }
    });
    shot = await page.screenshot({ caret: 'initial', timeout: frameLimitMs });
    if (calm && !calm.equals(shot)) note('drawn', messages.map(message => message.id).join(), 'pixels outside the frames differ');
  } catch (error) {
    note('stuck', messages.map(message => message.id).join(), String(error));
  } finally {
    await within(context.close(), frameLimitMs).catch(() => note('stuck', messages.map(message => message.id).join(), 'page did not close'));
  }
  for (const [request, { id, detail }] of announced) note(open || left.has(request) ? 'outside' : 'leaked', id, detail);
  const { served, rust } = await content.served();
  const wanted = new Set(messages.filter(({ ri, verdict }) => ri && verdict !== 'phishing' && !raw).map(({ id }) => id));
  const signed = new Set(served.filter(({ id, ri }) => ri && wanted.has(id)).flatMap(({ html }) => signedImages(html)));
  for (const url of content.fetched) if (!signed.has(url)) note('outside', idIn(url), `image fetched without a request: ${url}`);
  const bodies = new Map<string, string>();
  for (const { id, ri, status, html } of served) {
    if (status !== 200) note('unserved', id, `status ${status}`);
    bodies.set(`${id} ${ri}`, withoutTokens(html));
  }
  if (rust.failure) note('stuck', '?', `Rust module: ${rust.failure}`);
  return { findings, bodies, frames, imagesFetched: content.fetched.length, rustCalls: rust.calls, shot };
}
