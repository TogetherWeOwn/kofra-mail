import { dev } from '$app/env';
import { env as bindings } from 'cloudflare:workers';
import { separateContentOrigin } from '#lib/content-origin.ts';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  const configured = (bindings.MAIL_CONTENT_ENABLED === 'on' ? bindings.MAIL_CONTENT_ORIGIN : undefined)
    ?? (dev ? process.env.MAIL_DEMO_CONTENT_ORIGIN : undefined);
  const origin = separateContentOrigin(configured, event.url, dev || bindings.MAIL_LOCAL_API === 'on');
  event.locals.mailContentOrigin = origin;
  const response = await resolve(event);
  const headers = new Headers(response.headers);
  headers.set('referrer-policy', 'no-referrer');
  headers.append('content-security-policy', `frame-src ${origin ?? "'none'"}; object-src 'none'`);
  const outcome = { code: 'mail_web_request', route: event.route.id, status: response.status };
  if (response.status >= 500) console.error(outcome);
  else console.info(outcome);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

export const handleError: HandleServerError = ({ event, kind }) => {
  if (kind === 'unknown' || kind === 'validation') {
    console.error({ code: 'mail_web_error', route: event.route.id, kind });
  }
};
