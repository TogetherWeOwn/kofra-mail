const operations = {
  'kofra-mail-web': ['page', 'api', 'unrouted'],
  'mail-backend': ['email', 'delivery', 'delivery_dlq', 'scheduled', 'unexpected_queue'],
  'mail-send': ['send', 'send_dlq', 'unexpected_queue'],
} as const;
const outcomes = ['ok', 'disabled', 'rejected', 'retry', 'failed'] as const;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const ray = /^([0-9a-f]{16})(?:-[A-Z]{3})?$/;

export type MailSource = keyof typeof operations;
type MailOperation = typeof operations[MailSource][number];
export type MailOutcome = typeof outcomes[number];
export type MailObservation = {
  source: MailSource;
  operation: MailOperation;
  requestId: string;
  durationMs: number;
  outcome: MailOutcome;
  status?: number;
  cfRay?: string;
  version?: string;
};
export type MailObservationEnv = {
  MAIL_OBSERVABILITY?: { record(event: MailObservation): Promise<void> };
  MAIL_VERSION?: { id: string };
};
type Background = { waitUntil(task: Promise<unknown>): void };

// Workers Logs attaches invocation metadata to application logs. Only the
// private RPC collector receives these fields. The mail Workers themselves
// have native collection disabled.
export function safeMailObservation(value: unknown): MailObservation | undefined {
  if (!value || typeof value !== 'object') return;
  const { source, operation, requestId, durationMs, outcome, status, cfRay, version } =
    value as Record<keyof MailObservation, unknown>;
  if (typeof source !== 'string' || !Object.hasOwn(operations, source)) return;
  const service = source as MailSource;
  if (!(operations[service] as readonly unknown[]).includes(operation) ||
      !outcomes.includes(outcome as MailOutcome) ||
      typeof requestId !== 'string' || !uuid.test(requestId) ||
      typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) return;
  const entry: MailObservation = {
    source: service, operation: operation as MailOperation, requestId, durationMs, outcome: outcome as MailOutcome,
  };
  if (typeof version === 'string' && uuid.test(version)) entry.version = version;
  if (service === 'kofra-mail-web') {
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) entry.status = status;
    const rayId = typeof cfRay === 'string' ? ray.exec(cfRay)?.[1] : undefined;
    if (rayId) entry.cfRay = rayId;
  }
  return entry;
}

export function publishMailObservation(ctx: Background | undefined, env: MailObservationEnv, event: MailObservation): void {
  if (!ctx || !env.MAIL_OBSERVABILITY) return;
  const entry = safeMailObservation({ ...event, version: env.MAIL_VERSION?.id });
  if (!entry) return;
  const collector = env.MAIL_OBSERVABILITY;
  // An unavailable collector has no effect on a response or queue settlement.
  ctx.waitUntil(Promise.resolve().then(() => collector.record(entry)).catch(() => {}));
}

export async function observeMailInvocation(ctx: Background | undefined, env: MailObservationEnv,
  source: MailSource, operation: MailOperation, run: () => Promise<MailOutcome>): Promise<void> {
  const start = Date.now();
  const requestId = crypto.randomUUID();
  let outcome: MailOutcome = 'failed';
  try {
    outcome = await run();
  } finally {
    publishMailObservation(ctx, env, { source, operation, requestId, durationMs: Math.max(0, Date.now() - start), outcome });
  }
}
