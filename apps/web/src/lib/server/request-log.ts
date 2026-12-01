import type { RequestEvent } from '@sveltejs/kit';
import type { HandleServerError } from '@sveltejs/kit/hooks';

type RequestLocation = Pick<RequestEvent, 'route' | 'url'>;
type RequestError = { event: RequestLocation; kind: Parameters<HandleServerError>[0]['kind'] };

function safeTarget({ route, url }: RequestLocation) {
  return { path: route.id, ...(url.search && { query: '[redacted]' }) };
}

export function logRequestOutcome(event: RequestLocation, status: number): void {
  const entry = { code: 'mail_web_request', ...safeTarget(event), status };
  if (status >= 500) console.error(entry);
  else console.info(entry);
}

export function logRequestError({ event, kind }: RequestError): void {
  if (kind === 'unknown' || kind === 'validation') {
    console.error({ code: 'mail_web_error', ...safeTarget(event), kind });
  }
}
