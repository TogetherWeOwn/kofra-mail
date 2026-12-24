import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CrashLab, SECOND, type CrashSweepReport } from './fixtures/crash-lab.ts';
import { makeMime, printReport, printTotals } from './fixtures/crash-helpers.ts';

let lab: CrashLab;
const reports: CrashSweepReport[] = [];

before(async () => {
  lab = new CrashLab();
  await lab.open();
  await lab.setClock(Date.parse('2026-12-01T12:00:00Z'));
});

after(async () => {
  printTotals('delivery', reports);
  await lab?.close();
});

test('crash-delivery-inbound: stops after every write 1..N and double-crash during recovery', async () => {
  const msgId = '<delivery-inbound-1@example.test>';
  const raw = makeMime({
    messageId: msgId,
    subject: 'Inbound with attachment',
    body: 'Synthetic inbound payload',
    attachment: { name: 'report.txt', content: 'A'.repeat(2048) },
  });

  const report = await lab.runSweep({
    name: 'delivery-inbound',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      return { ws, mb, to: `alice@${domain}` };
    },
    execute: async ({ ws, to }) => {
      const res = await lab.ingestEmail(to, raw);
      if (res.crashed) return;
      while (lab.deliverQueue.length) {
        const deliveryId = lab.deliverQueue.shift()!;
        const d = await lab.consumeDelivery(deliveryId);
        if (d.crashed) return;
      }
      await lab.flushMailbox(ws, `mb-${ws.slice(3)}`, 4);
    },
    recover: async ({ ws, mb, to }) => {
      const rows = (await lab.db.prepare('SELECT id FROM deliveries WHERE workspace_id = ?').bind(ws).all<{ id: string }>()).results;
      if (!rows.length) {
        await lab.ingestEmail(to, raw);
      }
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-delivery-98-abandoned-resend: interrupted delivery attempt followed by resend leaves zero leaked holds or objects', async () => {
  const msgId = '<bug98-abandoned@example.test>';
  const raw1 = makeMime({ messageId: msgId, subject: 'Bug 98 abandoned', trace: 'attempt-1', attachment: { name: 'a.txt', content: 'payload-98' } });
  const raw2 = makeMime({ messageId: msgId, subject: 'Bug 98 abandoned', trace: 'attempt-2', attachment: { name: 'a.txt', content: 'payload-98' } });

  const report = await lab.runSweep({
    name: 'delivery-98-abandoned',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      return { ws, mb, to: `alice@${domain}` };
    },
    execute: async ({ to }) => {
      await lab.ingestEmail(to, raw1);
      while (lab.deliverQueue.length) {
        const deliveryId = lab.deliverQueue.shift()!;
        await lab.consumeDelivery(deliveryId);
      }
    },
    recover: async ({ ws, mb, to }) => {
      const rows = (await lab.db.prepare('SELECT id FROM deliveries WHERE workspace_id = ?').bind(ws).all<{ id: string }>()).results;
      if (!rows.length) {
        await lab.ingestEmail(to, raw2);
      }
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: async ({ ws, mb }) => {
      const s = await lab.snapshotState(ws, mb);
      return {
        messageCount: s.mailbox.messages.length,
        subject: s.mailbox.messages.map((m) => m.subject),
        allReadable: s.mailbox.messages.every((m) => m.rawReadable && m.attReadable.every(Boolean)),
        liveHoldersCount: s.sweeper.liveHolders.length,
        liveHolderKinds: s.sweeper.liveHolders.map((h) => `${h.holderKind}:${h.state}`),
        uncollectedGenerations: s.sweeper.uncollectedGenerations,
        kofraObjectCount: s.storage.kofraObjectCount,
        pendingReleases: s.mailbox.pendingReleases,
        pendingDeliveries: s.d1.pendingDeliveries,
      };
    },
  });
  printReport(reports, report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-delivery-98-late-duplicate-restore: late duplicate receipt restored before release leaves zero leaked holds', async () => {
  const ws = 'ws-bug98-dup';
  const mb = 'mb-bug98-dup';
  const domain = 'bug98-dup.example.test';
  await lab.seedWorkspace(ws, domain, [{ id: mb, userId: 'u-bug98-dup', local: 'alice' }]);
  const to = `alice@${domain}`;
  const msgId = '<bug98-late-dup@example.test>';
  const bigAtt = 'B'.repeat(260 * 1024);
  const raw1 = makeMime({ messageId: msgId, subject: 'Bug 98 late dup', trace: 'late-1', attachment: { name: 'doc.bin', content: bigAtt } });
  const raw2 = makeMime({ messageId: msgId, subject: 'Bug 98 late dup', trace: 'late-2', attachment: { name: 'doc.bin', content: bigAtt } });

  lab.setMode('off');
  await lab.ingestEmail(to, raw1);
  const d1 = lab.deliverQueue.shift()!;
  await lab.ingestEmail(to, raw2);
  const d2 = lab.deliverQueue.shift()!;

  // Run attempt 1 stopping after hold(raw1) + register(att) + put(att) before SQLite commit.
  lab.setMode('stop', 4);
  await lab.consumeDelivery(d1);
  lab.setMode('off');

  // Deliver attempt 2 cleanly.
  await lab.consumeDelivery(d2);
  await lab.flushMailbox(ws, mb);

  // Attempt 1 runs late -> commits duplicate receipt (with releases in #98).
  await lab.db.prepare('UPDATE deliveries SET next_attempt_at = 0 WHERE id = ?').bind(d1).run();
  await lab.consumeDelivery(d1);

  // Flush journal delta to R2 while interrupting before pending releases drain.
  for (let stop = 1; stop <= 8; stop++) {
    const info = await lab.box(ws, mb).isSettled();
    if (info.flushed) break;
    lab.setMode('stop', stop);
    try { await lab.box(ws, mb).runMailboxAlarm(); } catch {}
    lab.setMode('off');
  }
  await lab.box(ws, mb).wipeForRestore();
  await lab.box(ws, mb).restoreFromBackup(ws, mb);
  await lab.flushMailbox(ws, mb, 30);
  await lab.runFullRetentionSweep(ws);

  const state = await lab.snapshotState(ws, mb);
  assert.equal(state.mailbox.messages.length, 1);
  assert.equal(state.mailbox.pendingReleases, 0);
  assert.equal(state.sweeper.uncollectedGenerations, 0);
  assert.equal(state.storage.kofraObjectCount, 2, 'only winning raw + shared attachment survive');
  assert.equal(state.sweeper.liveHolders.length, 2, 'zero leaked delivery/duplicate holds remain');
});

test('crash-delivery-inbound-no-msgid: exposes SMTP retry duplication when crash hits between Outbox.insert and DELIVER.send', async () => {
  const raw1 = makeMime({ messageId: null, trace: 'smtp-try-1', subject: 'No Message-ID Mail', body: 'Hello without Message-ID' });
  const raw2 = makeMime({ messageId: null, trace: 'smtp-try-2', subject: 'No Message-ID Mail', body: 'Hello without Message-ID' });
  const report = await lab.runSweep({
    name: 'delivery-inbound-no-msgid',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      return { ws, mb, to: `alice@${domain}`, accepted: false };
    },
    execute: async (ctx) => {
      const res = await lab.ingestEmail(ctx.to, raw1);
      if (res.status === 202) ctx.accepted = true;
    },
    recover: async (ctx) => {
      // SMTP MTA only sees whether /email returned 202; if it crashed before responding, MTA retries with a fresh Received trace header!
      if (!ctx.accepted) {
        await lab.ingestEmail(ctx.to, raw2);
      }
      await lab.settleDeliveries(ctx.ws);
      await lab.flushMailbox(ctx.ws, ctx.mb);
      await lab.runFullRetentionSweep(ctx.ws);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  // Known #97 tradeoff: stopping after Outbox.insert (k=5, 6 or double-crash from k1=5, 6) causes a duplicate
  // no-Message-ID arrival on SMTP retry with a fresh Received trace header. Assert zero unexpected leaks elsewhere.
  for (const ce of report.counterexamples) {
    const isKnownPostInsertWindow =
      ce.write?.store === 'd1' ||
      ce.write?.store === 'queue' ||
      ce.point.startsWith('k1=5,') ||
      ce.point.startsWith('k1=6,');
    assert.ok(
      isKnownPostInsertWindow && ce.detail.includes('No Message-ID Mail'),
      `Unexpected counterexample outside #97 post-insert SMTP window: ${ce.point} ${JSON.stringify(ce.write)} ${ce.detail}`,
    );
  }
});

test('crash-delivery-internal-handoff: internal send + NDN stops after every write 1..N and double-crash', { timeout: 240_000 }, async () => {
  const report = await lab.runSweep({
    name: 'delivery-internal-handoff',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mbA = `mb-a-${id}`;
      const mbB = `mb-b-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [
        { id: mbA, userId: `ua-${id}`, local: 'alice' },
        { id: mbB, userId: `ub-${id}`, local: 'bob' },
      ]);
      const from = `alice@${domain}`;
      const to = `bob@${domain}`;
      const missing = `nobody@${domain}`;
      const draftRes = await lab.mailApi(ws, `ua-${id}`, 'POST', '/drafts', {
        idempotencyKey: `draft-${id}`,
        body: { from, to: [{ email: to }, { email: missing }], cc: [], bcc: [], subject: 'Internal handoff', body: 'Hello Bob', attachments: [] },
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
        sender: { sends: a.mailbox.sends, sendRecipients: a.mailbox.sendRecipients, messages: a.mailbox.messages.map((m) => m.subject).sort(), pendingReleases: a.mailbox.pendingReleases },
        recipient: { messages: b.mailbox.messages.map((m) => m.subject).sort(), readable: b.mailbox.messages.every((m) => m.rawReadable) },
        sweeper: a.sweeper,
        d1: { pendingDeliveries: a.d1.pendingDeliveries, openHandoffs: a.d1.openHandoffs, pendingHandoffReleases: a.d1.pendingHandoffReleases },
        kofraCount: a.storage.kofraObjectCount,
      };
    },
  });
  printReport(reports, report);
  assert.deepEqual(report.counterexamples, []);
});
