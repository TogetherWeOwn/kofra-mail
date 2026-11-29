import { dev } from '$app/env';
import { env as bindings } from 'cloudflare:workers';
import { separateContentOrigin } from '#lib/content-origin.ts';
import type { Handle } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  const configured = (bindings.MAIL_CONTENT_ENABLED === 'on' ? bindings.MAIL_CONTENT_ORIGIN : undefined)
    ?? (dev ? process.env.MAIL_DEMO_CONTENT_ORIGIN : undefined);
  const origin = separateContentOrigin(configured, event.url, dev || bindings.MAIL_LOCAL_API === 'on');
  event.locals.mailContentOrigin = origin;
  const response = await resolve(event);
  const headers = new Headers(response.headers);
  headers.set('referrer-policy', 'no-referrer');
  headers.append('content-security-policy', `frame-src ${origin ?? "'none'"}; object-src 'none'`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};
