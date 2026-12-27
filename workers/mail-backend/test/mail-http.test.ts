import assert from 'node:assert/strict';
import test from 'node:test';
import { defineConformance } from '../../../contracts/mail-api/src/conformance.ts';
import { createHttpMailService } from '../../../contracts/mail-api/src/http-client.ts';
import { isMailApiError } from '../../../contracts/mail-api/src/errors.ts';
import { ATTACHMENT_SEARCH_BOUNDARY } from '../src/mailbox-schema.ts';
import { startMailHttpFixture } from './fixtures/mail-http.ts';

defineConformance('mail API over HTTP in local workerd (M2-W)', startMailHttpFixture);
defineConformance('mail API over HTTP in local workerd, Drive save on', () => startMailHttpFixture({ drive: true }));

test('an existing alias whose local part contains =? can still be deleted', async () => {
  const fixture = await startMailHttpFixture();
  try {
    const admin = fixture.as('admin');
    const [mailbox] = (await admin.listMailboxes({})).items;
    assert.ok(mailbox);
    const legacy = `a=?b@${mailbox.primaryAddress.split('@')[1]}`;
    await fixture.directoryChange("INSERT INTO addresses VALUES (?, ?, 'mailbox', ?, 'alias', 'active')", legacy, 'w1', mailbox.id);
    await admin.deleteAlias(legacy);
    assert.equal((await fixture.directoryRows('SELECT 1 FROM addresses WHERE address_norm = ?', legacy)).length, 0);
  } finally { await fixture.close(); }
});

test('search phrases match within a filename, not across filenames', async () => {
  const fixture = await startMailHttpFixture();
  try {
    const deliver = (...names: string[]) => fixture.deliver({ from: { name: 'Sender', email: 'sender@example.net' }, to: [],
      subject: 'Attachments', text: 'Packing list',
      attachments: names.map(name => ({ name, type: 'text/plain', bytes: new Uint8Array([42]) })) });
    const split = await deliver('blue.pdf', 'train.txt');
    const same = await deliver('BLUE-train.pdf');
    const mail = fixture.as('member');
    const search = async (q: string) => (await mail.listThreads({ view: 'inbox', q })).items.map(({ id }) => id).sort();

    assert.deepEqual(await search('blue train'), [split.threadId, same.threadId].sort());
    assert.deepEqual(await search('"blue train"'), [same.threadId]);
    assert.deepEqual(await search('"blue pdf train"'), []);
    const contiguous = await deliver('blue.pdf-train.txt');
    assert.deepEqual(await search('"packing list" "blue pdf train"'), [contiguous.threadId]);
    assert.deepEqual(await search(`"pdf ${ATTACHMENT_SEARCH_BOUNDARY} train"`), []);
    assert.deepEqual(await search(ATTACHMENT_SEARCH_BOUNDARY), []);
    const long = await deliver(...Array.from({ length: 33 }, (_, i) => i + 'x'.repeat(248)), 'blueprint.txt', 'floor plan.pdf');
    for (const q of ['blueprint', '"blueprint.txt"', 'floor', '"floor plan.pdf"']) {
      assert.deepEqual(await search(q), [long.threadId], q);
    }
    assert.deepEqual(await search('"txt floor"'), []);
  } finally { await fixture.close(); }
});

test('search finds a word inside text that joins its words', async () => {
  const fixture = await startMailHttpFixture();
  try {
    const mail = fixture.as('member');
    const search = async (q: string) => (await mail.listThreads({ view: 'inbox', q })).items.map(({ id }) => id).sort();
    const deliver = async (subject: string, text = 'Notes', name = 'Sender', file?: string) => (await fixture.deliver({
      from: { name, email: 'sender@example.net' }, to: [], subject, text,
      ...(file && { attachments: [{ name: file, type: 'application/pdf', bytes: new Uint8Array([42]) }] }),
    })).threadId;
    const japanese = await deliver('明日の会議について', '来週の請求書を送ります。\n会議、資料', '山田太郎', '見積書最終版.pdf');
    const chinese = await deliver('会议纪要请查收');
    const korean = await deliver('회의록을 보내드립니다');
    const thai = await deliver('นัดประชุมวันจันทร์');
    const khmer = await deliver('ការប្រជុំថ្ងៃច័ន្ទ');
    await deliver('Invoices');
    // The first word is inside the subject's text. The phrase matches only through the index, across punctuation.
    const from = { name: 'Sender', email: 'sender@example.net' };
    const { threadId: mixed, messageId } = await fixture.deliver({ from, to: [], subject: '十二月分の納品書です', text: '見学、日程' });
    await fixture.deliver({ from, to: [], subject: 'Re: 十二月分の納品書です', text: '来月の交通費を精算', inReplyTo: messageId });
    for (const [q, found] of [
      ['納品書', mixed], ['"見学 日程"', mixed], ['納品書 "見学 日程"', mixed], ['"見学 日程" 納品書', mixed],
      ['納品書 "見学 日程" invoices', undefined], ['納品書 "会議 資料"', undefined], ['請求書 "見学 日程"', undefined],
      // All words must be in one message, not spread over its conversation.
      ['交通費', mixed], ['納品書 交通費', mixed], ['"見学 日程" 交通費', undefined],
      ['会議', japanese], ['"会議"', japanese], ['請求書', japanese], ['山田', japanese], ['見積書', japanese], ['最終版.pdf', japanese],
      ['会議 請求書 notfound', undefined], ['会議 請求書', japanese], ['pdf 会議', japanese], ['invoices 会議', undefined],
      // A phrase still matches across punctuation, as it does for words with spaces.
      ['"会議 資料"', japanese], ['纪要', chinese], ['회의록', korean], ['회의', korean], ['ประชุม', thai], ['ប្រជុំ', khmer], ['会議室', undefined],
    ] as const) assert.deepEqual(await search(q), found ? [found] : [], q);
    // Words with spaces keep matching whole words only.
    assert.deepEqual(await search('invoice'), []);
    // The longest queries of one-character words stay within the storage limit on bound values.
    assert.deepEqual(await search(Array(128).fill('会').join(' ')), [japanese, chinese].sort());
    const characters = Array.from({ length: 128 }, (_, i) => String.fromCodePoint(0x5000 + i));
    const many = await deliver('漢字表', characters.join(''));
    assert.deepEqual(await search(characters.join(' ')), [many]);
  } finally { await fixture.close(); }
});

test('the interactive demo mints fresh content URLs after its initial clock expires', async () => {
  const fixture = await startMailHttpFixture({ demo: true, startedAt: Date.now() - 660_000 });
  try {
    const mail = fixture.as('demo');
    const plan = (await mail.listThreads({ view: 'inbox' })).items.find(({ subject }) => subject === 'Floor plan revisions');
    assert.ok(plan);
    const { messages: [message] } = await mail.getThread(plan.id);
    const body = await mail.getBodyUrl(message.id, { remoteImages: false });
    assert.ok(Date.parse(body.expiresAt) > Date.now());
    assert.equal((await fetch(body.url)).status, 200);
  } finally { await fixture.close(); }
});

test('a received file with a very long name keeps its extension in the list, the search and the download', async () => {
  const contentOrigin = 'http://localhost:41998';
  const fixture = await startMailHttpFixture({ realContent: { appOrigin: 'http://127.0.0.1:41999', contentOrigin } });
  try {
    const mail = fixture.as('member');
    const name = `${'四半期事業計画の進捗報告'.repeat(8)}提出用.pdf`;
    const { threadId, messageId } = await fixture.deliver({ from: { name: 'Sender', email: 'sender@example.net' }, to: [],
      subject: 'Report', text: 'Attached.', attachments: [{ name, type: 'application/pdf', bytes: new Uint8Array([42]) }] });
    const { messages: [{ attachments: [file] }] } = await mail.getThread(threadId);
    assert.ok(Buffer.byteLength(name) > 255 && Buffer.byteLength(file.name) <= 255);
    assert.match(file.name, /^四半期事業計画.*\.pdf$/);
    assert.deepEqual((await mail.listThreads({ view: 'inbox', q: 'pdf' })).items.map(({ id }) => id), [threadId]);
    const { url } = await mail.getAttachmentUrl(messageId, file.part);
    const download = await fixture.fetchContent!(new URL(url).pathname);
    assert.equal(download.status, 200);
    assert.equal(decodeURIComponent(download.headers.get('content-disposition')!.split("filename*=UTF-8''")[1]), file.name);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), new Uint8Array([42]));
  } finally { await fixture.close(); }
});

test('directory creates replay by key and reject changed payloads before field validation', async () => {
  const fixture = await startMailHttpFixture();
  try {
    const admin = fixture.as('admin');
    const input = { name: 'replay.example.com', kind: 'secondary' as const };
    const changed = { ...input, unknown: true };
    const options = { idempotencyKey: 'create-directory-domain' };
    const created = await admin.addDomain(input, options);
    assert.deepEqual(await admin.addDomain(input, options), created);
    await assert.rejects(admin.addDomain(changed, options), (error) => isMailApiError(error, 'idempotency_key_reused'));
    await assert.rejects(admin.addDomain(changed, { idempotencyKey: 'invalid' }), (error) => isMailApiError(error, 'unknown_field'));
    assert.equal((await admin.listDomains()).items.filter(({ name }) => name === input.name).length, 1);
  } finally { await fixture.close(); }
});

test('directory writers reject plus-tagged mailboxes and aliases that would route to another owner', async () => {
  const fixture = await startMailHttpFixture();
  try {
    const admin = fixture.as('admin');
    const { mailbox } = await admin.getSession();
    assert.ok(mailbox);
    const { user } = await fixture.as('newAdmin').getSession();
    const otherOwnersAddress = 'member+claim@example.com';
    await assert.rejects(admin.createAlias({ mailboxId: mailbox.id, address: otherOwnersAddress, sendAs: false },
      { idempotencyKey: 'tagged-alias' }), (error) => isMailApiError(error, 'invalid_request'));
    await assert.rejects(admin.createMailbox({ primaryAddress: otherOwnersAddress, displayName: 'New', ownerUserId: user.id },
      { idempotencyKey: 'tagged-mailbox' }), (error) => isMailApiError(error, 'invalid_request'));
  } finally { await fixture.close(); }
});

test('a legacy allowed primary works for compose but not sending', async () => {
  const fixture = await startMailHttpFixture({ send: true });
  try {
    const mail = fixture.as('member');
    const { mailbox } = await mail.getSession();
    assert.ok(mailbox);
    const from = mailbox.primaryAddress;
    await fixture.directoryChange('UPDATE addresses SET send_as_policy = ? WHERE address_norm = ?', 'allowed', from);
    assert.equal((await mail.listIdentities()).items.find((identity) => identity.primary)?.sendAs, 'pending');
    assert.equal((await mail.getSettings()).defaultFrom, from);
    const draft = await mail.createDraft({ from, to: [{ email: 'recipient@example.net' }], cc: [], bcc: [], subject: '', body: '', attachments: [] },
      { idempotencyKey: 'legacy-primary-draft' });
    assert.equal(draft.from, from);
    await assert.rejects(mail.sendDraft(draft.id, { idempotencyKey: 'legacy-primary-send', ifMatch: draft.revision }),
      (error) => isMailApiError(error, 'invalid_sender'));
  } finally { await fixture.close(); }
});

test('drafts can use a pending send-as alias but settings still require an active identity', async () => {
  const fixture = await startMailHttpFixture();
  try {
    const member = fixture.as('member');
    const { mailbox } = await member.getSession();
    assert.ok(mailbox);
    const alias = await fixture.as('admin').createAlias({ mailboxId: mailbox.id, address: 'pending@example.com', sendAs: true },
      { idempotencyKey: 'register-pending-alias' });
    assert.equal(alias.sendAs, 'pending');
    const input = { from: alias.address, to: [], cc: [], bcc: [], subject: '', body: '', attachments: [] };
    const draft = await member.createDraft(input, { idempotencyKey: 'create-with-pending' });
    assert.equal(draft.from, alias.address);
    const replaced = await member.replaceDraft(draft.id, { ...input, subject: 'Draft in progress' }, { ifMatch: draft.revision });
    assert.equal(replaced.from, alias.address);
    await assert.rejects(member.updateSettings({ defaultFrom: alias.address }), (error) => isMailApiError(error, 'invalid_sender'));
  } finally { await fixture.close(); }
});

test('content is not served from the API origin and a transfer revokes the old URL', async () => {
  const fixture = await startMailHttpFixture();
  try {
    const member = fixture.as('member');
    const { mailbox } = await member.getSession();
    assert.ok(mailbox);
    const { messageId, threadId } = await fixture.deliver({ from: { name: 'Sender', email: 'sender@example.net' }, to: [],
      subject: 'Attachment', text: 'Body', attachments: [{ name: 'note.txt', type: 'text/plain', bytes: new Uint8Array([42]) }] });
    const { part } = (await member.getThread(threadId)).messages[0].attachments[0];
    const { url } = await member.getAttachmentUrl(messageId, part);
    assert.equal(new URL(url).origin, fixture.contentOrigin);
    assert.equal((await fetch(new URL(new URL(url).pathname, fixture.origin))).status, 404);
    const before = await fetch(url);
    assert.equal(before.status, 200);
    assert.match(before.headers.get('content-disposition')!, /^attachment;/);
    assert.deepEqual(new Uint8Array(await before.arrayBuffer()), new Uint8Array([42]));
    const nextOwner = (await fixture.as('newAdmin').getSession()).user.id;
    await fixture.as('admin').updateMailbox(mailbox.id, { ownerUserId: nextOwner });
    const after = await fetch(url);
    assert.equal(after.status, 404);
    assert.equal(await after.text(), '');
  } finally { await fixture.close(); }
});

test('a mailbox reassignment between validation and execution blocks retained reads and writes', async t => {
  const fixture = await startMailHttpFixture({ drive: true });
  t.after(() => fixture.close());
  const { threadId, messageId } = await fixture.deliver({
    from: { name: 'Sender', email: 'sender@example.net' }, to: [], subject: 'Orchid', text: 'Notes', html: '<p>Notes</p>',
    attachments: [{ name: 'plan.txt', type: 'text/plain', bytes: new Uint8Array([42]) }],
  }, 'other');
  const { messages: [message] } = await fixture.as('other').getThread(threadId);
  const [{ part }] = message.attachments;
  const owner = await fixture.as('member').getSession();
  const mail = createHttpMailService({
    baseUrl: fixture.origin + '/api/v1',
    expectedMailbox: () => owner,
    fetch: (input, init) => {
      const request = new Request(input, init);
      request.headers.set('x-fixture-account', 'member');
      if (request.method !== 'GET') request.headers.set('origin', fixture.origin);
      return fetch(request);
    },
  });
  const search = () => mail.listThreads({ view: 'all', q: 'orchid' });
  assert.deepEqual((await search()).items, []);
  await mail.getSession();
  await fixture.directoryChange("UPDATE mailboxes SET user_id = 'unassigned' WHERE user_id = 'member'");
  await fixture.directoryChange("UPDATE mailboxes SET user_id = 'member' WHERE user_id = 'other'");
  for (const operation of [
    search, () => mail.listViews(), () => mail.listLabels(), () => mail.getThread(threadId),
    () => mail.getBodyUrl(messageId, { remoteImages: false }), () => mail.getAttachmentUrl(messageId, part),
    () => mail.saveAttachmentToDrive(messageId, part, { idempotencyKey: 'save-plan' }),
  ]) {
    await assert.rejects(operation(), error => isMailApiError(error, 'forbidden'));
  }
  for (const set of [{ unread: false }, { folder: 'trash' as const }]) {
    await assert.rejects(mail.updateThreads({ ids: [threadId], set }), error => isMailApiError(error, 'forbidden'));
  }
  const [untouched] = (await fixture.as('member').listThreads({ view: 'inbox', q: 'orchid' })).items;
  assert.equal(untouched.id, threadId);
  assert.equal(untouched.unread, true);
  await fixture.directoryChange("UPDATE mailboxes SET user_id = 'other' WHERE user_id = 'member'");
  await fixture.directoryChange("UPDATE mailboxes SET user_id = 'member' WHERE user_id = 'unassigned'");
  assert.deepEqual((await search()).items, []);
});
