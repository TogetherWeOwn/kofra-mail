import { isDeliveryId, type DeliverySource, type Outbox } from './outbox.ts';

export type MailboxOutcome = 'indexed' | 'deferred' | 'rejected';

export type DeliveryPorts = {
  outbox: Pick<Outbox, 'get' | 'claim' | 'complete' | 'defer' | 'deferReset' | 'reject'>;
  index(workspaceId: string, mailboxId: string, deliveryId: string): Promise<MailboxOutcome>;
  release(workspaceId: string, rawKey: string, deliveryId: string, source: DeliverySource): Promise<void>;
  now(): number;
};

export type AlertEvent = { code: 'delivery_dlq' | 'delivery_failed' | 'delivery_stuck'; deliveryId?: string; occurrence?: number };
export type Alert = (event: AlertEvent) => Promise<void>;

export async function deliver(body: unknown, ports: DeliveryPorts, queueMessageId: string): Promise<void> {
  if (!isDeliveryId(body)) throw new Error('Invalid queue delivery id');
  const row = await ports.outbox.claim(body, ports.now(), queueMessageId);
  if (!row) {
    const completed = await ports.outbox.get(body);
    if (completed?.state === 'done') await ports.release(completed.workspaceId, completed.rawKey, completed.id, completed.source);
    return;
  }
  let outcome: MailboxOutcome;
  try {
    outcome = await ports.index(row.workspaceId, row.mailboxIds[0], row.id);
  } catch (error) {
    const now = ports.now();
    // Workerd marks an RPC interrupted by a Durable Object reset.
    if (row.source === 'inbound' && error instanceof Error && 'durableObjectReset' in error && error.durableObjectReset === true) {
      await ports.outbox.deferReset(row.id, row.lease, queueMessageId, now);
    } else {
      await ports.outbox.defer(row.id, row.lease, queueMessageId, now);
    }
    return;
  }
  if (outcome === 'deferred') {
    await ports.outbox.defer(row.id, row.lease, queueMessageId, ports.now());
  } else if (outcome === 'rejected') {
    await ports.outbox.reject(row.id, row.lease, queueMessageId, ports.now());
  } else if (await ports.outbox.complete(row.id, row.lease, ports.now(), queueMessageId)
    // Two copies of one queue message share its claim. The copy that finds the row done may be the only one left to release it.
    || (await ports.outbox.get(row.id))?.state === 'done') {
    await ports.release(row.workspaceId, row.rawKey, row.id, row.source);
  }
}

export async function dlq(body: unknown, record: Alert): Promise<void> {
  await record(isDeliveryId(body) ? { code: 'delivery_dlq', deliveryId: body } : { code: 'delivery_dlq' });
}
