import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';
/** @typedef {import('vite').ViteDevServer} ViteDevServer */

const fixture = new URL('../../../../workers/mail-backend/test/fixtures/mail-http.ts', import.meta.url);
const { startMailHttpFixture } = await import(fixture.href);
let backend;
let contentHttp;

const sending = process.argv.includes('--sending');

async function releaseSend(backend, sendId, outcome) {
  const mail = backend.as('demo');
  const send = await mail.getSend(sendId);
  if (send.state === 'pending') await backend.advance(send.undoRemainingMs, 'all-mailboxes');
  if (outcome === 'sending') return mail.getSend(send.id);
  const { mailbox, workspace } = await mail.getSession();
  if (outcome === 'delayed') await backend.quota('setExhausted', true);
  if (outcome === 'partial') await backend.consumer('suppressNextResult', [1]);
  if (outcome === 'failed') await backend.consumer('scriptEmail', [{ result: 'reject', code: 'E_VALIDATION_ERROR' }]);
  try {
    await backend.consumer('consume', { kind: 'dispatch', ws: workspace.id, mb: mailbox.id, sendId: send.id });
    return mail.getSend(send.id);
  } finally {
    if (outcome === 'delayed') await backend.quota('setExhausted', false);
  }
}

async function sendFileLink(fixture) {
  const rlo = String.fromCodePoint(0x202e);
  const name = `<img src=x onerror="window.pwned=1">${rlo}fdp.exe`;
  const senderName = `<script>window.pwned=2</script>${rlo}Alex`;
  const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 7 + 3) & 0xff);
  const mail = fixture.as('demo');
  const { mailbox } = await mail.getSession();
  await fixture.activatePrimary(mailbox.primaryAddress);
  await fixture.directoryChange('INSERT OR REPLACE INTO mailbox_profiles (workspace_id, mailbox_id, display_name) VALUES (?, ?, ?)',
    'w1', mailbox.id, senderName);
  const upload = await mail.createLinkUpload({ name, size: bytes.byteLength }, { idempotencyKey: 'playwright-link-upload' });
  await mail.putLinkPart(upload.id, 1, { bytes: new Blob([bytes]) });
  await mail.completeLinkUpload(upload.id);
  const draft = await mail.createDraft({
    from: mailbox.primaryAddress, to: [{ email: 'friend@example.net' }], cc: [], bcc: [],
    subject: 'Files for you', body: 'Here are the files.',
    attachments: [{ kind: 'file_link', linkUploadId: upload.id, expiry: 30 }],
  }, { idempotencyKey: 'playwright-link-draft' });
  await mail.sendDraft(draft.id, { idempotencyKey: 'playwright-file-link', ifMatch: draft.revision });
  await fixture.advance(10_000, 'all-mailboxes');
  const [sent] = (await mail.listLinks({})).items;
  if (sent?.state !== 'live') throw new Error('The fixture file link did not go live.');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return { path: new URL(sent.url).pathname, name, senderName, senderEmail: mailbox.primaryAddress, size: bytes.byteLength,
    sha256: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') };
}

const scratch = await mkdtemp(join(tmpdir(), 'velmora-mail-e2e-'));
/** @type {ViteDevServer | undefined} */
let server;
/** @type {import('node:http').Server | undefined} */
let http;
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  http?.close();
  http?.closeAllConnections();
  contentHttp?.close();
  contentHttp?.closeAllConnections();
  try { await server?.close(); }
  finally {
    try { await backend?.close(); }
    finally { await rm(scratch, { recursive: true }); }
  }
}
process.once('disconnect', () => { void close(); });
function terminate() { void close().finally(() => { if (process.connected) process.disconnect?.(); }); }
process.once('SIGTERM', terminate);
process.once('SIGINT', terminate);
try {
  http = createHttpServer((req, res) => {
    void (async () => {
      if (req.method === 'POST' && backend &&
        (req.url === '/__fixture/deliver-second' || req.url === '/__fixture/deliver-same-subject')) {
        try {
          const second = req.url === '/__fixture/deliver-second';
          const to = second ? { name: 'Jordan Member', email: 'member@example.com' } : { name: 'Alex Morgan', email: 'hello@example.com' };
          const delivered = await backend.deliver({ from: { name: 'Mira Chen', email: 'mira@example.net' },
            to: [to], subject: 'Floor plan revisions', text: second ? 'Second mailbox.' : 'A separate floor plan.' }, second ? 'member' : 'demo');
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(delivered));
        } catch { res.writeHead(500).end(); }
        return;
      }
      if (req.method === 'POST' && req.url === '/__fixture/sign-in-new-admin' && process.argv.includes('--draft-uploads') && backend) {
        try {
          await backend.signInNewAdmin();
          res.writeHead(204).end();
        } catch { res.writeHead(500).end(); }
        return;
      }
      if (req.method === 'POST' && req.url === '/__fixture/release-send' && sending && backend) {
        try {
          const { id, outcome } = JSON.parse(await new Response(Readable.toWeb(req)).text());
          const send = await releaseSend(backend, id, outcome);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(send));
        } catch (cause) {
          res.writeHead(500).end(String(cause));
        }
        return;
      }
      if (req.method === 'POST' && req.url === '/__fixture/deliver-reply' && backend) {
        try {
          const { inReplyTo } = JSON.parse(await new Response(Readable.toWeb(req)).text());
          const delivered = await backend.deliver({ from: { name: 'Mira Chen', email: 'mira@example.net' },
            to: [{ name: 'Alex Morgan', email: 'hello@example.com' }], subject: 'Re: Floor plan revisions', text: 'One more change.', inReplyTo }, 'demo');
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(delivered));
        } catch (cause) {
          res.writeHead(500).end(String(cause));
        }
        return;
      }
      if (req.method === 'POST' && req.url === '/__fixture/release-upload' && process.argv.includes('--file-links') && backend) {
        try {
          const mail = backend.as('demo');
          const draft = (await mail.listDrafts({})).items.find(draft => draft.attachments.some(file => file.kind === 'file_link'));
          if (!draft) { res.writeHead(404).end(); return; }
          const send = await mail.sendDraft(draft.id, { idempotencyKey: 'playwright-uploaded-link', ifMatch: draft.revision });
          await backend.advance(10_000, 'all-mailboxes');
          const link = (await mail.listLinks({})).items.find(link => link.sendId === send.id);
          if (link?.state !== 'live') { res.writeHead(409).end(); return; }
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ path: new URL(link.url).pathname }));
        } catch { res.writeHead(500).end(); }
        return;
      }
      if (server) server.middlewares(req, res);
      else res.writeHead(503).end();
    })();
  }).listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Mail fixture app did not obtain a port.');
  const appOrigin = `http://127.0.0.1:${address.port}`;
  let realContent;
  const inlineCids = process.argv.includes('--inline-cids');
  if (process.argv.includes('--real-content')) {
    contentHttp = createHttpServer((req, res) => {
      void (async () => {
        try {
          if (inlineCids && req.url === '/__fixture/raw-reads') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(backend?.contentRawReads()));
            return;
          }
          const reply = await backend?.fetchContent?.(req.url, req.method);
          if (!reply) { res.writeHead(503).end(); return; }
          res.writeHead(reply.status, Object.fromEntries(reply.headers));
          if (reply.body) await pipeline(Readable.fromWeb(reply.body), res);
          else res.end();
        } catch { res.destroy(); }
      })();
    }).listen(0, '127.0.0.1');
    await once(contentHttp, 'listening');
    const addr = contentHttp.address();
    if (!addr || typeof addr === 'string') throw new Error('Content fixture did not obtain a port.');
    realContent = { appOrigin, contentOrigin: `http://localhost:${addr.port}` };
  }
  const fileLinks = realContent && process.argv.includes('--file-links') ? { hosts: [new URL(realContent.contentOrigin).host], uploads: true } : undefined;
  backend = await startMailHttpFixture({ demo: true, realContent, inlineCids, send: sending || !!fileLinks,
    draftsUploads: process.argv.includes('--draft-uploads'), fileLinks, drive: process.argv.includes('--drive') });
  if (sending) {
    const { mailbox } = await backend.as('demo').getSession();
    await backend.activatePrimary(mailbox.primaryAddress);
  }
  const fileLink = fileLinks ? await sendFileLink(backend) : undefined;
  process.env.MAIL_DEV_API_ORIGIN = backend.origin;
  process.env.MAIL_DEMO_CONTENT_ORIGIN = process.argv.includes('--plain') ? '' : backend.contentOrigin;

  server = await createServer({
    configFile: false,
    plugins: [
      {
        name: 'mail-fixture-cloudflare-bindings',
        resolveId(id) {
          if (id === 'cloudflare:workers') return '\0mail-fixture-cloudflare-bindings';
        },
        load(id) {
          if (id === '\0mail-fixture-cloudflare-bindings') return 'export const env = {}; export function waitUntil() {}';
        },
      },
      sveltekit({
        preprocess: vitePreprocess(),
        outDir: join(scratch, 'svelte-kit'),
        // SvelteKit writes outDir into node_modules/$app/tsconfig.json, which every parallel mail app shares and reads.
        // Keep the value `svelte-kit sync` writes, so that no start rewrites the file while another app reads it.
        typescript: {
          config: config => ({ ...config, compilerOptions: { ...config.compilerOptions, rootDirs: ['../..', '../../.svelte-kit/types'] } }),
        },
      }),
    ],
    cacheDir: join(scratch, 'vite'),
    server: {
      middlewareMode: true, hmr: false, ws: false,
      // The production check/build owns this directory. Its rewrites must not invalidate this SSR module graph.
      watch: { ignored: [fileURLToPath(new URL('../../.svelte-kit', import.meta.url)), '**/.svelte-kit/**'] },
    },
  });
  if (process.send) process.send({ appOrigin, contentOrigin: backend.contentOrigin, ...(fileLink && { fileLink }) });
  else console.info(appOrigin);
} catch (cause) {
  await close();
  throw cause;
}
