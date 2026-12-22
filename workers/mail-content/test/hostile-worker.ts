import { WorkerEntrypoint } from 'cloudflare:workers';
import { serveContent, type ContentEnv } from '../src/entry.ts';
import { rustStats } from '../src/rust-content.ts';

export { ContentMint } from '../src/entry.ts';

type MintEnv = ContentEnv & { MINT: { mintForWeb(purpose: 'body', claims: Record<string, unknown>): Promise<{ url: string; expiresAt: string }> } };
interface Stored { id: string; mb: string; rawKey: string; attachments: unknown[]; verdict: string }

const records = new Map<string, Stored>();
const served: { id: string; ri: boolean; status: number; html: string }[] = [];

export class ContentLookup extends WorkerEntrypoint {
  mailboxOwner(_: string, mb: string) { return `user-${mb}`; }
  messageRecord(_: string, mb: string, __: string, msg: string) {
    const found = records.get(msg);
    return found?.mb === mb ? { rawKey: found.rawKey, attachments: found.attachments, verdict: found.verdict } : null;
  }
}
export class CredentialEpoch extends WorkerEntrypoint {
  credentialEpoch() { return 1; }
}

export default {
  async fetch(request: Request, env: MintEnv, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/__store') {
      records.clear();
      served.length = 0;
      const messages = await request.json<Stored[]>();
      for (const message of messages) records.set(message.id, message);
      const link = (message: Stored, ri: boolean) => env.MINT.mintForWeb('body', { ws: 'w', mb: message.mb, msg: message.id, sub: `user-${message.mb}`, ep: 1, ri });
      return Response.json(await Promise.all(messages.map(async message => [await link(message, false), await link(message, true)])));
    }
    if (pathname === '/__served') return Response.json({ served, rust: rustStats });
    const response = await serveContent(request, env, undefined, ctx);
    const body = /^\/v1\/body\/[^.]+\.([^.]+)\./.exec(pathname);
    if (!body) return response;
    const claims = JSON.parse(atob(body[1].replaceAll('-', '+').replaceAll('_', '/'))) as { msg: string; ri: boolean };
    const html = await response.text();
    served.push({ id: claims.msg, ri: claims.ri, status: response.status, html });
    return new Response(html || null, response);
  },
};
