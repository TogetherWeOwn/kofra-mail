import assert from 'node:assert/strict';
import type { CrashSweepReport, NormalizedState } from './crash-lab.ts';
import { assertStopIntegrity } from './crash-helpers.ts';

/**
 * Validates `crash-send-external` against the exact three #115 crash points:
 *   1) authorizeDispatch SQLite commit (`do_sql`) -> exact +1 activeCharges only
 *   2) authorizeDispatch rearm (`do_alarm`)       -> exact +1 activeCharges only
 *   3) provider email.send() (`email:send`)       -> exact +1 activeCharges and +1 duplicate send only
 *
 * Allows fixed outcomes (`actual === base`, absent from counterexamples).
 * Fails on zero sends (lost outgoing mail), unexpected crash points, any mixed/additional
 * state difference, or any stop-integrity violation.
 */
export function validateExternalSendReport(report: CrashSweepReport): void {
  // Check lost outgoing mail first so a zero-send regression always surfaces immediately.
  for (const ce of report.counterexamples) {
    if (ce.kind === 'state_diff' && ce.actualState) {
      const actual = ce.actualState as NormalizedState;
      assert.ok(
        actual.email.sentCount >= 1,
        `Lost outgoing mail at ${ce.point} [${JSON.stringify(ce.write)}]: sentCount=${actual.email.sentCount} (expected >= 1)`,
      );
    }
  }
  assertStopIntegrity(report);
  const base = report.baselineState as NormalizedState;
  assert.equal(base.email.sentCount, 1, `send-external baseline must send exactly 1 email, got ${base.email.sentCount}`);
  assert.deepEqual(base.email.recipients, [['friend@example.net']], 'send-external baseline recipients mismatch');
  assert.equal(base.quota.activeCharges, 1, `send-external baseline must hold 1 quota charge, got ${base.quota.activeCharges}`);
  assert.deepEqual(
    base.mailbox.sends,
    [{ state: 'sent', reason: null, finishPending: 0, hasMessage: true }],
    'send-external baseline send row must finish sent with filed message',
  );

  const emailSendIdx = report.baselineWrites.findIndex((w) => w.store === 'email' && w.op === 'send') + 1;
  assert.ok(emailSendIdx >= 3, `Expected email:send write in baseline trace, found index ${emailSendIdx}`);
  const authCommitWrite = report.baselineWrites[emailSendIdx - 3];
  const authRearmWrite = report.baselineWrites[emailSendIdx - 2];
  assert.equal(
    authCommitWrite?.store,
    'do_sql',
    `Expected authorizeDispatch do_sql commit at k=${emailSendIdx - 2}, got ${JSON.stringify(authCommitWrite)}`,
  );
  assert.equal(
    authRearmWrite?.store,
    'do_alarm',
    `Expected authorizeDispatch do_alarm rearm at k=${emailSendIdx - 1}, got ${JSON.stringify(authRearmWrite)}`,
  );

  const authCommitPoint = `k=${emailSendIdx - 2}`;
  const authRearmPoint = `k=${emailSendIdx - 1}`;
  const emailSendPoint = `k=${emailSendIdx}`;

  const expectedQuotaDoubleCharge: NormalizedState = {
    ...base,
    quota: { ...base.quota, activeCharges: base.quota.activeCharges + 1 },
  };
  const expectedDuplicateSend: NormalizedState = {
    ...base,
    quota: { ...base.quota, activeCharges: base.quota.activeCharges + 1 },
    email: {
      sentCount: base.email.sentCount + 1,
      recipients: [...base.email.recipients, ...base.email.recipients],
    },
  };

  for (const ce of report.counterexamples) {
    assert.equal(ce.kind, 'state_diff', `Non-state counterexample at ${ce.point}: ${ce.detail}`);
    const actual = ce.actualState as NormalizedState | undefined;
    assert.ok(actual, `Missing actualState on counterexample at ${ce.point}`);
    assert.ok(
      actual.email.sentCount >= 1,
      `Lost outgoing mail at ${ce.point} [${JSON.stringify(ce.write)}]: sentCount=${actual.email.sentCount} (expected >= 1)`,
    );
    if (ce.point === authCommitPoint || ce.point === authRearmPoint) {
      assert.deepEqual(
        actual,
        expectedQuotaDoubleCharge,
        `Unexpected state difference at #115 authorizeDispatch point ${ce.point}: must match exact +1 quota charge only`,
      );
    } else if (ce.point === emailSendPoint) {
      assert.deepEqual(
        actual,
        expectedDuplicateSend,
        `Unexpected state difference at #115 email.send point ${ce.point}: must match exact +1 quota charge and +1 duplicate send only`,
      );
    } else {
      assert.fail(
        `Unexpected counterexample outside exact #115 points (${authCommitPoint}, ${authRearmPoint}, ${emailSendPoint}): ` +
          `${ce.point} [${JSON.stringify(ce.write)}] ${ce.detail}`,
      );
    }
  }
}
