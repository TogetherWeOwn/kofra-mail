import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CrashLab, type CrashSweepReport, type NormalizedState } from './fixtures/crash-lab.ts';
import { assertStopIntegrity, CRASH_CLOCK_START, makeMime } from './fixtures/crash-helpers.ts';
import { validateExternalSendReport } from './fixtures/crash-validators.ts';

let lab: CrashLab;

before(async () => {
  lab = new CrashLab();
  await lab.open();
  await lab.setClock(CRASH_CLOCK_START);
});

after(async () => {
  await lab?.close();
});

test('runSweep fails when a shortened execute trace reaches an identical final snapshot (missed stop)', async () => {
  let trialNum = 0;
  const report = await lab.runSweep({
    name: 'neg-short-exec',
    doubleCrashPoints: [],
    setup: async (id) => {
      const run = trialNum++;
      await lab.db.prepare('INSERT OR REPLACE INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(`ws-${id}`, `drive:s1-${id}`, 'fp', '{}', lab.now - 1000).run();
      return { id, run };
    },
    execute: async ({ id, run }) => {
      // Base (run === 0) performs 2 durable writes; trials skip write #2 so k=2 never stops,
      // even though recover() produces an identical final snapshot.
      const r1 = await lab.dispatch('/sweep-drive-saves');
      if (r1.status === 599 || lab.stopped) return;
      if (run === 0) {
        await lab.db.prepare('INSERT OR REPLACE INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)')
          .bind(`ws-${id}`, `drive:s2-${id}`, 'fp', '{}', lab.now - 1000).run();
        await lab.dispatch('/sweep-drive-saves');
      }
    },
    recover: async ({ id }) => {
      await lab.db.prepare('DELETE FROM directory_api_keys WHERE workspace_id = ?').bind(`ws-${id}`).run();
    },
    snapshot: async () => ({ identical: true }),
  });

  assert.equal(report.baselineWrites.length, 2, 'baseline must record 2 writes');
  assert.equal(report.missedStops, 1, `expected missedStops === 1, got ${report.missedStops}`);
  assert.equal(report.singleCrashAttempted, 2);
  assert.equal(report.singleCrashStopped, 1);
  assert.equal(report.singleCrashPassed, 1);
  assert.ok(report.counterexamples.some((ce) => ce.kind === 'missed_stop' && ce.point === 'k=2'), 'must record missed_stop at k=2');
  assert.throws(() => assertStopIntegrity(report), /missedStops/);
});

test('runSweep fails when a shortened double-crash recovery trace reaches an identical final snapshot', async () => {
  let recoverCount = 0;
  const report = await lab.runSweep({
    name: 'neg-short-recover',
    doubleCrashPoints: [1],
    setup: async (id) => {
      await lab.db.prepare('INSERT OR REPLACE INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(`ws-${id}`, `drive:exec-${id}`, 'fp', '{}', lab.now - 1000).run();
      return { id };
    },
    execute: async () => {
      await lab.dispatch('/sweep-drive-saves');
    },
    recover: async ({ id }) => {
      recoverCount++;
      // dprobe (recoverCount === 3: after base=1, k1=2) executes 2 writes in recover;
      // the second double-crash trial skips the second write so k2=2 never stops!
      const isSecondDoubleStop = lab.mode === 'stop' && lab.stopAfter === 2;
      await lab.db.prepare('INSERT OR REPLACE INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(`ws-${id}`, `drive:rec1-${id}`, 'fp', '{}', lab.now - 1000).run();
      const r1 = await lab.dispatch('/sweep-drive-saves');
      if (r1.status === 599 || lab.stopped || isSecondDoubleStop) return;
      await lab.db.prepare('INSERT OR REPLACE INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(`ws-${id}`, `drive:rec2-${id}`, 'fp', '{}', lab.now - 1000).run();
      await lab.dispatch('/sweep-drive-saves');
    },
    snapshot: async () => ({ identical: true }),
  });

  assert.ok(report.doubleCrashAttempted >= 2, `expected >= 2 double crash trials, got ${report.doubleCrashAttempted}`);
  assert.ok(report.missedStops >= 1, `expected missedStops >= 1 on shortened recovery trace, got ${report.missedStops}`);
  assert.ok(report.doubleCrashStopped < report.doubleCrashAttempted, 'doubleCrashStopped must reflect missed stop 2');
  assert.throws(() => assertStopIntegrity(report), /missedStops/);
  assert.ok(recoverCount >= 4);
});

test('runSweep does not count an unrelated exception as a crash stop even with identical final snapshot', async () => {
  let trialNum = 0;
  const report = await lab.runSweep({
    name: 'neg-unrelated-exc',
    doubleCrashPoints: [],
    setup: async (id) => {
      await lab.db.prepare('INSERT OR REPLACE INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(`ws-${id}`, `drive:exc-${id}`, 'fp', '{}', lab.now - 1000).run();
      return { id, run: trialNum++ };
    },
    execute: async ({ run }) => {
      if (run > 0) {
        throw new Error('unrelated bug before durable write');
      }
      await lab.dispatch('/sweep-drive-saves');
    },
    recover: async ({ id }) => {
      await lab.db.prepare('DELETE FROM directory_api_keys WHERE workspace_id = ?').bind(`ws-${id}`).run();
    },
    snapshot: async () => ({ identical: true }),
  });

  assert.ok(report.unexpectedExceptions >= 1, `expected unexpectedExceptions >= 1, got ${report.unexpectedExceptions}`);
  assert.ok(report.missedStops >= 1, `expected missedStops >= 1, got ${report.missedStops}`);
  assert.equal(report.singleCrashStopped, 0);
  assert.equal(report.singleCrashPassed, 0);
  assert.ok(report.counterexamples.some((ce) => ce.kind === 'unexpected_exception'));
  assert.throws(() => assertStopIntegrity(report));
});

test('runSweep detects a write occurring after stop and fails stop integrity', async () => {
  const report = await lab.runSweep({
    name: 'neg-write-after-stop',
    doubleCrashPoints: [],
    setup: async (id) => {
      await lab.db.prepare('INSERT OR REPLACE INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(`ws-${id}`, `drive:after-${id}`, 'fp', '{}', lab.now - 1000).run();
      return { id };
    },
    execute: async () => {
      await lab.dispatch('/sweep-drive-saves');
      if (lab.stopped) {
        // Simulate a buggy store adapter recording a write after the gate already tripped.
        (lab as unknown as { recordWrite(s: string, o: string, d: string): boolean }).recordWrite('d1', 'run', 'leaked-post-stop-write');
      }
    },
    recover: async ({ id }) => {
      await lab.db.prepare('DELETE FROM directory_api_keys WHERE workspace_id = ?').bind(`ws-${id}`).run();
    },
    snapshot: async () => ({ identical: true }),
  });

  assert.equal(report.writesAfterStop, 1);
  assert.equal(report.startupWritesAfterStop, 0);
  assert.equal(report.singleCrashStopped, 0);
  assert.equal(report.singleCrashPassed, 0);
  assert.ok(report.counterexamples.some((ce) => ce.kind === 'write_after_stop'));
  assert.throws(() => assertStopIntegrity(report), /writesAfterStop/);
});

test('runSweep distinguishes unmonitored DO constructor startup alarm writes before reset from monitored post-stop writes', async () => {
  const report = await lab.runSweep({
    name: 'constructor-startup-alarm-distinction',
    doubleCrashPoints: [],
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      await lab.ingestEmail(`alice@${domain}`, makeMime({ messageId: `<ctor-${id}@example.test>`, subject: 'Startup alarm target' }));
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb);
      const list = await lab.mailApi(ws, `u-${id}`, 'GET', '/threads?view=inbox');
      const threadId = ((list.body as { items: Array<{ id: string }> }).items)[0].id;
      return { ws, mb, userId: `u-${id}`, threadId };
    },
    execute: async ({ ws, userId, threadId }) => {
      const r1 = await lab.mailApi(ws, userId, 'POST', '/threads/update', { body: { ids: [threadId], set: { starred: true } } });
      if (r1.crashed || lab.stopped) {
        // Trigger DO reconstruction before runSweep resets the gate: Mailbox.constructor runs
        // adoptArmedAlarm() -> ctx.storage.setAlarm while inConstructor is true, then runDoOp aborts
        // before any monitored write can run.
        await lab.mailApi(ws, userId, 'GET', '/threads?view=inbox');
      }
    },
    recover: async ({ ws, mb, userId, threadId }) => {
      await lab.flushMailbox(ws, mb, 30);
      await lab.mailApi(ws, userId, 'POST', '/threads/update', { body: { ids: [threadId], set: { starred: true } } });
      await lab.flushMailbox(ws, mb);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });

  assert.ok(report.baselineWrites.length >= 2, `expected >= 2 writes, got ${report.baselineWrites.length}`);
  assert.ok(
    report.startupWritesAfterStop >= 1,
    `expected >= 1 constructor startup alarm write before reset, got ${report.startupWritesAfterStop}`,
  );
  assert.ok(
    report.startupWritesAfterStopPoints.some(
      (p) => p.write.store === 'do_alarm' && p.write.op === 'setAlarm' && p.write.detail === 'mailbox:constructor',
    ),
    `expected mailbox:constructor do_alarm:setAlarm startup write, got ${JSON.stringify(report.startupWritesAfterStopPoints)}`,
  );
  assert.equal(report.writesAfterStop, 0, 'monitored writesAfterStop must stay 0');
  assert.doesNotThrow(() => assertStopIntegrity(report));
  assert.deepEqual(report.counterexamples, []);
});

function makeSyntheticExternalSendBase(): NormalizedState {
  return {
    mailbox: {
      lifecycleState: 'ready',
      messages: [{ subject: 'External send', flags: 0, auth: 'none', indexed: 1, labels: ['Sent'], rawReadable: true, attReadable: [] }],
      labels: ['Sent'],
      draftCount: 0,
      uploadCount: 0,
      sends: [{ state: 'sent', reason: null, finishPending: 0, hasMessage: true }],
      sendRecipients: [{ kind: 'external', state: 'sent', reason: null }],
      links: [],
      pendingReleases: 0,
      pendingConfirmations: 0,
      unusableCount: 0,
      flushed: true,
      linkRoutesCount: 0,
    },
    sweeper: { liveHolders: [{ holderKind: 'message', state: 'held' }], uncollectedGenerations: 0 },
    storage: { kofraObjectCount: 1, r2OrphanBackupCount: 0, r2ManifestPresent: true, linkS3ObjectCount: 0, linkS3OpenUploads: 0 },
    d1: {
      pendingDeliveries: 0,
      failedDeliveries: 0,
      sendResultsCount: 0,
      openHandoffs: 0,
      pendingHandoffReleases: 0,
      linkLocations: [],
      linkObjects: [],
      linkLiveBytes: 0,
      fileLinksCount: 0,
    },
    quota: { activeCharges: 1 },
    email: { sentCount: 1, recipients: [['friend@example.net']] },
  };
}

function makeExternalSendReport(counterexamples: CrashSweepReport['counterexamples']): CrashSweepReport {
  const base = makeSyntheticExternalSendBase();
  const baselineWrites = Array.from({ length: 40 }, (_, i) => {
    const n = i + 1;
    if (n === 35) return { n, store: 'do_sql', op: 'tx', detail: 'quota:confirm' };
    if (n === 36) return { n, store: 'do_sql', op: 'tx', detail: 'mailbox:INSERT INTO mailbox_send_stalls' };
    if (n === 37) return { n, store: 'do_alarm', op: 'setAlarm', detail: 'mailbox' };
    if (n === 38) return { n, store: 'do_sql', op: 'tx', detail: 'mailbox:UPDATE mailbox_sends' };
    if (n === 39) return { n, store: 'email', op: 'send', detail: 'provider-1' };
    return { n, store: 'do_sql', op: 'tx', detail: `step-${n}` };
  });
  return {
    operation: 'send-external',
    baselineWrites,
    baselineState: base,
    singleCrashAttempted: 40,
    singleCrashStopped: 40,
    singleCrashPassed: 40 - counterexamples.length,
    doubleCrashAttempted: 6,
    doubleCrashStopped: 6,
    doubleCrashPassed: 6,
    probeAttempted: 3,
    probeStopped: 3,
    missedStops: 0,
    writesAfterStop: 0,
    startupWritesAfterStop: 0,
    startupWritesAfterStopPoints: [],
    stopMismatches: 0,
    unexpectedExceptions: 0,
    counterexamples,
  };
}

test('validateExternalSendReport allows fixed outcomes and exact #115 outcomes, and rejects lost mail, unexpected points, and mixed diffs', () => {
  const base = makeSyntheticExternalSendBase();

  const writes = makeExternalSendReport([]).baselineWrites;
  const diff = (n: number, actualState: NormalizedState) => ({
    point: `k=${n}`, kind: 'state_diff' as const, write: writes[n - 1], detail: 'diff', expectedState: base, actualState,
  });
  const quotaOnly: NormalizedState = { ...base, quota: { activeCharges: 2 } };
  const dupSend: NormalizedState = {
    ...quotaOnly,
    email: { sentCount: 2, recipients: [['friend@example.net'], ['friend@example.net']] },
  };
  assert.doesNotThrow(() => validateExternalSendReport(makeExternalSendReport([])));
  assert.doesNotThrow(() => validateExternalSendReport(makeExternalSendReport([diff(38, quotaOnly), diff(39, dupSend)])));

  for (const k of [10, 36, 37, 40]) {
    assert.throws(() => validateExternalSendReport(makeExternalSendReport([diff(k, quotaOnly)])),
      /Unexpected counterexample outside exact #115 points/);
  }
  assert.throws(() => validateExternalSendReport(makeExternalSendReport([{ ...diff(1, dupSend), point: 'k1=1,k2=1' }])),
    /Unexpected counterexample outside exact #115 points/);

  const zeroSent = { ...base, email: { sentCount: 0, recipients: [] } };
  assert.throws(() => validateExternalSendReport(makeExternalSendReport([diff(39, zeroSent)])), /Lost outgoing mail/);
  const mixedDamage = { ...dupSend, mailbox: { ...dupSend.mailbox, pendingReleases: 1 } };
  assert.throws(() => validateExternalSendReport(makeExternalSendReport([diff(39, mixedDamage)])),
    /Unexpected state difference at #115 email\.send point/);
  assert.throws(() => validateExternalSendReport(makeExternalSendReport([diff(38, dupSend)])),
    /Unexpected state difference at #115 authorizeDispatch point/);
});
