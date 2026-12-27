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
  assert.deepEqual(report.counterexamples, []);
});

test('crash-backup-cleanup: oweCleanup and multi-page cleanBackup (r2.delete, cursor put, cursor delete) stop after every write 1..N and double-crash', { timeout: 240_000 }, async (t) => {
  const report = await lab.runSweep({
    name: 'backup-cleanup',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      const to = `alice@${domain}`;
      await lab.ingestEmail(to, makeMime({ messageId: `<clean-1-${id}@example.test>`, subject: 'Cleanup Msg 1' }));
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb, 20);
      const doId = await lab.boxDoId(ws, mb);
      const orphanPrefix = `journal/${doId}/snapshots/00000000-0000-4000-8000-000000000000/`;
      const entries = Array.from({ length: 105 }, (_, i) => ({
        key: `${orphanPrefix}${String(i + 1).padStart(3, '0')}.json`,
        value: 'unused',
      }));
      entries.push({
        key: `journal/${doId}/deltas/00000000-0000-4000-8000-000000000000/0000000000000001-0000000000000001.json`,
        value: '[]',
      });
      const seedRes = await lab.dispatch('/__control/r2', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'putMany', entries }),
      });
      assert.equal(seedRes.status, 200);
      await lab.ingestEmail(to, makeMime({ messageId: `<clean-2-${id}@example.test>`, subject: 'Cleanup Msg 2' }));
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb, 20);
      await lab.box(ws, mb).forceSnapshotDue();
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
      const prevMode = lab.mode;
      lab.mode = 'off';
      try {
        const b = lab.box(ws, mb);
        const rawState = JSON.parse(await b.inspectState(ws)) as { backupCleanup: unknown };
        await b.wipeForRestore();
        await b.restoreFromBackup(ws, mb);
        await lab.flushMailbox(ws, mb, 25);
        const afterRestore = await lab.snapshotState(ws, mb);
        return {
          beforeRestore: beforeRestore.mailbox,
          afterRestore: afterRestore.mailbox,
          backupCleanup: rawState.backupCleanup,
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
  const kvPuts = report.baselineWrites.filter((w) => w.store === 'do_kv' && w.op === 'put' && w.detail.includes('backupCleanup'));
  const kvDeletes = report.baselineWrites.filter((w) => w.store === 'do_kv' && w.op === 'delete' && w.detail.includes('backupCleanup'));
  const r2Deletes = report.baselineWrites.filter((w) => w.store === 'r2' && w.op === 'delete');
  assert.ok(kvPuts.length >= 2, `Expected oweCleanup + multi-page cleanBackup cursor puts, got ${kvPuts.length}`);
  assert.ok(r2Deletes.length >= 2, `Expected multi-page cleanBackup R2 deletes, got ${r2Deletes.length}`);
  assert.ok(kvDeletes.length >= 1, `Expected final cleanBackup cursor delete, got ${kvDeletes.length}`);
  const base = report.baselineState as { r2OrphanBackupCount: number; backupCleanup: unknown };
  assert.equal(base.r2OrphanBackupCount, 0, 'Multi-page backup cleanup must leave 0 orphan R2 objects');
  assert.equal(base.backupCleanup, null, 'Completed backup cleanup must delete the backupCleanup KV cursor');
  assert.deepEqual(report.counterexamples, []);
});
