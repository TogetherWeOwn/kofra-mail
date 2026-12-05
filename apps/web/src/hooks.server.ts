import { dev } from '$app/env';
import { env as bindings, waitUntil } from 'cloudflare:workers';
import { separateContentOrigin } from '#lib/content-origin.ts';
import { reportWebRequest } from '#lib/server/request-log.ts';
import type { Handle, HandleServerError } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  const start = Date.now();
  const requestId = crypto.randomUUID();
  event.locals.requestId = requestId;
  const configured = (bindings.MAIL_CONTENT_ENABLED === 'on' ? bindings.MAIL_CONTENT_ORIGIN : undefined)
    ?? (dev ? process.env.MAIL_DEMO_CONTENT_ORIGIN : undefined);
  const origin = separateContentOrigin(configured, event.url, dev || bindings.MAIL_LOCAL_API === 'on');
  event.locals.mailContentOrigin = origin;
  let status = 500;
  try {
    const response = await resolve(event);
    status = response.status;
    const headers = new Headers(response.headers);
    // The local API relay returns its own ID in both the header and problem body.
    if (!dev || !headers.has('x-request-id')) headers.set('x-request-id', requestId);
    headers.set('referrer-policy', 'no-referrer');
    headers.append('content-security-policy', `frame-src ${origin ?? "'none'"}; object-src 'none'`);
    return new Response(response.body, { status, statusText: response.statusText, headers });
  } finally {
    reportWebRequest(bindings, waitUntil, event.route.id, requestId, start, status, event.request.headers.get('cf-ray'));
  }
};

export const handleError: HandleServerError = ({ event }) => ({ requestId: event.locals.requestId });
