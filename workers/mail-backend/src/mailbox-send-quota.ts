export type SendFence = { epoch: number; attempt: number };

export type QuotaScope = { workspaceId: string; mailboxId: string; sendId: string };

export type QuotaAnswer =
  | { status: 'ok'; day: string; dayEnd: number }
  | { status: 'exhausted'; resetAt: number }
  | { status: 'stale' };

export interface QuotaPort {
  reserve(scope: QuotaScope, fence: SendFence, recipients: number[], release: SendFence[], expiresAt: number): Promise<QuotaAnswer>;
  confirm(scope: QuotaScope, fence: SendFence, recipients: number[]): Promise<QuotaAnswer>;
  release(scope: QuotaScope, fences: SendFence[]): Promise<void>;
  resetAt(): Promise<number>;
}

export type SendQuotaBinding = { getByName(name: string): QuotaPort };
export const accountSendQuota = (binding: SendQuotaBinding): QuotaPort => binding.getByName('account');

export const fenceKey = ({ epoch, attempt }: SendFence) => `${epoch}:${attempt}`;
export const sameFence = (a: SendFence | null | undefined, b: SendFence | null | undefined) =>
  !!a && !!b && a.epoch === b.epoch && a.attempt === b.attempt;
export const fenceBefore = (a: SendFence, b: SendFence) => a.epoch < b.epoch || (a.epoch === b.epoch && a.attempt < b.attempt);
export const validFence = (value: unknown): value is SendFence => {
  const fence = value as Partial<SendFence> | null;
  return !!fence && typeof fence === 'object' && Number.isSafeInteger(fence.epoch) && fence.epoch! >= 0 &&
    Number.isSafeInteger(fence.attempt) && fence.attempt! >= 1;
};
