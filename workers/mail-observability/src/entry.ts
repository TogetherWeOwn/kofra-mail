import { WorkerEntrypoint } from 'cloudflare:workers';
import { safeMailObservation } from '../../../packages/mail-core/src/observability.ts';

export class MailObservability extends WorkerEntrypoint {
  record(value: unknown): void {
    const event = safeMailObservation(value);
    if (!event) return;
    this.ctx.tracing?.getActiveSpan()?.setAttributes(event);
    const entry = { code: 'mail_invocation', ...event };
    if (event.outcome === 'failed' || event.outcome === 'retry') console.error(entry);
    else console.info(entry);
  }
}

export default {
  fetch(): Response { return new Response(null, { status: 404 }); },
};
