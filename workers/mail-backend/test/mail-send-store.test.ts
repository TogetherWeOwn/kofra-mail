import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import type { SendRecord } from '../src/mail-journal.ts';

type Store = typeof import('../src/mailbox-send-store.ts');
let store: Store;
before(async () => {
  // The module's dependencies use TypeScript syntax that plain type stripping does not run.
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('../src/mailbox-send-store.ts', import.meta.url))],
    bundle: true, format: 'esm', platform: 'neutral', write: false });
  store = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as Store;
});

const MAX_DATE = 8.64e15;
const at = Date.UTC(2026, 10, 26);
const record = (patch: Partial<SendRecord> = {}): SendRecord => ({
  id: '01KBN8ZJ7G0000000000000000', draftId: 'draft-1', createdAt: at, undoUntil: at + 10_000, dateAt: at + 10_000, undoSeconds: 10,
  messageId: '<01kbn8zj7g0000000000000000@example.com>', boundary: '=_km_01kbn8zj7g0000000000000000',
  ownerUserId: 'member', from: { email: 'member@example.com', name: '' }, replyTo: [], builderVersion: 1,
  draft: { rawKey: `raw/${'a'.repeat(64)}/01KBN8ZJ7G0000000000000001`, holder: 'draft:scope:draft-1:1', revision: 'revision-1', updatedAt: at },
  attachmentKeys: [], uploadIds: [], recipients: [{ field: 'to' as const, email: 'friend@example.net' }], parts: [], ...patch,
});

test('a send record with every time inside the Date range is accepted and renders', () => {
  store.checkSendRecord(record());
  const edge = record({ createdAt: MAX_DATE, undoUntil: MAX_DATE, dateAt: MAX_DATE, draft: { ...record().draft, updatedAt: MAX_DATE } });
  store.checkSendRecord(edge);
  const row = { id: edge.id, draftId: edge.draftId, state: 'pending' as const, createdAt: edge.createdAt, undoUntil: edge.undoUntil,
    holder: edge.draft.holder, record: edge, createdSeq: 1, releaseSeq: null, queuedSeq: null, terminalSeq: null, messageId: null,
    reason: null, finishPending: false };
  assert.equal(store.wireSend(row, [], 1, at).undoUntil, new Date(MAX_DATE).toISOString());
});

test('a terminal send state is reported only once a publish covers it, so a restore cannot take it back', () => {
  const sent = { id: record().id, draftId: 'draft-1', state: 'sent' as const, createdAt: at, undoUntil: at + 10_000, holder: record().draft.holder,
    record: record(), createdSeq: 1, releaseSeq: 2, queuedSeq: 3, terminalSeq: 4, messageId: null, reason: null, finishPending: false };
  assert.equal(store.wireSend(sent, [], 3, at).state, 'sending');
  assert.equal(store.wireSend(sent, [], 4, at).state, 'sent');
  const undone = { ...sent, state: 'cancelled' as const, releaseSeq: null, queuedSeq: null, terminalSeq: 2 };
  assert.equal(store.wireSend(undone, [], 1, at).state, 'pending');
});

test('a send record with more than one Reply-To address is refused', () => {
  const malformed = { ...record(), replyTo: [{ email: 'first@example.com' }, { email: 'second@example.com' }] };
  assert.throws(() => store.checkSendRecord(malformed as unknown as SendRecord), /Invalid send record/);
});

test('malformed consumer state is refused before it can enter the state or a replay', () => {
  store.checkDispatch(store.NEW_DISPATCH);
  for (const patch of [{ providerWait: -1 }, { graceUntil: at, graceReason: null }]) {
    assert.throws(() => store.checkDispatch({ ...store.NEW_DISPATCH, ...patch }), /Invalid send dispatch state/, JSON.stringify(patch));
  }
});

test('a send record refuses malformed frozen wire values', () => {
  for (const boundary of ['=_km_bad"value', `=_km_${'x'.repeat(66)}`, '=_km_bad\r\n']) {
    assert.throws(() => store.checkSendRecord(record({ boundary })), /Invalid send record/);
  }
  for (const messageId of ['bare@example.com', '<first@example.com> <second@example.com>', '<hello\r\n@example.com>']) {
    assert.throws(() => store.checkSendRecord(record({ messageId })), /Invalid send record/);
  }
});

for (const [field, patch] of [
  ['createdAt', { createdAt: MAX_DATE + 1 }],
  ['undoUntil and dateAt', { undoUntil: MAX_DATE + 1, dateAt: MAX_DATE + 1 }],
  ['draft.updatedAt', { draft: { ...record().draft, updatedAt: MAX_DATE + 1 } }],
] as const) {
  test(`a send record with ${field} past the Date range is refused`, () => {
    assert.throws(() => store.checkSendRecord(record(patch)), /Invalid send record/);
  });
}
