import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  CrashLab,
  DAY,
  DEPLOYMENT_LINK_LOC,
  HOUR,
  LINK_KEK_V2,
  LINK_READ,
  LINK_READ_2,
  LINK_WRITE,
  LINK_WRITE_2,
  MINUTE,
  WORKSPACE_LINK_LOC,
  type CrashSweepReport,
} from './fixtures/crash-lab.ts';
import { assertStopIntegrity, CRASH_CLOCK_START, makeMime, printReport, printTotals } from './fixtures/crash-helpers.ts';

let lab: CrashLab;
const reports: CrashSweepReport[] = [];

before(async () => {
  lab = new CrashLab();
  await lab.open();
  await lab.setClock(CRASH_CLOCK_START);
});

after(async () => {
  printTotals('links-sweeper', reports);
  await lab?.close();
});

test('crash-sweeper-outbox: Sweeper 2-pass sweep, reviewDeliveries, Outbox redrive and drive-save sweep stop after every write 1..N', async () => {
  const report = await lab.runSweep({
    name: 'sweeper-outbox',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      await lab.ingestEmail(`alice@${domain}`, makeMime({ messageId: '<sw-msg@example.test>', subject: 'Sweep Me' }));
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb);
      const list = await lab.mailApi(ws, `u-${id}`, 'GET', '/threads?view=inbox');
      const threadId = (list.body as { items: Array<{ id: string }> }).items[0].id;
      await lab.mailApi(ws, `u-${id}`, 'POST', '/threads/update', { body: { ids: [threadId], set: { folder: 'trash' } } });
      await lab.box(ws, mb).emptyTrashOp(ws, mb);
      await lab.flushMailbox(ws, mb);
      await lab.db.prepare('INSERT OR REPLACE INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(ws, `drive:test-${id}`, 'fp-test', '{}', lab.now - MINUTE).run();
      await lab.advanceClock(36 * DAY);
      return { ws, mb };
    },
    execute: async ({ ws }) => {
      await lab.sweeper(ws).runSweeperAlarm();
      await lab.advanceClock(2 * DAY);
      await lab.sweeper(ws).runSweeperAlarm();
      await lab.dispatch('/sweep-drive-saves');
    },
    recover: async ({ ws }) => {
      await lab.runFullRetentionSweep(ws);
      await lab.dispatch('/sweep-drive-saves');
    },
    snapshot: async ({ ws, mb }) => {
      const s = await lab.snapshotState(ws, mb);
      const driveLeft = (await lab.db.prepare("SELECT count(*) AS n FROM directory_api_keys WHERE workspace_id = ? AND key GLOB 'drive:*'").bind(ws).first<{ n: number }>())?.n ?? 0;
      return { ...s, driveLeft };
    },
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-link-storage-locations: LinkStorageStore create, rotate, rewrap and delete stop after every write 1..N', async () => {
  const report = await lab.runSweep({
    name: 'link-storage-locations',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const locId = `loc${id.replace(/[^a-z0-9]/g, '').slice(0, 23).padEnd(23, 'a')}`;
      await lab.db.prepare('DELETE FROM link_location_fingerprints').run();
      return { ws, locId };
    },
    execute: async ({ ws, locId }) => {
      const post = (body: Record<string, unknown>) =>
        lab.dispatch('/link-store', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const r1 = await post({ op: 'create', ws, locationId: locId, fields: WORKSPACE_LINK_LOC, read: LINK_READ, write: LINK_WRITE });
      if (r1.status === 599) return;
      const r2 = await post({ op: 'rotate', ws, locationId: locId, read: LINK_READ_2, write: LINK_WRITE_2 });
      if (r2.status === 599) return;
      const r3 = await post({ op: 'rewrap', ws, kekJson: LINK_KEK_V2 });
      if (r3.status === 599) return;
      await post({ op: 'delete', ws, locationId: locId, inUse: false });
    },
    recover: async ({ ws, locId }) => {
      await lab.advanceClock(2 * MINUTE);
      await lab.dispatch('/link-store', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'delete', ws, locationId: locId, inUse: false }),
      });
    },
    snapshot: async ({ ws }) => {
      const locs = (await lab.db.prepare('SELECT location_id, state, current FROM link_storage_locations WHERE workspace_id = ? ORDER BY location_id').bind(ws).all()).results;
      return { locs };
    },
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-link-storage-uploads-sweep: link upload create/part/complete/delete and link-sweep stop after every write 1..N', async () => {
  const payload = Buffer.alloc(128, 0x42);
  const report = await lab.runSweep({
    name: 'link-storage-uploads-sweep',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      // Clear global deployment fingerprint cache so every trial runs the identical first-use INSERT path.
      await lab.db.prepare('DELETE FROM link_location_fingerprints').run();
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      return { ws, mb, userId: `u-${id}`, id };
    },
    execute: async ({ ws, userId, id }) => {
      const created = await lab.mailApi(ws, userId, 'POST', '/link-uploads', {
        idempotencyKey: `lu-${id}`,
        body: { name: 'file.bin', size: payload.byteLength },
      });
      if (created.crashed || created.status !== 201) return;
      const up = created.body as { id: string };
      const part = await lab.mailApi(ws, userId, 'PUT', `/link-uploads/${up.id}/parts/1`, {
        rawBody: payload,
        contentType: 'application/octet-stream',
      });
      if (part.crashed || part.status !== 204) return;
      const done = await lab.mailApi(ws, userId, 'POST', `/link-uploads/${up.id}/complete`);
      if (done.crashed || done.status !== 200) return;
      const del = await lab.mailApi(ws, userId, 'DELETE', `/link-uploads/${up.id}`);
      if (del.crashed) return;
      await lab.dispatch('/sweep-links');
    },
    recover: async ({ ws, mb, userId, id }) => {
      await lab.advanceClock(6 * MINUTE);
      const created = await lab.mailApi(ws, userId, 'POST', '/link-uploads', {
        idempotencyKey: `lu-${id}`,
        body: { name: 'file.bin', size: payload.byteLength },
      });
      const upId = (created.body as { id?: string } | null)?.id;
      if (upId) {
        await lab.mailApi(ws, userId, 'DELETE', `/link-uploads/${upId}`);
      }
      await lab.advanceClock(9 * DAY);
      for (let i = 0; i < 4; i++) {
        await lab.dispatch('/sweep-links');
        await lab.advanceClock(10 * MINUTE);
      }
      // Advance past deleted-tombstone retention (max(idem_expires, now + 1d)) so deleted tombstones prune identically to baseline.
      await lab.advanceClock(2 * DAY);
      await lab.dispatch('/sweep-links');
      await lab.flushMailbox(ws, mb);
    },
    snapshot: async ({ ws, mb }) => {
      const s = await lab.snapshotState(ws, mb);
      return {
        linkObjects: s.d1.linkObjects,
        linkLiveBytes: s.d1.linkLiveBytes,
        linkS3ObjectCount: s.storage.linkS3ObjectCount,
        linkS3OpenUploads: s.storage.linkS3OpenUploads,
      };
    },
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-link-operator-revoke: revokeFileLink and Mailbox.operatorRevokeLink revoke route, publish backup, and sweep S3 across every write 1..N', { timeout: 180_000 }, async (t) => {
  const payload = Buffer.alloc(128, 0x63);
  const report = await lab.runSweep({
    name: 'link-operator-revoke',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mbA = `mb-a-${id}`;
      const mbB = `mb-b-${id}`;
      const domain = `${id}.example.test`;
      await lab.db.prepare('DELETE FROM link_location_fingerprints').run();
      await lab.seedWorkspace(ws, domain, [
        { id: mbA, userId: `ua-${id}`, local: 'alice' },
        { id: mbB, userId: `ub-${id}`, local: 'bob' },
      ]);
      const created = await lab.mailApi(ws, `ua-${id}`, 'POST', '/link-uploads', {
        idempotencyKey: `lu-${id}`,
        body: { name: 'revoke-me.bin', size: payload.byteLength },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const up = created.body as { id: string };
      assert.equal(
        (await lab.mailApi(ws, `ua-${id}`, 'PUT', `/link-uploads/${up.id}/parts/1`, { rawBody: payload, contentType: 'application/octet-stream' })).status,
        204,
      );
      assert.equal((await lab.mailApi(ws, `ua-${id}`, 'POST', `/link-uploads/${up.id}/complete`)).status, 200);
      const draftRes = await lab.mailApi(ws, `ua-${id}`, 'POST', '/drafts', {
        idempotencyKey: `draft-${id}`,
        body: {
          from: `alice@${domain}`,
          to: [{ email: `bob@${domain}` }],
          cc: [],
          bcc: [],
          subject: 'Revoke target',
          body: 'See link',
          attachments: [{ kind: 'file_link', linkUploadId: up.id, expiry: 7 }],
        },
      });
      assert.equal(draftRes.status, 201, JSON.stringify(draftRes.body));
      const draft = draftRes.body as { id: string; revision: string };
      const sent = await lab.mailApi(ws, `ua-${id}`, 'POST', `/drafts/${draft.id}/send`, {
        idempotencyKey: `send-${id}`,
        ifMatch: draft.revision,
      });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      await lab.advanceClock(15_000);
      await lab.settleSends(ws, mbA);
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mbA);
      await lab.flushMailbox(ws, mbB);
      const route = await lab.db
        .prepare('SELECT link_id FROM file_links WHERE workspace_id = ? LIMIT 1')
        .bind(ws)
        .first<{ link_id: string }>();
      assert.ok(route?.link_id, 'file_links route must exist before operatorRevokeLink');
      return { ws, mbA, linkId: route.link_id };
    },
    execute: async ({ linkId }) => {
      const res = await lab.dispatch('/admin/revoke-link', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ linkId }),
      });
      if (res.status === 599 || lab.stopped) return;
      await lab.dispatch('/sweep-links');
    },
    recover: async ({ ws, mbA, linkId }) => {
      await lab.advanceClock(6 * MINUTE);
      await lab.dispatch('/admin/revoke-link', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ linkId }),
      });
      await lab.flushMailbox(ws, mbA);
      await lab.advanceClock(2 * DAY);
      for (let i = 0; i < 4; i++) {
        await lab.dispatch('/sweep-links');
        await lab.advanceClock(10 * MINUTE);
      }
      // Advance past deleted-tombstone retention (max(idem_expires, now + 1d)) so deleted tombstones prune identically to baseline.
      await lab.advanceClock(2 * DAY);
      await lab.dispatch('/sweep-links');
      await lab.flushMailbox(ws, mbA);
    },
    snapshot: async ({ ws, mbA }) => {
      const s = await lab.snapshotState(ws, mbA);
      return {
        links: s.mailbox.links,
        flushed: s.mailbox.flushed,
        linkObjects: s.d1.linkObjects,
        linkLiveBytes: s.d1.linkLiveBytes,
        linkS3ObjectCount: s.storage.linkS3ObjectCount,
        linkS3OpenUploads: s.storage.linkS3OpenUploads,
      };
    },
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  const base = report.baselineState as { links: Array<{ revoked: boolean }>; linkS3ObjectCount: number };
  assert.deepEqual(base.links.map((l) => l.revoked), [true], 'operatorRevokeLink baseline must mark link revoked');
  assert.equal(base.linkS3ObjectCount, 0, 'operatorRevokeLink baseline must delete revoked link S3 object');
  assert.deepEqual(report.counterexamples, []);
});

test('crash-link-storage-check: checkLinkLocation probe writes expose orphan behavior on interruption', async () => {
  const beforeObjects = lab.workspaceLinkS3.objects.size;
  const beforeUploads = lab.workspaceLinkS3.uploads.size;
  lab.setMode('trace');
  const res = await lab.dispatch('/link-store', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'check', ws: 'ws-check', fields: WORKSPACE_LINK_LOC, read: LINK_READ, write: LINK_WRITE }),
  });
  const writes = [...lab.writes];
  lab.setMode('off');
  const json = (await res.json()) as { out: { ok: boolean; reason?: string } };
  assert.equal(json.out.ok, true, JSON.stringify(json));
  assert.ok(writes.length >= 6, `expected >=6 S3 probe writes, got ${writes.length}`);
  assert.equal(lab.workspaceLinkS3.objects.size, beforeObjects, 'clean check leaves zero probe objects');
  assert.equal(lab.workspaceLinkS3.uploads.size, beforeUploads, 'clean check leaves zero open uploads');

  lab.workspaceLinkS3.loseNextComplete();
  const failed = await lab.dispatch('/link-store', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'check', ws: 'ws-check', fields: WORKSPACE_LINK_LOC, read: LINK_READ, write: LINK_WRITE }),
  });
  const failedJson = (await failed.json()) as { out: { ok: boolean; reason?: string } };
  assert.equal(failedJson.out.ok, false);
  const leakedAfterAmbiguousComplete = lab.workspaceLinkS3.objects.size - beforeObjects;
  console.log(`[crash-lab] checkLinkLocation: writes=${writes.length} leaked_after_ambiguous_complete=${leakedAfterAmbiguousComplete}`);
  if (leakedAfterAmbiguousComplete > 0) {
    for (const key of [...lab.workspaceLinkS3.objects.keys()]) {
      if (key.includes('link-probe-')) lab.workspaceLinkS3.objects.delete(key);
    }
  }
  assert.equal(leakedAfterAmbiguousComplete, 0, 'ambiguous CompleteMultipartUpload leaked probe object in S3 (packages/link-storage/src/check.ts)');
});

/** What a location check left in the workspace bucket, and the rows that let the cron remove it. */
async function linkProbes() {
  const { objects, uploads } = lab.workspaceLinkS3;
  const rows = (await lab.db.prepare('SELECT count(*) AS n FROM link_probes').first<{ n: number }>())!.n;
  return { objects: [...objects.keys()].filter((key) => key.includes('link-probe-')).length, uploads: uploads.size, rows };
}

test('crash-link-storage-probes: web create and rotate stop after every write 1..N, and the scheduled job removes the probe', async () => {
  for (const op of ['create', 'rotate'] as const) {
    const [read, write] = op === 'create' ? [LINK_READ, LINK_WRITE] : [LINK_READ_2, LINK_WRITE_2];
    const clean = { objects: 0, uploads: 0, rows: 0 };
    let stranded = 0;
    let last: Record<string, unknown> = {};
    const report = await lab.runSweep({
      name: `link-storage-probes-${op}`,
      setup: async (id) => {
        // Each trial starts clean, so a probe one trial leaves is not counted against the next.
        lab.workspaceLinkS3.objects.clear();
        lab.workspaceLinkS3.uploads.clear();
        await lab.db.prepare('DELETE FROM link_probes').run();
        const ws = `ws-${id}`;
        const admin = (method: string, path: string, body: unknown) =>
          lab.mailApi(ws, `u-${id}`, method, path, { role: 'admin', idempotencyKey: `loc-${id}`, body });
        const create = () => admin('POST', '/admin/link-locations', { ...WORKSPACE_LINK_LOC, read: LINK_READ, write: LINK_WRITE });
        let run = create;
        if (op === 'rotate') {
          const created = await create();
          assert.equal(created.status, 201, JSON.stringify(created.body));
          const { id: locationId } = created.body as { id: string };
          run = () => admin('PUT', `/admin/link-locations/${locationId}/credentials`, { read, write });
        }
        return { ws, run, afterCron: null as Awaited<ReturnType<typeof linkProbes>> | null };
      },
      execute: async ({ run }) => {
        await run();
      },
      recover: async (ctx) => {
        const left = await linkProbes();
        // Without its row, nothing could ever find a probe.
        if (left.objects + left.uploads > 0) {
          stranded++;
          assert.equal(left.rows, 1, `a probe has no recovery row: ${JSON.stringify(left)}`);
        }
        await lab.advanceClock(HOUR);
        await lab.dispatch('/scheduled');
        ctx.afterCron = await linkProbes();
        // The admin tries again, as the web app would after a failed request.
        await ctx.run();
      },
      snapshot: async ({ ws, afterCron }) => (last = {
        afterCron,
        afterRetry: await linkProbes(),
        locations: (await lab.db.prepare(`SELECT state, current, read_key_last4, write_key_last4 FROM link_storage_locations
          WHERE workspace_id = ?`).bind(ws).all()).results,
      }),
    });
    printReport(reports, report);
    console.log(`[crash-lab] ${report.operation}: stranded_before_cron=${stranded}`);
    assertStopIntegrity(report);
    assert.deepEqual(report.counterexamples, []);
    assert.ok(stranded > 0, 'at least one stop must leave a probe behind, or this test proves nothing');
    // Every trial ended like the never-stopped one, so checking the last checks them all.
    assert.deepEqual(last, { afterCron: clean, afterRetry: clean, locations: [{
      state: 'active', current: 1, read_key_last4: read.accessKeyId.slice(-4), write_key_last4: write.accessKeyId.slice(-4),
    }] });
  }
});

test('crash-link-storage-cli: a check with a fixed probe, as the operator CLI runs it, stops after every write 1..N, and the next run removes the probe', async () => {
  await lab.db.prepare('DELETE FROM link_probes').run();
  const check = () => lab.dispatch('/link-store', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'check', ws: 'ws-check', fields: WORKSPACE_LINK_LOC, read: LINK_READ, write: LINK_WRITE, fixedProbe: true }),
  });
  lab.workspaceLinkS3.objects.clear();
  lab.workspaceLinkS3.uploads.clear();
  lab.setMode('trace');
  await check();
  const writes = lab.writes.length;
  lab.setMode('off');
  assert.ok(writes >= 6, `expected >=6 S3 probe writes, got ${writes}`);
  let stranded = 0;
  for (let k = 1; k <= writes; k++) {
    lab.setMode('stop', k);
    await check();
    lab.setMode('off');
    const left = await linkProbes();
    if (left.objects + left.uploads > 0) stranded++;
    assert.equal(left.rows, 0, 'the CLI has no database');
    const { out } = (await (await check()).json()) as { out: { ok: boolean } };
    assert.deepEqual([out, await linkProbes()], [{ ok: true }, { objects: 0, uploads: 0, rows: 0 }], `stop after write ${k}`);
  }
  assert.ok(stranded > 0, 'at least one stop must leave a probe behind, or this test proves nothing');
});

test('crash-link-sweep-starvation: 12 actively leased due rows must not starve a 13th due link object', async () => {
  const ws = 'ws-link-starve';
  const mb = 'mb-link-starve';
  const domain = 'link-starve.example.test';
  await lab.seedWorkspace(ws, domain, [{ id: mb, userId: 'u-starve', local: 'alice' }]);
  const now = lab.now;
  // Seed 12 due rows with active leases (lease_until > now) plus 1 due unleased abandoned row!
  const fp = await (await import('../../../packages/link-storage/src/location.ts')).locationFingerprint(DEPLOYMENT_LINK_LOC);
  for (let i = 0; i < 12; i++) {
    const id = crypto.randomUUID();
    await lab.db.prepare(`INSERT INTO link_objects
      (workspace_id, mailbox_id, id, location_kind, location_id, fingerprint, object_key, name, size, parts, state,
        abandoned, request_fingerprint, idem_expires, created_at, day, sweep_at, lease, lease_until)
      VALUES (?, ?, ?, 'deployment', 'main', ?, ?, ?, 16, 1, 'uploading', 1, '{}', ?, ?, ?, ?, ?, ?)`).bind(
      ws, mb, id, fp, `${DEPLOYMENT_LINK_LOC.prefix}ws/${ws}/${mb}/${id}`, `leased-${i}.bin`,
      now + DAY, now - 10 * MINUTE, Math.floor(now / DAY), now - 1000 - i, `lease-${i}`, now + 4 * MINUTE,
    ).run();
  }
  const targetId = crypto.randomUUID();
  await lab.db.prepare(`INSERT INTO link_objects
    (workspace_id, mailbox_id, id, location_kind, location_id, fingerprint, object_key, name, size, parts, state,
      abandoned, request_fingerprint, idem_expires, created_at, day, sweep_at, lease, lease_until)
    VALUES (?, ?, ?, 'deployment', 'main', ?, ?, 'victim.bin', 16, 1, 'uploading', 1, '{}', ?, ?, ?, ?, NULL, NULL)`).bind(
    ws, mb, targetId, fp, `${DEPLOYMENT_LINK_LOC.prefix}ws/${ws}/${mb}/${targetId}`,
    now + DAY, now - 10 * MINUTE, Math.floor(now / DAY), now - 100,
  ).run();

  await lab.dispatch('/sweep-links');
  const row = await lab.db.prepare('SELECT state FROM link_objects WHERE id = ?').bind(targetId).first<{ state: string }>();
  console.log(`[crash-lab] link-sweep-starvation: target_state_after_sweep=${row?.state}`);
  // Clean up rows so later runs don't see them
  await lab.db.prepare('DELETE FROM link_objects WHERE workspace_id = ?').bind(ws).run();
  assert.equal(row?.state, 'deleted', '12 leased rows starved the 13th unleased due row in sweepLinkObjects');
});
