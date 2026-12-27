import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CrashLab, DAY, HOUR, MINUTE, SECOND, type CrashSweepReport } from './fixtures/crash-lab.ts';
import { assertStopIntegrity, CRASH_CLOCK_START, makeMime, printReport, printTotals } from './fixtures/crash-helpers.ts';

let lab: CrashLab;
const reports: CrashSweepReport[] = [];

before(async () => {
  lab = new CrashLab();
  await lab.open();
  await lab.setClock(CRASH_CLOCK_START);
});

after(async () => {
  printTotals('mailbox-crud', reports);
  await lab?.close();
});

test('crash-draft: upload, createDraft, replaceDraft, deleteDraft and deleteUpload stop after every write 1..N', async () => {
  const report = await lab.runSweep({
    name: 'draft',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      return { ws, mb, userId: `u-${id}`, from: `alice@${domain}`, id, startNow: lab.now };
    },
    execute: async ({ ws, userId, from, id }) => {
      const up = await lab.mailApi(ws, userId, 'POST', '/uploads?name=draft.txt', {
        idempotencyKey: `up-${id}`,
        rawBody: 'draft-file-bytes',
        contentType: 'text/plain',
      });
      if (up.crashed || up.status !== 201) return;
      const upId = (up.body as { id: string }).id;
      const d1 = await lab.mailApi(ws, userId, 'POST', '/drafts', {
        idempotencyKey: `draft-${id}`,
        body: { from, to: [{ email: 'friend@example.net' }], cc: [], bcc: [], subject: 'Draft v1', body: 'First version', attachments: [{ kind: 'upload', uploadId: upId }] },
      });
      if (d1.crashed || d1.status !== 201) return;
      const draft = d1.body as { id: string; revision: string };
      const d2 = await lab.mailApi(ws, userId, 'PUT', `/drafts/${draft.id}`, {
        ifMatch: draft.revision,
        body: { from, to: [{ email: 'friend@example.net' }], cc: [], bcc: [], subject: 'Draft v2', body: 'Second version', attachments: [] },
      });
      if (d2.crashed || d2.status !== 200) return;
      const draft2 = d2.body as { id: string; revision: string };
      const delDraft = await lab.mailApi(ws, userId, 'DELETE', `/drafts/${draft2.id}`, { ifMatch: draft2.revision });
      if (delDraft.crashed) return;
      await lab.mailApi(ws, userId, 'DELETE', `/uploads/${upId}`);
    },
    recover: async ({ ws, mb, userId, startNow }) => {
      if (lab.now < startNow + 6 * MINUTE) await lab.setClock(startNow + 6 * MINUTE);
      const list = await lab.mailApi(ws, userId, 'GET', '/drafts');
      const items = ((list.body as { items?: Array<{ id: string; revision: string }> } | null)?.items) ?? [];
      for (const item of items) {
        await lab.mailApi(ws, userId, 'DELETE', `/drafts/${item.id}`, { ifMatch: item.revision });
      }
      if (lab.now < startNow + 25 * HOUR) await lab.setClock(startNow + 25 * HOUR);
      else await lab.advanceClock(6 * MINUTE);
      await lab.flushMailbox(ws, mb);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-star: star and unstar survive crash after every write 1..N and restore', async () => {
  const report = await lab.runSweep({
    name: 'star',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      await lab.ingestEmail(`alice@${domain}`, makeMime({ messageId: '<star-msg@example.test>', subject: 'Star target' }));
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb);
      const list = await lab.mailApi(ws, `u-${id}`, 'GET', '/threads?view=inbox');
      const threadId = ((list.body as { items: Array<{ id: string }> }).items)[0].id;
      return { ws, mb, userId: `u-${id}`, threadId };
    },
    execute: async ({ ws, mb, userId, threadId }) => {
      const r1 = await lab.mailApi(ws, userId, 'POST', '/threads/update', { body: { ids: [threadId], set: { starred: true } } });
      if (r1.crashed) return;
      const r2 = await lab.mailApi(ws, userId, 'POST', '/threads/update', { body: { ids: [threadId], set: { starred: false } } });
      if (r2.crashed) return;
      const r3 = await lab.mailApi(ws, userId, 'POST', '/threads/update', { body: { ids: [threadId], set: { starred: true } } });
      if (r3.crashed) return;
      await lab.box(ws, mb).runMailboxAlarm();
    },
    recover: async ({ ws, mb, userId, threadId }) => {
      await lab.flushMailbox(ws, mb, 30);
      await lab.mailApi(ws, userId, 'POST', '/threads/update', { body: { ids: [threadId], set: { starred: true } } });
      await lab.flushMailbox(ws, mb);
      await lab.box(ws, mb).wipeForRestore();
      await lab.box(ws, mb).restoreFromBackup(ws, mb);
      await lab.flushMailbox(ws, mb, 30);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-move: label create/rename/delete, move across folders and settings survive crash after every write 1..N', async () => {
  const report = await lab.runSweep({
    name: 'move',
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      await lab.ingestEmail(`alice@${domain}`, makeMime({ messageId: '<move-msg@example.test>', subject: 'Move target' }));
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb);
      const list = await lab.mailApi(ws, `u-${id}`, 'GET', '/threads?view=inbox');
      const threadId = ((list.body as { items: Array<{ id: string }> }).items)[0].id;
      return { ws, mb, userId: `u-${id}`, threadId, id };
    },
    execute: async ({ ws, mb, userId, threadId, id }) => {
      const lbl = await lab.mailApi(ws, userId, 'POST', '/labels', { idempotencyKey: `lbl-${id}`, body: { name: 'Projects' } });
      if (lbl.crashed || lbl.status !== 201) return;
      const labelId = (lbl.body as { id: string }).id;
      const ren = await lab.mailApi(ws, userId, 'PATCH', `/labels/${labelId}`, { body: { name: 'Active Projects' } });
      if (ren.crashed) return;
      const mv1 = await lab.mailApi(ws, userId, 'POST', '/threads/update', { body: { ids: [threadId], set: { folder: 'archive', addLabels: [labelId] } } });
      if (mv1.crashed) return;
      const mv2 = await lab.mailApi(ws, userId, 'POST', '/threads/update', { body: { ids: [threadId], set: { folder: 'inbox' } } });
      if (mv2.crashed) return;
      const setRes = await lab.mailApi(ws, userId, 'PATCH', '/settings', { body: { signature: 'Best, Alice' } });
      if (setRes.crashed) return;
      await lab.box(ws, mb).runMailboxAlarm();
    },
    recover: async ({ ws, mb, userId, threadId, id }) => {
      await lab.flushMailbox(ws, mb, 30);
      // Advance past 5m IN_PROGRESS_TTL_MS lease if crash occurred mid-createLabel.
      await lab.advanceClock(6 * MINUTE);
      const lbl = await lab.mailApi(ws, userId, 'POST', '/labels', { idempotencyKey: `lbl-${id}`, body: { name: 'Projects' } });
      const labelId = (lbl.body as { id?: string } | null)?.id;
      if (labelId) {
        await lab.mailApi(ws, userId, 'PATCH', `/labels/${labelId}`, { body: { name: 'Active Projects' } });
        await lab.mailApi(ws, userId, 'POST', '/threads/update', { body: { ids: [threadId], set: { folder: 'inbox', addLabels: [labelId] } } });
      }
      await lab.mailApi(ws, userId, 'PATCH', '/settings', { body: { signature: 'Best, Alice' } });
      await lab.flushMailbox(ws, mb);
      await lab.box(ws, mb).wipeForRestore();
      await lab.box(ws, mb).restoreFromBackup(ws, mb);
      await lab.flushMailbox(ws, mb, 30);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.deepEqual(report.counterexamples, []);
});

test('crash-delete-112-purge: interrupted emptyTrash releases all storage and keeps shared attachments', async (t) => {
  const sharedAtt = { name: 'shared.bin', content: 'S'.repeat(260 * 1024) };
  const uniqueAtt = { name: 'unique.bin', content: 'U'.repeat(260 * 1024) };

  const report = await lab.runSweep({
    name: 'delete-112-purge',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      const to = `alice@${domain}`;
      await lab.ingestEmail(to, makeMime({ messageId: '<del-keep@example.test>', subject: 'Keep me', attachment: sharedAtt }));
      await lab.ingestEmail(to, makeMime({ messageId: '<del-drop@example.test>', subject: 'Delete me', attachment: uniqueAtt }));
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb);
      const msgs = await lab.box(ws, mb).listMessageIds();
      const dropMsg = msgs.find((m) => m.subject === 'Delete me')!;
      assert.ok(dropMsg, 'Delete me message must exist before trash');
      await lab.box(ws, mb).setTrashLabel(ws, mb, dropMsg.id);
      await lab.flushMailbox(ws, mb);
      return { ws, mb };
    },
    execute: async ({ ws, mb }) => {
      await lab.box(ws, mb).emptyTrashOp(ws, mb);
      await lab.box(ws, mb).runMailboxAlarm();
    },
    recover: async ({ ws, mb }) => {
      await lab.box(ws, mb).emptyTrashOp(ws, mb);
      await lab.flushMailbox(ws, mb);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: ({ ws, mb }) => lab.snapshotState(ws, mb),
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  const baseSnap = await lab.snapshotState('ws-delete-112-purge-base', 'mb-delete-112-purge-base');
  assert.equal(baseSnap.mailbox.messages.length, 1, 'Baseline must purge Delete me and keep Keep me');
  assert.equal(baseSnap.storage.kofraObjectCount, 2, 'Baseline must retain only Keep me raw + shared attachment');
  assert.deepEqual(report.counterexamples, []);
});

test('crash-delete-112-post-restore: deleting a restored message whose attachment holds were reindexed frees every object', async (t) => {
  const bigAtt = 'F'.repeat(260 * 1024);
  const report = await lab.runSweep({
    name: 'delete-112-post-restore',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const domain = `${id}.example.test`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId: `u-${id}`, local: 'alice' }]);
      await lab.quota().resetWorkspace(ws);
      // Send a message with a large attachment externally; Alice gets a sent copy (`file_sent`)
      // whose backup snapshot does NOT list the attachment key.
      const up = await lab.mailApi(ws, `u-${id}`, 'POST', '/uploads?name=forgotten.bin', {
        idempotencyKey: `up-${id}`,
        rawBody: bigAtt,
        contentType: 'application/octet-stream',
      });
      assert.equal(up.status, 201, JSON.stringify(up.body));
      const upId = (up.body as { id: string }).id;
      const draftRes = await lab.mailApi(ws, `u-${id}`, 'POST', '/drafts', {
        idempotencyKey: `dr-${id}`,
        body: {
          from: `alice@${domain}`,
          to: [{ email: 'friend@example.net' }],
          cc: [],
          bcc: [],
          subject: 'Sent With Big Att',
          body: 'See attachment',
          attachments: [{ kind: 'upload', uploadId: upId }],
        },
      });
      assert.equal(draftRes.status, 201, JSON.stringify(draftRes.body));
      const draft = draftRes.body as { id: string; revision: string };
      const sent = await lab.mailApi(ws, `u-${id}`, 'POST', `/drafts/${draft.id}/send`, {
        idempotencyKey: `sd-${id}`,
        ifMatch: draft.revision,
      });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      await lab.advanceClock(15 * SECOND);
      await lab.settleSends(ws, mb);
      // Expire the draft upload hold (24h) before snapshotting so Alice's sent copy is the sole remaining holder.
      await lab.advanceClock(25 * HOUR);
      await lab.flushMailbox(ws, mb, 25);
      // Label the sent copy with trash, snapshot, wipe & restore (reindex takes a hold on the 260KB att!),
      // then wipe & restore once more so SQLite att_keys forgets the attachment while Sweeper still holds it (#112).
      const b = lab.box(ws, mb);
      const aliceMsgs = await b.listMessageIds();
      assert.equal(aliceMsgs.length, 1, 'Alice sent copy must exist');
      await b.setTrashLabel(ws, mb, aliceMsgs[0].id);
      await b.forceSnapshotDue();
      await lab.advanceClock(HOUR);
      await lab.flushMailbox(ws, mb, 25);
      await b.wipeForRestore();
      await b.restoreFromBackup(ws, mb);
      await lab.advanceClock(MINUTE);
      await lab.flushMailbox(ws, mb, 25);
      await b.wipeForRestore();
      await b.restoreFromBackup(ws, mb);
      for (let i = 0; i < 20; i++) {
        await b.runMailboxAlarm();
        const s = await b.isSettled();
        if (s.lifecycleState === 'ready') break;
      }
      await lab.advanceClock(MINUTE);
      return { ws, mb };
    },
    execute: async ({ ws, mb }) => {
      await lab.box(ws, mb).emptyTrashOp(ws, mb);
      await lab.box(ws, mb).runMailboxAlarm();
    },
    recover: async ({ ws, mb }) => {
      await lab.box(ws, mb).emptyTrashOp(ws, mb);
      await lab.flushMailbox(ws, mb);
      await lab.runFullRetentionSweep(ws);
    },
    snapshot: async ({ ws, mb }) => {
      const s = await lab.snapshotState(ws, mb);
      return {
        mailbox: s.mailbox,
        sweeper: s.sweeper,
        kofraObjectCount: s.storage.kofraObjectCount,
        r2OrphanBackupCount: s.storage.r2OrphanBackupCount,
        r2ManifestPresent: s.storage.r2ManifestPresent,
        d1: s.d1,
      };
    },
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  const baseSnap = await lab.snapshotState('ws-delete-112-post-restore-base', 'mb-delete-112-post-restore-base');
  assert.equal(baseSnap.mailbox.messages.length, 0, 'Restored sent copy must be purged');
  assert.equal(baseSnap.sweeper.liveHolders.length, 0, 'All sweeper holds (including forgotten attachment) must be freed');
  assert.equal(baseSnap.storage.kofraObjectCount, 0, 'All Kofra objects (including forgotten attachment) must be deleted');
  assert.deepEqual(report.counterexamples, []);
});

test('crash-delete-case-retention: staff closed-case expiry purges immediately and keeps non-case mail', async (t) => {
  const staffLab = new CrashLab({ MAIL_STAFF_INBOX_ENABLED: 'on', MAIL_STAFF_MAILBOX_ID: 'mb-staff' });
  await staffLab.open();
  await staffLab.setClock(CRASH_CLOCK_START);
  try {
    const ws = 'staff-ws';
    const mb = 'mb-staff';
    const domain = 'staff-case.example.test';
    await staffLab.seedWorkspace(ws, domain, [{ id: mb, userId: 'u-staff', local: 'case' }]);
    const boxDoId = await staffLab.boxDoId(ws, mb);

    const report = await staffLab.runSweep({
      name: 'delete-case-retention',
      signal: t.signal,
      setup: async (id) => {
        // Fresh mailbox + R2 backup + sweeper + Kofra + D1 state for this fixed staff mailbox.
        await staffLab.box(ws, mb).wipeForRestore();
        await staffLab.sweeper(ws).wipeAll();
        await staffLab.dispatch('/__control/r2', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ op: 'deletePrefix', prefix: `journal/${boxDoId}/` }),
        });
        for (const key of [...staffLab.kofraObjects.keys()]) {
          if (key.startsWith(`/mail-${ws}/`)) staffLab.kofraObjects.delete(key);
        }
        await staffLab.db.prepare('DELETE FROM deliveries WHERE workspace_id = ?').bind(ws).run();
        await staffLab.db.prepare('UPDATE mailboxes SET backup_initialized = 0, backup_done_at = 0 WHERE workspace_id = ?').bind(ws).run();
        await staffLab.setClock(CRASH_CLOCK_START);

        const ing1 = await staffLab.ingestEmail(`case@${domain}`, makeMime({ messageId: `<case-closed-${id}@example.test>`, subject: 'Closed Case' }));
        const ing2 = await staffLab.ingestEmail(`case@${domain}`, makeMime({ messageId: `<case-open-${id}@example.test>`, subject: 'Open Case' }));
        assert.equal(ing1.status, 202);
        assert.equal(ing2.status, 202);
        await staffLab.settleDeliveries(ws);
        await staffLab.flushMailbox(ws, mb);
        const list = await staffLab.mailApi(ws, 'u-staff', 'GET', '/threads?view=inbox');
        assert.equal(list.status, 200, JSON.stringify(list.body));
        const items = (list.body as { items: Array<{ id: string; subject: string }> }).items;
        const closedThread = items.find((item) => item.subject === 'Closed Case');
        assert.ok(closedThread, `Closed Case thread missing from ${JSON.stringify(items)}`);
        const closeRes = await staffLab.mailApi(ws, 'u-staff', 'POST', '/threads/update', {
          body: { ids: [closedThread.id], set: { caseClosed: true } },
        });
        assert.equal(closeRes.status, 200, JSON.stringify(closeRes.body));
        await staffLab.flushMailbox(ws, mb);
        await staffLab.advanceClock(3 * 366 * DAY);
        return { ws, mb };
      },
      execute: async () => {
        await staffLab.box(ws, mb).runMailboxAlarm();
      },
      recover: async () => {
        // Advance past 5m TIMER_LEASE_MS if execute crashed while holding the CASE_EXPIRY timer claim.
        await staffLab.advanceClock(6 * MINUTE);
        await staffLab.flushMailbox(ws, mb, 30);
        // Immediate case retention purge — only 1 sweeper alarm needed (no 30d grace!).
        await staffLab.sweeper(ws).runSweeperAlarm();
      },
      snapshot: async () => {
        const s = await staffLab.snapshotState(ws, mb);
        return {
          subjects: s.mailbox.messages.map((m) => m.subject),
          pendingReleases: s.mailbox.pendingReleases,
          flushed: s.mailbox.flushed,
          kofraObjectCount: s.storage.kofraObjectCount,
          liveHolders: s.sweeper.liveHolders,
        };
      },
    });
    printReport(reports, report);
    assert.deepEqual(report.counterexamples, []);
  } finally {
    await staffLab.close();
  }
});

function makeHtmlMime(options: {
  messageId: string;
  inReplyTo?: string;
  subject: string;
  to: string;
  html: string;
}): string {
  const headers = [
    `Message-ID: ${options.messageId}`,
    ...(options.inReplyTo ? [`In-Reply-To: ${options.inReplyTo}`, `References: ${options.inReplyTo}`] : []),
    'From: sender@example.net',
    `To: ${options.to}`,
    `Subject: ${options.subject}`,
    'Date: Tue, 01 Dec 2026 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${options.html}\r\n`;
}

test('crash-read-backgrounds: multi-message legacy CSS background scan stops after every row write 1..N and double-crash', async (t) => {
  const report = await lab.runSweep({
    name: 'read-backgrounds',
    signal: t.signal,
    setup: async (id) => {
      const ws = `ws-${id}`;
      const mb = `mb-${id}`;
      const userId = `u-${id}`;
      const domain = `${id}.example.test`;
      const to = `alice@${domain}`;
      await lab.seedWorkspace(ws, domain, [{ id: mb, userId, local: 'alice' }]);
      const rootMsgId = `<bg-1-${id}@example.test>`;
      await lab.ingestEmail(to, makeHtmlMime({
        messageId: rootMsgId,
        subject: 'Legacy CSS Thread',
        to,
        html: '<p style="background:url(https://example.test/bg-1.png)">First</p>',
      }));
      await lab.settleDeliveries(ws);
      await lab.advanceClock(1_000);
      await lab.ingestEmail(to, makeHtmlMime({
        messageId: `<bg-2-${id}@example.test>`,
        inReplyTo: rootMsgId,
        subject: 'Re: Legacy CSS Thread',
        to,
        html: '<p>Plain HTML without remote backgrounds</p>',
      }));
      await lab.settleDeliveries(ws);
      await lab.advanceClock(1_000);
      await lab.ingestEmail(to, makeHtmlMime({
        messageId: `<bg-3-${id}@example.test>`,
        inReplyTo: rootMsgId,
        subject: 'Re: Legacy CSS Thread',
        to,
        html: '<style>.hero{background-image:url(https://example.test/bg-3.png)}</style><div class="hero">Third</div>',
      }));
      await lab.settleDeliveries(ws);
      await lab.flushMailbox(ws, mb);
      const list = await lab.mailApi(ws, userId, 'GET', '/threads?view=inbox');
      assert.equal(list.status, 200, JSON.stringify(list.body));
      const items = (list.body as { items: Array<{ id: string }> }).items;
      assert.equal(items.length, 1, 'All three HTML messages must share one thread');
      await lab.box(ws, mb).forgetAllBackgrounds();
      return { ws, mb, userId, threadId: items[0].id };
    },
    execute: async ({ ws, userId, threadId }) => {
      await lab.mailApi(ws, userId, 'GET', `/threads/${threadId}`);
    },
    recover: async ({ ws, userId, threadId }) => {
      const res = await lab.mailApi(ws, userId, 'GET', `/threads/${threadId}`);
      if (lab.stopped) return;
      assert.equal(res.status, 200, JSON.stringify(res.body));
    },
    snapshot: async ({ ws, mb, userId, threadId }) => {
      const prevMode = lab.mode;
      lab.mode = 'off';
      try {
        const display = await lab.box(ws, mb).inspectDisplayBackgrounds();
        const thread = await lab.mailApi(ws, userId, 'GET', `/threads/${threadId}`);
        assert.equal(thread.status, 200, JSON.stringify(thread.body));
        const messages = ((thread.body as { messages: Array<{ text: string; remoteImages: boolean }> }).messages)
          .map((m) => ({ text: m.text.trim(), remoteImages: m.remoteImages }));
        return { display, messages };
      } finally {
        lab.mode = prevMode;
      }
    },
  });
  printReport(reports, report);
  assertStopIntegrity(report);
  assert.equal(report.baselineWrites.length, 3, 'Expected one mailbox_api_display update per legacy HTML message');
  const base = report.baselineState as {
    display: Array<{ snippet: string; remoteImages: number | null; backgroundsRead: number | null }>;
    messages: Array<{ text: string; remoteImages: boolean }>;
  };
  assert.deepEqual(base.display, [
    { snippet: 'First', remoteImages: 1, backgroundsRead: 1 },
    { snippet: 'Plain HTML without remote backgrounds', remoteImages: 0, backgroundsRead: 1 },
    { snippet: 'Third', remoteImages: 1, backgroundsRead: 1 },
  ]);
  assert.deepEqual(base.messages, [
    { text: 'First', remoteImages: true },
    { text: 'Plain HTML without remote backgrounds', remoteImages: false },
    { text: 'Third', remoteImages: true },
  ]);
  // Verify a repeat open performs zero durable writes now that backgroundsRead is persisted.
  const list = await lab.mailApi('ws-read-backgrounds-base', 'u-read-backgrounds-base', 'GET', '/threads?view=inbox');
  const threadId = (list.body as { items: Array<{ id: string }> }).items[0].id;
  lab.setMode('trace');
  const repeat = await lab.mailApi('ws-read-backgrounds-base', 'u-read-backgrounds-base', 'GET', `/threads/${threadId}`);
  const repeatWrites = [...lab.writes];
  lab.setMode('off');
  assert.equal(repeat.status, 200);
  assert.deepEqual(repeatWrites, [], 'Completed readBackgrounds must not rewrite mailbox_api_display on repeat opens');
  assert.deepEqual(report.counterexamples, []);
});
