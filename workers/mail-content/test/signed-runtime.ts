import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const compile = async (path: string) => (await build({
  entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, loader: { '.wasm': 'empty' }, write: false, format: 'esm', external: ['cloudflare:workers'],
})).outputFiles[0].text;

export async function createSignedRuntime({ appOrigin, contentOrigin, object, remote }: {
  appOrigin: string; contentOrigin: string;
  object: (key: string) => Uint8Array<ArrayBuffer> | undefined; remote: (url: string) => Uint8Array<ArrayBuffer>;
}) {
  const [content, account] = await Promise.all([compile('./content-worker-fixture.ts'), compile('./account-worker.ts')]);
  const shared = { compatibilityDate: '2026-07-30', modules: true } as const;
  const runtime = new Miniflare({ handleStructuredLogs() {}, workers: [{
    name: 'content', ...shared, compatibilityFlags: ['enable_request_signal'], script: content,
    bindings: {
      MAIL_CONTENT_ENABLED: 'on', CONTENT_LOCAL_LOOPBACK: 'on', CONTENT_ORIGIN: contentOrigin, MAIL_APP_ORIGIN: appOrigin,
      CONTENT_URL_KEYS: JSON.stringify({ current: 'browser', keys: { browser: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64') } }),
      CONTENT_S3_ENDPOINT: 'https://objects.example', CONTENT_S3_ACCESS_KEY_ID: crypto.randomUUID(), CONTENT_S3_SECRET_ACCESS_KEY: crypto.randomUUID(),
      CONTENT_ZONE: 'content.example', CONTENT_SUITE_DOMAIN: 'mail.example', CONTENT_ACCOUNT_DOMAIN: 'account.example',
      CONTENT_STORAGE_DOMAIN: 'objects.example', CONTENT_WORKERS_DEV_DOMAIN: 'account-example.workers.dev',
    },
    serviceBindings: {
      MAIL_LOOKUP: { name: 'content', entrypoint: 'ContentLookup' }, ACCOUNT_EPOCH: { name: 'account', entrypoint: 'CredentialEpoch' }, MINT: { name: 'content', entrypoint: 'ContentMint' },
    },
    outboundService(request: Request) {
      const url = new URL(request.url);
      if (url.origin !== 'https://objects.example') return new Response(remote(request.url), { headers: { 'content-type': 'image/png' } });
      const bytes = object(url.pathname.replace('/mail-alpha/', ''));
      return new Response(bytes ?? null, bytes ? { headers: { 'content-length': String(bytes.length) } } : { status: 404 });
    },
  }, { name: 'account', ...shared, script: account, bindings: { USERS: ['user-a'] } }] });
  const control = (path: string, body: unknown) => runtime.dispatchFetch(`${contentOrigin}/${path}`, { method: 'POST', body: JSON.stringify(body) });
  return {
    fetch: (path: string, method?: string) => runtime.dispatchFetch(`${contentOrigin}${path}`, { method }),
    record: (msg: string, rawKey: string, attachments: { part: number; objectKey: null }[], verdict: string) => control('__record', [`alpha/a/${msg}`, { rawKey, attachments, verdict }]),
    async bodyUrl(msg: string, ri: boolean) {
      const minted = await (await control('__mint', ['mintForWeb', 'body', { ws: 'alpha', mb: 'a', sub: 'user-a', msg, ep: 1, ri }])).json() as { value: unknown };
      return minted.value;
    },
    dispose: () => runtime.dispose(),
  };
}
