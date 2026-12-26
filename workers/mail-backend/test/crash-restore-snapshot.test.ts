import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CrashLab, HOUR, MINUTE, type CrashSweepReport } from './fixtures/crash-lab.ts';
import { assertStopIntegrity, CRASH_CLOCK_START, makeMime, printReport, printTotals } from './fixtures/crash-helpers.ts';

let lab: CrashLab;
const reports: CrashSweepReport[] = [];

before(async () => {
  lab = new CrashLab();
  await lab.open();
  await lab.setClock(CRASH_CLOCK_START);
});

after(async () => {
  printTotals('restore-snapshot', reports);
  await lab?.close();
});

test('crash-restore: full restore across reset/fence/takeover/snapshot/deltas/deliveries stops after every write 1..N and double-crash', { timeout: 240_000 }, async (t) => {
  const report = await lab.runSweep({
    name: 'restore',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      const to = `alice@${domain}`;
      // Seed 1 snapshotted message (with attachment) + 1 delta update (star) + 1 post-backup delivery.
      await lab.ingestEmail(to, makeMime({ messageId: '<rest-1@example.test>', subject: 'Snapshotted Mail', attachment: { name: 'snap.txt', content: 'snap-bytes' } }));
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb);
      const b = lab.box(ws, mb);
      await b.forceSnapshotDue();
      await lab.advanceClock(HOUR);
      await lab.flushMailbox(ws, mb, 20);
      const list = await lab.mailApi(ws, `u-${id}`, 'GET', '/threads?view=inbox');
      const keep = (list.body as { items: Array<{ id: string }> }).items[0];
      await lab.mailApi(ws, `u-${id}`, 'POST', '/threads/update', { body: { ids: [keep.id], set: { starred: true } } });
      await lab.flushMailbox(ws, mb, 20);
      await lab.ingestEmail(to, makeMime({ messageId: '<rest-2@example.test>', subject: 'Post-Backup Delivery' }));
      await lab.settleDeliveries(ws);
      await b.wipeForRestore();
      return { ws, mb };
    },
    execute: async ({ ws, mb }) => {
      const b = lab.box(ws, mb);
      await b.restoreFromBackup(ws, mb);
      for (let i = 0; i < 20; i++) {
        if (lab.stopped) return;
        await b.runMailboxAlarm();
        if (lab.stopped) return;
        const info = await b.isSettled();
        if (info.lifecycleState === 'ready') break;
      }
    },
    recover: async ({ ws, mb }) => {
      const b = lab.box(ws, mb);
      const info = await b.isSettled();
      if (!info.lifecycleState || info.lifecycleState === 'init') {
        await b.restoreFromBackup(ws, mb);
      }
      // Advance clock so post-restore snapshot switch changes lastSnapshotAt cleanly.
      await lab.advanceClock(MINUTE);
      await lab.flushMailbox(ws, mb, 30);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: async ({ ws, mb }) => {
      const s = await lab.snapshotState(ws, mb);
      return {
        mailbox: s.mailbox,
        sweeper: s.sweeper,
        kofraObjectCount: s.storage.kofraObjectCount,
        r2ManifestPresent: s.storage.r2ManifestPresent,
        d1: s.d1,
      };
    },
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-snapshot: snapshot capture, upload, manifest switch, prune and R2 cleanup stop after every write 1..N', async (t) => {
  const report = await lab.runSweep({
    name: 'snapshot',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      const to = `alice@${domain}`;
      for (let i = 1; i <= 2; i++) {
        await lab.ingestEmail(to, makeMime({ messageId: `<snap-msg-${i}@example.test>`, subject: `Snapshot Msg ${i}` }));
      }
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb, 20);
      await lab.box(ws, mb).forceSnapshotDue();
      // Advance clock so lastSnapshotAt changes when the snapshot switches, ensuring baseline runs backupCleanup cleanly.
      await lab.advanceClock(HOUR);
      return { ws, mb };
    },
    execute: async ({ ws, mb }) => {
      const b = lab.box(ws, mb);
      for (let i = 0; i < 10; i++) {
        if (lab.stopped) return;
        await b.runMailboxAlarm();
        if (lab.stopped) return;
        const info = await b.isSettled();
        if (info.lifecycleState === 'ready' && !info.hasUpload && !info.hasCleanup) break;
      }
    },
    recover: async ({ ws, mb }) => {
      await lab.flushMailbox(ws, mb, 30);
    },
    snapshot: async ({ ws, mb }) => {
      const beforeRestore = await lab.snapshotState(ws, mb);
      // Also confirm the backup restores cleanly into an identical mailbox state!
      const prevMode = lab.mode;
      lab.mode = 'off';
      try {
        const b = lab.box(ws, mb);
        await b.wipeForRestore();
        await b.restoreFromBackup(ws, mb);
        await lab.flushMailbox(ws, mb, 25);
        const afterRestore = await lab.snapshotState(ws, mb);
        return {
          beforeRestore: beforeRestore.mailbox,
          afterRestore: afterRestore.mailbox,
          r2OrphanBackupCount: beforeRestore.storage.r2OrphanBackupCount,
          r2ManifestPresent: beforeRestore.storage.r2ManifestPresent,
          kofraObjectCount: beforeRestore.storage.kofraObjectCount,
          sweeper: beforeRestore.sweeper,
        };
      } finally {
        lab.mode = prevMode;
      }
    },
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  const baseSnap = await lab.snapshotState('ws-snapshot-base', 'mb-snapshot-base');
  assert.equal(baseSnap.storage.r2OrphanBackupCount, 0, 'Baseline snapshot must clean up superseded R2 backup objects');
  // Known #114 gap: crash after manifest switch (`UPDATE state SET flushed` / `markBackedUp`) before `cleanup()`
  // drops in-memory superseded keys and leaves exactly 1 orphan R2 backup object.
  // Allows fixed outcomes (0 counterexamples when #114 is integrated) and rejects any other point or field diff.
  const manifestPutIdx = report.baselineWrites.findIndex((w) => w.store === 'r2' && w.op === 'put' && w.detail.endsWith('/manifest.json')) + 1;
  const flushedIdx = report.baselineWrites.findIndex((w, i) => i + 1 > manifestPutIdx && w.store === 'do_sql' && w.detail.includes('UPDATE state SET flushed')) + 1;
  const markBackedUpIdx = report.baselineWrites.findIndex((w, i) => i + 1 > flushedIdx && w.store === 'd1' && w.detail.includes('UPDATE mailboxes SET backup_initialized')) + 1;
  assert.ok(manifestPutIdx >= 1 && flushedIdx > manifestPutIdx && markBackedUpIdx > flushedIdx,
    `Expected manifestPut/flushed/markBackedUp sequence in snapshot baseline, got ${manifestPutIdx}/${flushedIdx}/${markBackedUpIdx}`);
  const allowedPoints = new Set([`k=${flushedIdx}`, `k=${markBackedUpIdx}`]);
  const expectedOrphan = {
    ...(report.baselineState as Record<string, unknown>),
    r2OrphanBackupCount: 1,
  };
  for (const ce of report.counterexamples) {
    assert.equal(ce.kind, 'state_diff', `Non-state counterexample at ${ce.point}: ${ce.detail}`);
    const isExpectedPoint = allowedPoints.has(ce.point) || ce.point.startsWith(`k1=${manifestPutIdx},`);
    assert.ok(isExpectedPoint, `Unexpected snapshot counterexample point ${ce.point} [${JSON.stringify(ce.write)}]`);
    assert.deepEqual(ce.actualState, expectedOrphan, `Unexpected snapshot state diff at ${ce.point}: must differ only by r2OrphanBackupCount=1`);
  }
  if (report.counterexamples.length > 0) {
    console.log(`[crash-lab] snapshot reproduced ${report.counterexamples.length} real R2 backupCleanup counterexample(s)!`);
  }
});
