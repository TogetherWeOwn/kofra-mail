import type { Idempotent } from '@riaklo/mail-contract';

export type MailAttempt = { fingerprint: string; options: Idempotent };

export function mailAction(attempt?: MailAttempt) {
  return {
    options(input: unknown): Idempotent {
      const fingerprint = JSON.stringify(input);
      if (!attempt || attempt.fingerprint !== fingerprint) {
        attempt = { fingerprint, options: { idempotencyKey: crypto.randomUUID() } };
      }
      return attempt.options;
    },
    current() { return attempt; },
    clear() { attempt = undefined; },
  };
}
