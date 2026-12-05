import { WorkerEntrypoint } from 'cloudflare:workers';
import { attachmentDisposition } from '../../../contracts/mail-api/src/headers.ts';
import { sha256 } from '../../mail-backend/src/bytes.ts';
import rustContentModule from './rust/riaklo_mail_content.wasm';
import { serveImage } from './image-handler.ts';
import { linkHosts, serveFileLink, type FileLinkEnv, type FileLinkLookup } from './file-link.ts';
import { contentUrlKeys, type ContentUrlKeys } from './keys.ts';
import { MimeBusy } from './mime-budget.ts';
import { enableRustContent, installRustContent } from './rust-content.ts';
import { MailParseRefused } from '../../mail-backend/src/bounded-mime.ts';
import { checkedRecord, EXTERNAL_PART_BYTES, htmlInput, proveAttachment, readOnlyObjects,
  type AttachmentProof, type ContentStoreConfig, type MailMime } from './object-reader.ts';
import {
  checkRemoteImageUrl, contentSecurityHeaders, isInlineImagePart, remoteImageConfig, remoteImageMethodAllowed, type ContentOrigins,
} from './proxy.ts';
import { boundedPlainText, fillRefs, maxBodyHtmlBytes, sanitise, sanitisePlainText } from './sanitise.ts';
import { CONTENT_URL_SECONDS, isPurpose, mintForWeb, type ClaimsByPurpose, type Purpose, type WebPurpose } from './tokens.ts';
import { attachmentFor, createVerifier, EpochCache, mintFromBody, type MessageAttachment, type Verified } from './verify.ts';

// The compiled Rust module, called only while MAIL_RUST_CONTENT is 'on' (docs/rust-port-plan.md, slice 4).
installRustContent(rustContentModule);

export interface AccountEpochPort { credentialEpoch(sub: string): Promise<number | null> }
export interface MailLookupPort {
  mailboxOwner(ws: string, mb: string): Promise<string | null>;
  messageRecord(ws: string, mb: string, sub: string, msg: string): Promise<unknown>;
  /** A stored message this viewer refused to parse in bounded memory: one operator alert per message and reason. */
  reportViewRefusal?(ws: string, mb: string, sub: string, msg: string, reason: string): Promise<boolean>;
}
export type ContentEnv = ContentStoreConfig & Omit<FileLinkEnv, 'MAIL_LOOKUP'> & {
  MAIL_LOOKUP: MailLookupPort & Partial<FileLinkLookup>;
  ACCOUNT_EPOCH: AccountEpochPort;
  MAIL_CONTENT_ENABLED?: string;
  /** Only the exact value `on` runs the Rust content module; unset in every environment until a later production change. */
  MAIL_RUST_CONTENT?: string;
  CONTENT_LOCAL_LOOPBACK?: string;
  CONTENT_URL_KEYS?: string;
  CONTENT_ORIGIN?: string;
  MAIL_APP_ORIGIN?: string;
  CONTENT_ZONE?: string;
  CONTENT_SUITE_DOMAIN?: string;
  CONTENT_STORAGE_DOMAIN?: string;
  CONTENT_ACCOUNT_DOMAIN?: string;
  CONTENT_WORKERS_DEV_DOMAIN?: string;
};

const epochs = new EpochCache();
const encoder = new TextEncoder();
const urlFor = (origin: string, purpose: Purpose, token: string) => `${origin}/v1/${purpose}/${token}`;
const originsFor = (env: ContentEnv): ContentOrigins => ({
  contentOrigin: env.CONTENT_ORIGIN ?? '', appOrigin: env.MAIL_APP_ORIGIN ?? '', localLoopback: env.CONTENT_LOCAL_LOOPBACK === 'on',
});

function proxyConfig(env: ContentEnv, origins: ContentOrigins) {
  return remoteImageConfig({
    suiteDomain: env.CONTENT_SUITE_DOMAIN ?? '', contentDomain: env.CONTENT_ZONE ?? '',
    storageDomains: [env.CONTENT_STORAGE_DOMAIN ?? '', URL.parse(env.CONTENT_S3_ENDPOINT ?? '')?.hostname ?? ''],
    accountDomains: [env.CONTENT_ACCOUNT_DOMAIN ?? '', ...[origins.appOrigin, origins.contentOrigin].flatMap(origin => {
      const url = new URL(origin);
      return url.protocol === 'https:' ? [url.hostname] : []; // The proxy rejects loopback unconditionally.
    })],
    workersDevSubdomain: env.CONTENT_WORKERS_DEV_DOMAIN ?? '',
  });
}

type WebClaims<P extends WebPurpose> = Omit<ClaimsByPurpose[P], 'v' | 'iat' | 'exp'>;

/** A named service binding only. The default HTTP entrypoint has no mint route. */
export class ContentMint extends WorkerEntrypoint<ContentEnv> {
  async mintForWeb<P extends WebPurpose>(purpose: P, claims: WebClaims<P>) {
    if (this.env.MAIL_CONTENT_ENABLED !== 'on') throw new Error('mail content is disabled');
    enableRustContent(this.env.MAIL_RUST_CONTENT);
    const origins = originsFor(this.env);
    contentSecurityHeaders(origins); // Validate trusted origins before signing.
    const keys = await contentUrlKeys(this.env.CONTENT_URL_KEYS ?? '');
    const now = Date.now() / 1000;
    const token = await mintForWeb(keys, purpose, claims, now);
    return { url: urlFor(origins.contentOrigin, purpose, token), expiresAt: new Date((Math.floor(now) + CONTENT_URL_SECONDS) * 1000).toISOString() };
  }
}

function mimePart<T>(parts: readonly T[], part: number): T | undefined {
  // The index replaces slot 512 with an overflow summary, including in legacy
  // rows without display metadata. It never denotes an actual MIME part.
  return parts.length > 512 && part >= 512 ? undefined : parts[part - 1];
}

type VerifiedMailbox = Exclude<Verified, { purpose: 'img' }>;
type Served = { response: Response; bytes: number };

async function serveMailbox(verified: VerifiedMailbox, env: ContentEnv, keys: ContentUrlKeys,
    origins: ContentOrigins, headers: Headers, now: number, signal: AbortSignal,
    ctx?: Pick<ExecutionContext, 'waitUntil'>): Promise<Served | null> {
  const { claims, message, purpose } = verified;
  const entry = purpose !== 'body' ? attachmentFor(message, verified.claims.part) : undefined;
  if (purpose !== 'body' && !entry) return null;
  const objects = readOnlyObjects(env, claims.ws, signal, ctx && (work => ctx.waitUntil(work)));
  let prepared: Awaited<ReturnType<typeof prepareMailbox>>;
  try {
    prepared = await objects.withMime(message.rawKey, claims.sub, purpose,
      mail => prepareMailbox(verified, entry, mail, env, keys, origins, headers, now));
  } catch (error) {
    if (error instanceof MailParseRefused && env.MAIL_LOOKUP.reportViewRefusal) {
      // Closed like any other failure; the operator alert goes through mail-backend's alert outbox.
      const report = env.MAIL_LOOKUP.reportViewRefusal(claims.ws, claims.mb, claims.sub, claims.msg, error.reason)
        .then(() => {}, () => { console.error(JSON.stringify({ code: 'mail_view_refusal_unreported' })); });
      if (ctx) ctx.waitUntil(report); else await report;
    }
    throw error;
  }
  if (!prepared) return null;
  if (prepared instanceof Uint8Array) return { response: new Response(prepared, { headers }), bytes: prepared.byteLength };
  // The parsed mail and its reservation are gone before opening a transfer.
  const stream = await objects.attachment(prepared);
  const output = new FixedLengthStream(prepared.size);
  void stream.pipeTo(output.writable).catch(() => {});
  return { response: new Response(output.readable, { headers }), bytes: prepared.size };
}

async function prepareMailbox(verified: VerifiedMailbox, entry: MessageAttachment | undefined, mime: MailMime,
    env: ContentEnv, keys: ContentUrlKeys, origins: ContentOrigins, headers: Headers, now: number): Promise<Uint8Array | AttachmentProof | null> {
  const { message, purpose } = verified;
  if (purpose === 'body') {
    // The parsed templates are empty exactly when the text and HTML are.
    const output = mime.parsed.html ? await sanitise(htmlInput(mime.html), { ri: verified.claims.ri, verdict: message.verdict }) : null;
    let body: string | null = null;
    if (output && !output.unsafe) {
      const cidParts = new Map<string, number | null>();
      for (const { part } of message.attachments) {
        const contentId = mimePart(mime.parsed.attachments, part)?.contentId?.trim().replace(/^<(.*)>$/, '$1');
        if (contentId) cidParts.set(contentId, cidParts.has(contentId) ? null : part);
      }
      const config = proxyConfig(env, origins);
      body = await fillRefs(output, async ref => {
        if (ref.kind === 'cid') {
          const part = cidParts.get(ref.contentId);
          return part ? urlFor(origins.contentOrigin, 'cid', await mintFromBody(keys, verified, { purpose: 'cid', part }, now)) : null;
        }
        if (!checkRemoteImageUrl(ref.url, config).ok) return null;
        return urlFor(origins.contentOrigin, 'img', await mintFromBody(keys, verified, { purpose: 'img', u: ref.url }, now));
      }, maxBodyHtmlBytes);
    }
    body ??= (mime.parsed.text && boundedPlainText(mime.text.whole ?? mime.text.chunks(), maxBodyHtmlBytes)) ||
      sanitisePlainText('This message cannot be displayed.').html;
    headers.set('content-type', 'text/html; charset=utf-8');
    return encoder.encode(body);
  }
  if (!entry) return null;
  const attachment = mimePart(mime.parsed.attachments, entry.part);
  if (!attachment) return null;
  // The part is decoded from the raw message as it is read, never whole.
  const part = mime.parts[entry.part - 1];
  if (purpose === 'cid') {
    const type = attachment.mimeType.toLowerCase();
    if (!isInlineImagePart(type, part)) return null;
    headers.set('content-type', type);
    headers.set('content-disposition', 'inline');
  } else {
    headers.set('content-type', 'application/octet-stream');
    headers.set('content-disposition', attachmentDisposition(attachment.filename ?? ''));
  }
  if (part.size < EXTERNAL_PART_BYTES) return part.head(part.size);
  return entry.objectKey ? proveAttachment(entry.objectKey, part) : null;
}

interface Runtime { now: () => number }
const runtime: Runtime = { now: Date.now };
const pathPattern = /^\/v1\/(body|cid|att|img)\/([^/]{1,4173})$/;

async function handleContent(request: Request, env: ContentEnv, io: Runtime,
    ctx?: Pick<ExecutionContext, 'waitUntil'>): Promise<Response> {
  const origins = originsFor(env);
  let headers: Headers;
  try { headers = contentSecurityHeaders(origins); }
  catch {
    headers = contentSecurityHeaders({ contentOrigin: 'https://content.example', appOrigin: 'https://mail.example' });
    headers.set('content-security-policy', "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox");
    return new Response(null, { status: 404, headers });
  }
  const url = new URL(request.url);
  const match = pathPattern.exec(url.pathname);
  if (!match || !isPurpose(match[1]) || url.origin !== origins.contentOrigin || env.MAIL_CONTENT_ENABLED !== 'on') {
    return new Response(null, { status: 404, headers });
  }
  const purpose = match[1], token = match[2];
  const tokenHash = (await sha256(new Uint8Array(encoder.encode(token)))).slice(0, 8);
  let result: { response: Response; bytes: number } | null = null;
  if (purpose === 'img' && !remoteImageMethodAllowed(request.method)) {
    headers.set('allow', 'GET');
    result = { response: new Response(null, { status: 405, headers }), bytes: 0 };
  } else if (request.method === 'GET') {
    try {
      const now = io.now() / 1000;
      const keys = await contentUrlKeys(env.CONTENT_URL_KEYS ?? '');
      const verifier = createVerifier({ keys, epochs, ports: {
        credentialEpoch: sub => env.ACCOUNT_EPOCH.credentialEpoch(sub),
        mailboxOwner: (ws, mb) => env.MAIL_LOOKUP.mailboxOwner(ws, mb),
        message: async (ws, mb, msg, sub) => checkedRecord(await env.MAIL_LOOKUP.messageRecord(ws, mb, sub, msg)),
      } });
      const verified = await verifier.verify(purpose, token, now);
      if (verified.ok) {
        result = verified.purpose === 'img'
          ? await serveImage(verified.claims.u, origins, proxyConfig(env, origins), request.signal)
          : await serveMailbox(verified, env, keys, origins, headers, now, request.signal, ctx);
      }
    } catch (error) {
      if (error instanceof MimeBusy) {
        headers.set('retry-after', '1');
        result = { response: new Response(null, { status: 503, headers }), bytes: 0 };
      }
      // Other failures are closed; do not expose errors from ports, parsers or keys.
    }
  }
  const status = result?.response.status ?? 404;
  console.log(JSON.stringify({ purpose, status, bytes: result?.bytes ?? 0, token: tokenHash }));
  return result?.response ?? new Response(null, { status, headers: contentSecurityHeaders(origins) });
}

// A link host serves only /f/ (M3-13); a host that is also the content origin (local tests only) serves both by path.
function linkRequest(request: Request, env: ContentEnv): boolean {
  const url = new URL(request.url);
  if (!linkHosts(env.LINK_HOSTS).includes(url.host.toLowerCase())) return false;
  return url.pathname.startsWith('/f/') || url.origin !== (env.CONTENT_ORIGIN ?? '');
}

export async function serveContent(request: Request, env: ContentEnv, io: Runtime = runtime,
    ctx?: Pick<ExecutionContext, 'waitUntil'>): Promise<Response> {
  enableRustContent(env.MAIL_RUST_CONTENT);
  const response = linkRequest(request, env) ? await serveFileLink(request, env) : await handleContent(request, env, io, ctx);
  response.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  return response;
}

export default {
  fetch: (request: Request, env: ContentEnv, ctx: ExecutionContext) => serveContent(request, env, runtime, ctx),
};
