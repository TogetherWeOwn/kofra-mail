import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CrashLab, HOUR, SECOND, type CrashSweepReport, type NormalizedState } from './fixtures/crash-lab.ts';
import { assertStopIntegrity, CRASH_CLOCK_START, makeMime, printReport, printTotals } from './fixtures/crash-helpers.ts';

let lab: CrashLab;
const reports: CrashSweepReport[] = [];

before(async () => {
  lab = new CrashLab();
  await lab.open();
  await lab.setClock(CRASH_CLOCK_START);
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
  assertStopIntegrity(report);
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
      const ing = await lab.ingestEmail(to, raw1);
      if (ing.crashed || lab.stopped) return;
      while (lab.deliverQueue.length) {
        const deliveryId = lab.deliverQueue.shift()!;
        const r = await lab.consumeDelivery(deliveryId);
        if (r.crashed || lab.stopped) return;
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
  assertStopIntegrity(report);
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
  const boxDoId = await lab.boxDoId(ws, mb);

  lab.setMode('off');
  await lab.ingestEmail(to, raw1);
  const d1 = lab.deliverQueue.shift()!;
  await lab.ingestEmail(to, raw2);
  const d2 = lab.deliverQueue.shift()!;

  const messageHoldsFor = async (deliveryId: string) => {
    const sw = JSON.parse(await lab.sweeper(ws).inspectState()) as { holders: Array<{ key: string; holder: string; state: string }> };
    const needle = `message:${boxDoId}:${deliveryId}`;
    return sw.holders.filter((h) => h.holder === needle && h.state === 'held').map((h) => h.key).sort();
  };

  // Run attempt 1 stopping right after Mailbox holds raw1 AND registers+puts the shared attachment,
  // BEFORE MailboxIndex.ingest commits SQLite (leaves message:<doId>:d1 holds on both raw1 and att).
  let stoppedAfterAttPut = false;
  for (let stop = 1; stop <= 16; stop++) {
    await lab.db.prepare("UPDATE deliveries SET state = 'pending', claimed = 0, claim_owner = NULL, next_attempt_at = 0 WHERE id = ?").bind(d1).run();
    lab.setMode('stop', stop);
    try { await lab.consumeDelivery(d1); } catch {}
    const last = lab.writes[lab.writes.length - 1];
    lab.setMode('off');
    const holds = await messageHoldsFor(d1);
    const msgs = await lab.box(ws, mb).listMessageIds();
    if (holds.length === 2 && msgs.length === 0) {
      stoppedAfterAttPut = true;
      break;
    }
    assert.equal(msgs.length, 0, `d1 unexpectedly committed before holding raw+att (stop=${stop}, last=${JSON.stringify(last)})`);
  }
  assert.equal(stoppedAfterAttPut, true, 'd1 must hold both raw1 and shared attachment before SQLite commit');

  // Deliver attempt 2 cleanly and take a full R2 snapshot so d2 lives in the snapshot and d1's receipt lands in a delta.
  await lab.consumeDelivery(d2);
  await lab.flushMailbox(ws, mb);
  await lab.box(ws, mb).forceSnapshotDue();
  await lab.advanceClock(HOUR);
  await lab.flushMailbox(ws, mb, 20);

  // Attempt 1 runs late -> commits duplicate receipt (carrying `releases: [raw1, att]` in #98) without draining releases yet.
  await lab.db.prepare("UPDATE deliveries SET state = 'pending', claimed = 0, claim_owner = NULL, next_attempt_at = 0 WHERE id = ?").bind(d1).run();
  await lab.consumeDelivery(d1);

  // Flush the receipt delta + manifest.json to R2, stopping BEFORE releasePublishedHolders calls Sweeper.release!
  let deltaPublishedBeforeRelease = false;
  for (let stop = 1; stop <= 12; stop++) {
    lab.setMode('stop', stop);
    try { await lab.box(ws, mb).runMailboxAlarm(lab.now); } catch {}
    const last = lab.writes[lab.writes.length - 1];
    lab.setMode('off');
    if (last?.store === 'r2' && last.op === 'put' && last.detail.endsWith('/manifest.json')) {
      deltaPublishedBeforeRelease = true;
      break;
    }
  }
  assert.equal(deltaPublishedBeforeRelease, true, 'receipt delta manifest.json must publish to R2 before Sweeper.release runs');
  assert.equal((await messageHoldsFor(d1)).length, 2, 'd1 message holds on raw1 and att must still be live right before wipeForRestore');

  // Wipe mailbox and restore from snapshot + delta. With #98, replaying the receipt delta re-enqueues
  // pending releases for d1's raw1 and att; without #98, both message:<doId>:d1 holds leak forever!
  await lab.box(ws, mb).wipeForRestore();
  await lab.box(ws, mb).restoreFromBackup(ws, mb);
  await lab.flushMailbox(ws, mb, 30);
  await lab.runFullRetentionSweep(ws);

  const state = await lab.snapshotState(ws, mb);
  assert.equal(state.mailbox.messages.length, 1);
  assert.equal(state.mailbox.pendingReleases, 0);
  assert.equal(state.sweeper.uncollectedGenerations, 0);
  assert.deepEqual(await messageHoldsFor(d1), [], 'zero leaked d1 message holds remain after delta restore');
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
      // Once accepted, it never submits the mail again, even when a second stop follows. Without a Message-ID, each accepted submission is kept.
      if (!ctx.accepted) {
        const res = await lab.ingestEmail(ctx.to, raw2);
        if (res.status === 202) ctx.accepted = true;
      }
      await lab.settleDeliveries(ctx.ws);
      await lab.flushMailbox(ctx.ws, ctx.mb);
      await lab.runFullRetentionSweep(ctx.ws);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  // Known #97 tradeoff: stopping after Outbox.insert (k=5, 6 or double-crash from k1=5, 6) causes a duplicate
  // no-Message-ID arrival on SMTP retry with a fresh Received trace header. Assert exact complete state diff only.
  const base = report.baselineState as NormalizedState;
  const insertIdx = report.baselineWrites.findIndex((w) => w.store === 'd1' && w.op === 'run' && w.detail.includes('INSERT INTO deliveries')) + 1;
  const enqueueIdx = report.baselineWrites.findIndex((w) => w.store === 'queue' && w.op === 'deliver.send') + 1;
  assert.ok(insertIdx >= 1 && enqueueIdx === insertIdx + 1, `Expected Outbox.insert + DELIVER.send in baseline, got ${insertIdx}, ${enqueueIdx}`);
  const expectedDupArrival: NormalizedState = {
    ...base,
    mailbox: {
      ...base.mailbox,
      messages: [...base.mailbox.messages, ...base.mailbox.messages],
    },
    sweeper: {
      ...base.sweeper,
      liveHolders: [...base.sweeper.liveHolders, ...base.sweeper.liveHolders],
    },
    storage: {
      ...base.storage,
      kofraObjectCount: base.storage.kofraObjectCount + 1,
    },
  };
  for (const ce of report.counterexamples) {
    assert.equal(ce.kind, 'state_diff', `Non-state counterexample at ${ce.point}: ${ce.detail}`);
    const isKnownPostInsertWindow =
      ce.point === `k=${insertIdx}` ||
      ce.point === `k=${enqueueIdx}` ||
      ce.point.startsWith(`k1=${insertIdx},`) ||
      ce.point.startsWith(`k1=${enqueueIdx},`);
    assert.ok(isKnownPostInsertWindow, `Unexpected counterexample outside #97 post-insert window: ${ce.point} ${JSON.stringify(ce.write)}`);
    assert.deepEqual(ce.actualState, expectedDupArrival, `Unexpected state diff at #97 window ${ce.point}: must match exact duplicate arrival only`);
  }
});

test('crash-delivery-97-lost-original: stops after every write of a resend whose stored original is lost', async () => {
  // Without a body, the search for the original also records keys and reads stored mail before the delivery commits.
  const mail = (trace: string, extra = '') => [`Received: from relay.example.test (${trace}); Tue, 01 Dec 2026 12:00:00 +0000`,
    'Message-ID: <lost-original@example.test>', 'From: sender@example.net', 'To: alice@example.test', `Subject: Lost original${extra}`, ''].join('\r\n');
  for (const [storedBy, writes, readable] of [
    ['an older release', [/mailbox_copy_marks/, /INTO bayes/], 2],
    ['this release', [/UPDATE messages SET indexed = 0/, /UPDATE messages SET indexed = 2/], 1],
  ] as const) {
    const older = storedBy === 'an older release';
    const report = await lab.runSweep({
      name: `delivery-97-lost-${older ? 'older' : 'restored'}`,
      setup: async (id) => {
        const ws = `ws-${id}`;
        const mb = `mb-${id}`;
        const to = `alice@${id}.example.test`;
        await lab.seedWorkspace(ws, `${id}.example.test`, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
        await lab.ingestEmail(to, mail('first'));
        await lab.settleDeliveries(ws);
        const original = [...lab.kofraObjects.keys()].filter((key) => key.startsWith(`/mail-${ws}/`));
        assert.equal(original.length, 1);
        if (older) {
          await lab.box(ws, mb).keyByAllBytes();
          // Another message with this Message-ID makes the mailbox record the key of the original.
          await lab.advanceClock(SECOND);
          await lab.ingestEmail(to, mail('second', ', another message'));
          await lab.settleDeliveries(ws);
          lab.kofraObjects.delete(original[0]);
        } else {
          await lab.box(ws, mb).forceSnapshotDue();
          await lab.advanceClock(HOUR);
          await lab.flushMailbox(ws, mb, 20);
          lab.kofraObjects.delete(original[0]);
          await lab.box(ws, mb).wipeForRestore();
          await lab.box(ws, mb).restoreFromBackup(ws, mb);
          await lab.flushMailbox(ws, mb, 30);
        }
        await lab.ingestEmail(to, mail('resend'));
        return { ws, mb, deliveryId: lab.deliverQueue.shift()! };
      },
      execute: async ({ deliveryId }) => { await lab.consumeDelivery(deliveryId); },
      recover: async ({ ws, mb }) => {
        await lab.settleDeliveries(ws);
        await lab.flushMailbox(ws, mb);
        await lab.runFullRetentionSweep(ws);
      },
      // The original and the resend have one subject, and their IDs come from the same millisecond in random order.
      snapshot: async ({ ws, mb }) => {
        const state = await lab.snapshotState(ws, mb);
        state.mailbox.messages.sort((a, b) => a.subject.localeCompare(b.subject) || Number(a.rawReadable) - Number(b.rawReadable));
        return state;
      },
    });
    printReport(reports, report);
    assertStopIntegrity(report);
    for (const write of writes) assert.ok(report.baselineWrites.some(({ detail }) => write.test(detail)), `${storedBy}: no write matches ${write}`);
    const { messages } = (report.baselineState as NormalizedState).mailbox;
    assert.equal(messages.filter((m) => m.indexed === 1 && m.rawReadable).length, readable, `${storedBy}: the resend stays readable once`);
    assert.deepEqual(report.counterexamples, []);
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
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});
