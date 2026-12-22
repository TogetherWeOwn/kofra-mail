import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, type MiniflareOptions } from 'miniflare';
import type { HostileMessage } from './hostile.ts';

export type Link = { url: string; expiresAt: string };
export interface Served { id: string; ri: boolean; status: number; html: string }
const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const path = (name: string) => fileURLToPath(new NodeURL(name, import.meta.url));

/** The Worker is told its own origin before it listens, so its port is chosen here, below the ones the system hands out by itself. */
async function startOnFreePort(options: (origin: string) => MiniflareOptions) {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000), origin = `http://localhost:${port}`;
    const mf = new Miniflare({ ...options(origin), host: '127.0.0.1', port });
    try {
      await mf.ready;
      return { mf, origin };
    } catch (error) {
      // It cleans up, then throws the start failure again.
      await mf.dispose().catch(() => {});
      if ((error as { code?: string }).code !== 'ERR_ADDRESS_IN_USE') throw error;
    }
  }
}

/** The real content Worker over HTTP on loopback, with an in-memory object store and a scripted sender web server. */
export async function startContentHost({ appOrigin, rust }: { appOrigin: string; rust: boolean }) {
  const [compiled, wasm] = await Promise.all([
    build({
      entryPoints: [path('./hostile-worker.ts')], bundle: true, write: false, format: 'esm', target: 'es2024', external: ['cloudflare:workers'],
      plugins: [{ name: 'wasm-module', setup: b => b.onResolve({ filter: /\.wasm$/ }, () => ({ path: './riaklo_mail_content.wasm', external: true })) }],
    }),
    readFile(path('../src/rust/riaklo_mail_content.wasm')),
  ]);
  const store = new Map<string, Uint8Array<ArrayBuffer>>();
  const fetched: string[] = [];
  const { mf, origin } = await startOnFreePort(origin => ({
    handleStructuredLogs: () => {},
    workers: [{
      name: 'content', compatibilityDate: '2026-07-30', compatibilityFlags: ['enable_request_signal'],
      modules: [{ type: 'ESModule', path: 'worker.mjs', contents: compiled.outputFiles[0].text }, { type: 'CompiledWasm', path: 'riaklo_mail_content.wasm', contents: wasm }],
      bindings: {
        MAIL_CONTENT_ENABLED: 'on', ...(rust && { MAIL_RUST_CONTENT: 'on' }), CONTENT_LOCAL_LOOPBACK: 'on', CONTENT_ORIGIN: origin, MAIL_APP_ORIGIN: appOrigin,
        CONTENT_URL_KEYS: JSON.stringify({ current: 'k', keys: { k: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64') } }),
        CONTENT_S3_ENDPOINT: 'https://objects.example', CONTENT_S3_ACCESS_KEY_ID: 'fixture', CONTENT_S3_SECRET_ACCESS_KEY: 'fixture',
        CONTENT_WORKERS_DEV_DOMAIN: 'account-example.workers.dev', CONTENT_ACCOUNT_DOMAIN: 'account.example',
        CONTENT_ZONE: 'content.example', CONTENT_SUITE_DOMAIN: 'mail.example', CONTENT_STORAGE_DOMAIN: 'objects.example',
      },
      serviceBindings: {
        MAIL_LOOKUP: { name: 'content', entrypoint: 'ContentLookup' },
        ACCOUNT_EPOCH: { name: 'content', entrypoint: 'CredentialEpoch' },
        MINT: { name: 'content', entrypoint: 'ContentMint' },
      },
      outboundService(request: Request) {
        const url = new URL(request.url);
        if (url.origin === 'https://objects.example') {
          const bytes = store.get(url.pathname);
          return bytes ? new Response(bytes, { headers: { 'content-length': String(bytes.length) } }) : new Response(null, { status: 404 });
        }
        fetched.push(url.href);
        const redirect = /redirect-(own|loop)/.exec(url.pathname)?.[1];
        if (redirect) return new Response(null, { status: 302, headers: { location: redirect === 'own' ? `${appOrigin}/api/v1/session` : url.href } });
        if (/html-as|\.html/.test(url.pathname)) return new Response('<script>1</script>', { headers: { 'content-type': 'image/png' } });
        if (/svg/.test(url.pathname)) return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { 'content-type': 'image/svg+xml' } });
        return new Response(png, { headers: { 'content-type': 'image/png', 'set-cookie': 'sender=1' } });
      },
    }],
  }));
  const pages = new Map<string, string>();
  let rules: Record<string, string> = {};
  const rawServer = createServer((request, response) => {
    const html = pages.get(request.url ?? '');
    if (html === undefined) response.writeHead(404).end();
    else response.writeHead(200, { ...rules, 'content-type': 'text/html; charset=utf-8' }).end(html);
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => rawServer.once('listening', resolve));
  const rawOrigin = `http://localhost:${(rawServer.address() as AddressInfo).port}`;
  const post = async <T>(route: string, body: unknown) => {
    const response = await mf.dispatchFetch(`${origin}${route}`, { method: 'POST', body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
    return await response.json() as T;
  };
  return {
    origin, rawOrigin, fetched,
    /** Each message's markup as sent, with the headers the content Worker gave `bodyUrl`, or none. */
    async loadRaw(messages: readonly HostileMessage[], withRules: boolean, bodyUrl: string): Promise<Map<string, [Link, Link]>> {
      const { headers } = await fetch(bodyUrl);
      rules = withRules ? Object.fromEntries(['content-security-policy', 'referrer-policy', 'x-content-type-options', 'x-dns-prefetch-control'].map(name => [name, headers.get(name) ?? ''])) : {};
      pages.clear();
      return new Map(messages.map(({ id, html }) => {
        pages.set(`/raw/${id}`, `<!doctype html><meta charset="utf-8"><body>${html}`);
        const link = { url: `${rawOrigin}/raw/${id}`, expiresAt: new Date(Date.now() + 300_000).toISOString() };
        return [id, [link, link]];
      }));
    },
    async load(messages: readonly HostileMessage[]): Promise<Map<string, [Link, Link]>> {
      store.clear();
      fetched.length = 0;
      const links = await post<[Link, Link][]>('/__store', messages.map(({ id, raw, attachments, verdict }, i) => {
        const rawKey = `raw/${createHash('sha256').update(raw).digest('hex')}/01Z00000000000000000000000`;
        store.set(`/mail-w/${rawKey}`, raw);
        // The Worker reads one message at a time per mailbox, so each message has its own.
        return { id, mb: `b${i}`, rawKey, attachments, verdict };
      }));
      return new Map(messages.map((message, i) => [message.id, links[i]]));
    },
    served: () => post<{ served: Served[]; rust: { calls: number; failure?: string } }>('/__served', null),
    async dispose() {
      rawServer.closeAllConnections();
      rawServer.close();
      await mf.dispose();
    },
  };
}
export type ContentHost = Awaited<ReturnType<typeof startContentHost>>;

const signedUrl = /http:\/\/localhost:\d+\/v1\/(cid|img)\/[^.]+\.([^.]+)\.[\w-]+/g;
const claimsIn = (payload: string) => JSON.parse(Buffer.from(payload, 'base64url').toString()) as { part?: number; u?: string };

/** A served body with each signed URL replaced by what it was signed for, so two renders of one message compare equal. */
export const withoutTokens = (html: string) => html.replace(signedUrl, (_, purpose: string, payload: string) => {
  const claims = claimsIn(payload);
  return `${purpose}(${JSON.stringify(claims.part ?? claims.u)})`;
});

/** The remote images the Worker signed for in a served body, as a server sees them: without the fragment. */
export const signedImages = (html: string) => [...html.matchAll(signedUrl)].flatMap(([, , payload]) => claimsIn(payload).u ?? []).map(url => new URL(url).href.split('#')[0]);
