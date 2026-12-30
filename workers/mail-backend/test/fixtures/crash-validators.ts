import assert from 'node:assert/strict';
import type { CrashSweepReport, NormalizedState } from './crash-lab.ts';
import { assertStopIntegrity } from './crash-helpers.ts';

export function validateExternalSendReport(report: CrashSweepReport) {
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

  assert.deepEqual(base.mailbox.sendRecipients, [{ kind: 'external', state: 'sent', reason: null }]);
  assert.equal(base.d1.sendResultsCount, 0);

  const provider = report.baselineWrites.findIndex(w => w.store === 'email' && w.op === 'send');
  assert.ok(provider >= 4, 'Expected email:send after quota confirmation and authorization');
  const writes = report.baselineWrites.slice(provider - 4, provider + 2);
  assert.deepEqual(
    writes.map(w => [w.store, w.op]),
    [['do_sql', 'tx'], ['do_sql', 'tx'], ['do_alarm', 'setAlarm'], ['do_sql', 'tx'], ['email', 'send'], ['do_sql', 'tx']],
    'Expected quota confirmation, preparation, alarm rearm, authorization, email.send and result commit',
  );
  const [confirm, prepare, rearm, handoff, send, result] = writes;
  assert.match(confirm.detail, /^quota:/);
  assert.equal(rearm.detail, 'mailbox');
  assert.match(handoff.detail, /^mailbox:/);
  const handoffPoint = `k=${handoff.n}`;
  const emailSendPoint = `k=${send.n}`;

  const expectedQuotaDoubleCharge: NormalizedState = {
    ...base,
    quota: { ...base.quota, activeCharges: base.quota.activeCharges + 1 },
  };
  const expectedDuplicateSend: NormalizedState = {
    ...expectedQuotaDoubleCharge,
    email: {
      sentCount: base.email.sentCount + 1,
      recipients: [...base.email.recipients, ...base.email.recipients],
    },
  };

  for (const ce of report.counterexamples) {
    assert.equal(ce.kind, 'state_diff', `Non-state counterexample at ${ce.point}: ${ce.detail}`);
    const actual = ce.actualState as NormalizedState | undefined;
    assert.ok(actual, `Missing actualState on counterexample at ${ce.point}`);
    if (ce.point === handoffPoint) {
      assert.deepEqual(ce.write, handoff);
      assert.deepEqual(
        actual,
        expectedQuotaDoubleCharge,
        `Unexpected state difference at #115 authorizeDispatch point ${ce.point}: must match exact +1 quota charge only`,
      );
    } else if (ce.point === emailSendPoint) {
      assert.deepEqual(ce.write, send);
      assert.deepEqual(
        actual,
        expectedDuplicateSend,
        `Unexpected state difference at #115 email.send point ${ce.point}: must match exact +1 quota charge and +1 duplicate send only`,
      );
    } else {
      assert.fail(
        `Unexpected counterexample outside exact #115 points (${handoffPoint}, ${emailSendPoint}): ` +
          `${ce.point} [${JSON.stringify(ce.write)}] ${ce.detail}`,
      );
    }
  }
  return { confirm, prepare, rearm, handoff, send, result };
}
