import type { Idempotent } from '@riaklo/mail-contract';

export function mailAction() {
  let attempt: { fingerprint: string; options: Idempotent } | undefined;
  return {
    options(input: unknown): Idempotent {
      const fingerprint = JSON.stringify(input);
      if (!attempt || attempt.fingerprint !== fingerprint) {
        attempt = { fingerprint, options: { idempotencyKey: crypto.randomUUID() } };
      }
      return attempt.options;
    },
    clear() { attempt = undefined; },
  };
}
