import type { SendState } from '@kofra/mail-contract';

export const sendStatusLabel: Record<SendState, string | undefined> = {
  pending: 'Sending',
  sending: 'Sending',
  delayed: 'Delayed',
  partial: 'Partly sent',
  failed: 'Failed',
  sent: undefined,
  cancelled: undefined,
};
