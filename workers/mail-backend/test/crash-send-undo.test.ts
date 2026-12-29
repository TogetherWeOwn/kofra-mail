import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CrashLab, MINUTE, SECOND, type CrashSweepReport } from './fixtures/crash-lab.ts';
import { assertStopIntegrity, CRASH_CLOCK_START, printReport, printTotals } from './fixtures/crash-helpers.ts';
import { validateExternalSendReport } from './fixtures/crash-validators.ts';

let lab: CrashLab;
const reports: CrashSweepReport[] = [];

before(async () => {
  lab = new CrashLab();
  await lab.open();
  await lab.setClock(CRASH_CLOCK_START);
});

after(async () => {
  printTotals('send-undo', reports);
  await lab?.close();
});

test('crash-send-external: external send through release, quota, dispatch, record and finish stops after every write 1..N', { timeout: 240_000 }, async (t) => {
  const report = await lab.runSweep({
    name: 'send-external',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      await lab.quota().resetWorkspace(ws);
      const from = `alice@${domain}`;
      const draftRes = await lab.mailApi(ws, `u-${id}`, 'POST', '/drafts', {
        idempotencyKey: `draft-${id}`,
        body: { from, to: [{ email: 'friend@example.net' }], cc: [], bcc: [], subject: 'External send', body: 'Hello external', attachments: [] },
      });
      assert.equal(draftRes.status, 201);
      const draft = draftRes.body as { id: string; revision: string };
      return { ws, mb, userId: `u-${id}`, draft, id };
    },
    execute: async ({ ws, mb, userId, draft, id }) => {
      const sent = await lab.mailApi(ws, userId, 'POST', `/drafts/${draft.id}/send`, {
        idempotencyKey: `send-${id}`,
        ifMatch: draft.revision,
      });
      if (sent.crashed) return;
      await lab.advanceClock(15 * SECOND);
      await lab.box(ws, mb).runMailboxAlarm();
      while (lab.sendQueue.length) {
        const batch = lab.sendQueue.splice(0, lab.sendQueue.length);
        const r = await lab.consumeSendQueueBatch(batch.map((body, idx) => ({ id: `sq-${idx}`, body })));
        if (r.crashed) return;
      }
      await lab.box(ws, mb).runMailboxAlarm();
    },
    recover: async ({ ws, mb, userId, draft, id }) => {
      await lab.mailApi(ws, userId, 'POST', `/drafts/${draft.id}/send`, {
        idempotencyKey: `send-${id}`,
        ifMatch: draft.revision,
      });
      await lab.advanceClock(15 * SECOND);
      await lab.settleSends(ws, mb);
      await lab.flushMailbox(ws, mb);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  for (const ce of report.counterexamples) {
    console.log(`[crash-lab:send-external] counterexample @ ${ce.point} write=${JSON.stringify(ce.write)}`);
  }
  const { confirm, prepare, rearm, handoff, send, result } = validateExternalSendReport(report);
  for (const [{ n: k }, charged, released] of [
    [confirm, [2], [1]],
    [prepare, [2], [1]],
    [rearm, [2], [1]],
    [handoff, [1, 2], []],
    [send, [1, 2], []],
    [result, [1], []],
  ] as const) {
    const quota = JSON.parse(await lab.quota().inspectWorkspace(`ws-send-external-k${k}`)) as {
      charges: { attempt: number; expires_at: number | null }[];
      released: { attempt: number }[];
    };
    assert.deepEqual(quota.charges.map(c => c.attempt), charged, `charged attempts at k=${k}`);
    assert.ok(quota.charges.every(c => c.expires_at === null));
    assert.deepEqual(quota.released.map(r => r.attempt), released, `released attempts at k=${k}`);
  }
});

test('crash-send-quota-alarm: quota gate hit queues alert and SendQuota.alarm delivers and marks sent_at across every write 1..N', { timeout: 120_000 }, async (t) => {
  const quotaLab = new CrashLab({ MAIL_SEND_DAILY_QUOTA: '1' });
  await quotaLab.open();
  await quotaLab.setClock(CRASH_CLOCK_START);
  try {
    const report = await quotaLab.runSweep({
      name: 'send-quota-alarm',
      signal: t.signal,
      setup: async (id) => {
        const ws = `ws-${id}`;
        const mb = `mb-${id}`;
        await quotaLab.quota().resetWorkspace(ws);
        return { ws, mb, sendId: '01J00000000000000000000001' };
      },
      execute: async ({ ws, mb, sendId }) => {
        const scope = { workspaceId: ws, mailboxId: mb, sendId };
        const ans = await quotaLab.quota().reserve(scope, { epoch: 1, attempt: 1 }, [0], [], quotaLab.now + 2 * MINUTE);
        if (quotaLab.stopped) return;
        assert.equal(ans.status, 'exhausted');
        await quotaLab.advanceClock(2 * SECOND);
        await quotaLab.quota().runQuotaAlarm();
      },
      recover: async ({ ws, mb, sendId }) => {
        const scope = { workspaceId: ws, mailboxId: mb, sendId };
        await quotaLab.quota().reserve(scope, { epoch: 1, attempt: 1 }, [0], [], quotaLab.now + 2 * MINUTE);
        await quotaLab.advanceClock(2 * MINUTE);
        await quotaLab.quota().runQuotaAlarm();
      },
      snapshot: async ({ ws }) => {
        const quotaState = JSON.parse(await quotaLab.quota().inspectWorkspace(ws)) as {
          charges: unknown[];
          released: unknown[];
        };
        return {
          charges: quotaState.charges.length,
          released: quotaState.released.length,
          alertsSent: quotaLab.alerts.length > 0,
          alertSources: [...new Set(quotaLab.alerts.map((a) => String(a.source ?? '')))].sort(),
        };
      },
    });
    printReport(reports, report);
    assertStopIntegrity(report);
    const base = report.baselineState as { alertsSent: boolean; alertSources: string[] };
    assert.equal(base.alertsSent, true, 'SendQuota.alarm must deliver quota gate alert');
    assert.deepEqual(base.alertSources, ['mail:send_quota_gate_hit']);
    assert.deepEqual(report.counterexamples, []);
  } finally {
    await quotaLab.close();
  }
});

test('crash-send-results-recovery: D1 send_results fallback and reconcileSendResults stops after every write 1..N', async (t) => {
  const report = await lab.runSweep({
    name: 'send-results-recovery',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      await lab.quota().resetWorkspace(ws);
      const from = `alice@${domain}`;
      const draftRes = await lab.mailApi(ws, `u-${id}`, 'POST', '/drafts', {
        idempotencyKey: `draft-${id}`,
        body: { from, to: [{ email: 'friend@example.net' }], cc: [], bcc: [], subject: 'Stored result send', body: 'Hello stored', attachments: [] },
      });
      const draft = draftRes.body as { id: string; revision: string };
      const sent = await lab.mailApi(ws, `u-${id}`, 'POST', `/drafts/${draft.id}/send`, {
        idempotencyKey: `send-${id}`,
        ifMatch: draft.revision,
      });
      const sendId = (sent.body as { id: string }).id;
      await lab.advanceClock(15 * SECOND);
      await lab.box(ws, mb).runMailboxAlarm();
      const b = lab.box(ws, mb);
      const claim = (await b.claimSend(ws, mb, sendId)) as { status: string; fence: { epoch: number; attempt: number }; recipients: Array<{ idx: number }>; release: Array<{ epoch: number; attempt: number }>; leaseUntil: number };
      assert.equal(claim.status, 'claimed');
      const idxs = claim.recipients.map((r) => r.idx);
      const scope = { workspaceId: ws, mailboxId: mb, sendId };
      await lab.quota().reserve(scope, claim.fence, idxs, claim.release, claim.leaseUntil + 2 * MINUTE);
      await b.markSend(ws, mb, sendId, claim.fence, idxs, claim.release);
      const conf = (await lab.quota().confirm(scope, claim.fence, idxs)) as { status: 'ok'; dayEnd: number };
      await b.authorizeDispatch(ws, mb, sendId, claim.fence, idxs, conf.dayEnd);
      await lab.db.prepare(`INSERT INTO send_results (workspace_id, mailbox_id, send_id, fence_epoch, fence_attempt, kind, message_id, detail, created_at, notify_after)
        VALUES (?, ?, ?, ?, ?, 'accepted', 'prov-stored-1', NULL, ?, 0)`).bind(ws, mb, sendId, claim.fence.epoch, claim.fence.attempt, lab.now).run();
      lab.sendQueue = [];
      return { ws, mb, sendId };
    },
    execute: async () => {
      await lab.dispatch('/reconcile-send-results');
      while (lab.sendQueue.length) {
        const batch = lab.sendQueue.splice(0, lab.sendQueue.length);
        const r = await lab.consumeSendQueueBatch(batch.map((body, idx) => ({ id: `sr-${idx}`, body })));
        if (r.crashed) return;
      }
    },
    recover: async ({ ws, mb }) => {
      await lab.advanceClock(10 * MINUTE);
      await lab.settleSends(ws, mb);
      await lab.flushMailbox(ws, mb);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-send-with-file-link: internal send carrying a file link cleans mailbox_link_routes on finish', { timeout: 240_000 }, async (t) => {
  const payload = Buffer.alloc(128, 0x51);
  const report = await lab.runSweep({
    name: 'send-with-file-link',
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
        body: { name: 'big.bin', size: payload.byteLength },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const up = created.body as { id: string };
      const part = await lab.mailApi(ws, `ua-${id}`, 'PUT', `/link-uploads/${up.id}/parts/1`, {
        rawBody: payload,
        contentType: 'application/octet-stream',
      });
      assert.equal(part.status, 204);
      const done = await lab.mailApi(ws, `ua-${id}`, 'POST', `/link-uploads/${up.id}/complete`);
      assert.equal(done.status, 200);
      const draftRes = await lab.mailApi(ws, `ua-${id}`, 'POST', '/drafts', {
        idempotencyKey: `draft-${id}`,
        body: {
          from: `alice@${domain}`,
          to: [{ email: `bob@${domain}` }],
          cc: [],
          bcc: [],
          subject: 'File link mail',
          body: 'See link',
          attachments: [{ kind: 'file_link', linkUploadId: up.id, expiry: 7 }],
        },
      });
      assert.equal(draftRes.status, 201, JSON.stringify(draftRes.body));
      const draft = draftRes.body as { id: string; revision: string };
      return { ws, mbA, mbB, userA: `ua-${id}`, draft, id };
    },
    execute: async ({ ws, mbA, userA, draft, id }) => {
      const sent = await lab.mailApi(ws, userA, 'POST', `/drafts/${draft.id}/send`, {
        idempotencyKey: `send-${id}`,
        ifMatch: draft.revision,
      });
      if (sent.crashed) return;
      await lab.advanceClock(15 * SECOND);
      await lab.box(ws, mbA).runMailboxAlarm();
      while (lab.deliverQueue.length) {
        const deliveryId = lab.deliverQueue.shift()!;
        const r = await lab.consumeDelivery(deliveryId);
        if (r.crashed) return;
      }
    },
    recover: async ({ ws, mbA, mbB, userA, draft, id }) => {
      await lab.mailApi(ws, userA, 'POST', `/drafts/${draft.id}/send`, {
        idempotencyKey: `send-${id}`,
        ifMatch: draft.revision,
      });
      await lab.advanceClock(15 * SECOND);
      await lab.settleSends(ws, mbA);
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mbA);
      await lab.flushMailbox(ws, mbB);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: async ({ ws, mbA, mbB }) => {
      const a = await lab.snapshotState(ws, mbA);
      const b = await lab.snapshotState(ws, mbB);
      return {
        sends: a.mailbox.sends,
        links: a.mailbox.links,
        linkRoutesCount: a.mailbox.linkRoutesCount,
        fileLinksCount: a.d1.fileLinksCount,
        recipientMessages: b.mailbox.messages.map((m) => m.subject),
      };
    },
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
  // Also assert zero leaked mailbox_link_routes rows after send finish!
  const finalSnap = await lab.snapshotState('ws-send-with-file-link-base', 'mb-a-send-with-file-link-base');
  console.log(`[crash-lab] send-with-file-link: leaked_link_routes=${finalSnap.mailbox.linkRoutesCount}`);
  assert.equal(finalSnap.mailbox.linkRoutesCount, 0, 'SendDriver.finish leaked mailbox_link_routes row');
});

test('crash-undo: undoSend restores draft and releases sent-copy holds across every write 1..N and double-crash', async (t) => {
  const report = await lab.runSweep({
    name: 'undo',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      const from = `alice@${domain}`;
      const upRes = await lab.mailApi(ws, `u-${id}`, 'POST', '/uploads?name=note.txt', {
        idempotencyKey: `up-${id}`,
        rawBody: 'attachment-for-undo',
        contentType: 'text/plain',
      });
      assert.equal(upRes.status, 201, JSON.stringify(upRes.body));
      const up = upRes.body as { id: string };
      const draftRes = await lab.mailApi(ws, `u-${id}`, 'POST', '/drafts', {
        idempotencyKey: `draft-${id}`,
        body: { from, to: [{ email: 'friend@example.net' }], cc: [], bcc: [], subject: 'Undo me', body: 'Wait stop', attachments: [{ kind: 'upload', uploadId: up.id }] },
      });
      assert.equal(draftRes.status, 201);
      const draft = draftRes.body as { id: string; revision: string };
      const sent = await lab.mailApi(ws, `u-${id}`, 'POST', `/drafts/${draft.id}/send`, {
        idempotencyKey: `send-${id}`,
        ifMatch: draft.revision,
      });
      assert.equal(sent.status, 202);
      const sendId = (sent.body as { id: string }).id;
      return { ws, mb, userId: `u-${id}`, sendId, id };
    },
    execute: async ({ ws, mb, userId, sendId, id }) => {
      const res = await lab.mailApi(ws, userId, 'POST', `/sends/${sendId}/undo`, {
        idempotencyKey: `undo-${id}`,
      });
      if (res.crashed) return;
      await lab.box(ws, mb).runMailboxAlarm();
    },
    recover: async ({ ws, mb, userId, sendId, id }) => {
      await lab.mailApi(ws, userId, 'POST', `/sends/${sendId}/undo`, {
        idempotencyKey: `undo-${id}`,
      });
      await lab.settleSends(ws, mb);
      await lab.flushMailbox(ws, mb);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});
