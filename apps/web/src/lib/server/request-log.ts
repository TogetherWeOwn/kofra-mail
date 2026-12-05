import { publishMailObservation, type MailObservationEnv } from '../../../../../packages/mail-core/src/observability.ts';

export function reportWebRequest(env: MailObservationEnv, waitUntil: (task: Promise<unknown>) => void,
  routeId: string | null, requestId: string, start: number, status: number, cfRay: string | null): void {
  const operation = routeId === '/' ? 'page' : routeId === '/api/v1/[...operation]' ? 'api' : 'unrouted';
  publishMailObservation({ waitUntil }, env, {
    source: 'kofra-mail-web', operation, requestId, status, cfRay: cfRay ?? undefined,
    durationMs: Math.max(0, Date.now() - start),
    outcome: status >= 500 ? 'failed' : status >= 400 ? 'rejected' : 'ok',
  });
}
