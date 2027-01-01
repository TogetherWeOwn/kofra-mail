import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Identity, Message, Session, Settings } from '@riaklo/mail-contract';
import {
  composeDraft,
  createQuoteHistory,
  createTruncatedQuoteTracker,
  messageText,
  quoteMessage,
  toQuotableMessage,
  type ComposedDraft,
  type MessageText,
  type QuotableMessage,
} from './compose-quote.ts';

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const identities: Identity[] = [
  { email: 'alex@example.com', name: 'Alex Morgan', kind: 'primary', primary: true, sendAs: 'active' },
  { email: 'hello@example.com', name: 'Alex Hello', kind: 'alias', primary: false, sendAs: 'active' },
  { email: 'pending@example.com', name: 'Pending', kind: 'alias', primary: false, sendAs: 'pending' },
];

const preferences: Settings = {
  signature: 'Regards, Alex',
  undoSeconds: 10,
  defaultFrom: 'alex@example.com',
  replyFromReceivedAddress: true,
};

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg_1',
    threadId: 'thr_1',
    folder: 'inbox',
    unread: false,
    starred: false,
    labelIds: [],
    sent: false,
    from: { name: 'Mira Chen', email: 'mira@example.net' },
    to: [{ name: 'Alex Morgan', email: 'hello@example.com' }],
    cc: [],
    date: '2026-12-20T10:00:00.000Z',
    receivedAt: '2026-12-20T10:00:00.000Z',
    subject: 'Long plain message',
    text: 'Preview of long plain message\nMessage line.',
    textTruncated: false,
    hasHtml: false,
    remoteImages: false,
    size: 128,
    attachments: [],
    verdict: { level: 'none', reasons: [] },
    ...overrides,
  };
}

function makeSession(userId: string, workspaceId: string, mailboxId?: string): Pick<Session, 'user' | 'workspace' | 'mailbox'> {
  return {
    user: { id: userId, name: 'Alex Morgan' },
    ...(mailboxId ? { mailbox: { id: mailboxId, primaryAddress: 'alex@example.com' } } : {}),
    workspace: { id: workspaceId, role: 'member' },
  };
}

const formatDate = () => 'Dec 20';

test('types force callers to narrow on truncation before reading quoted text', () => {
  const checks: [
    Exact<keyof MessageText, 'truncated'>,
    Exact<Message extends QuotableMessage ? true : false, false>,
    Exact<keyof ComposedDraft, 'quotedTextTruncated'>,
  ] = [true, true, true];
  assert.deepEqual(checks, [true, true, true]);
});

test('forwarding a truncated message flags the draft and quotes the preview, while a short message stays unflagged', () => {
  const longMessage = makeMessage({
    id: 'msg_long',
    subject: 'Long plain message',
    text: 'Preview of long plain message\nCut line',
    textTruncated: true,
    attachments: [{ part: 1, name: 'notes.txt', type: 'text/plain', size: 10, inline: false }],
  });
  const forwardedLong = composeDraft(
    { mode: 'forward', message: toQuotableMessage(longMessage) },
    identities,
    preferences,
    formatDate,
  );
  if (!forwardedLong.quotedTextTruncated) assert.fail('expected truncated forward draft');
  assert.equal(forwardedLong.sourceMessageId, 'msg_long');
  assert.equal(forwardedLong.preview.subject, 'Fwd: Long plain message');
  assert.equal(forwardedLong.preview.forwardOf, 'msg_long');
  assert.equal(forwardedLong.preview.inReplyTo, undefined);
  assert.equal(
    forwardedLong.preview.body,
    '\n\nRegards, Alex\n\nForwarded message from Mira Chen <mira@example.net>\n> Preview of long plain message\n> Cut line',
  );
  assert.deepEqual(forwardedLong.preview.attachments, [
    { kind: 'message', messageId: 'msg_long', part: 1, name: 'notes.txt', type: 'text/plain', size: 10 },
  ]);

  const shortMessage = makeMessage({
    id: 'msg_short',
    subject: 'Fwd: Project schedule',
    text: 'Project schedule',
    textTruncated: false,
  });
  const forwardedShort = composeDraft(
    { mode: 'forward', message: toQuotableMessage(shortMessage) },
    identities,
    preferences,
    formatDate,
  );
  if (forwardedShort.quotedTextTruncated) assert.fail('expected unflagged forward draft');
  assert.equal(forwardedShort.full.subject, 'Fwd: Project schedule');
  assert.equal(forwardedShort.full.forwardOf, 'msg_short');
  assert.equal(
    forwardedShort.full.body,
    '\n\nRegards, Alex\n\nForwarded message from Mira Chen <mira@example.net>\n> Project schedule',
  );
});

test('replying to a truncated message flags the draft and preserves reply routing', () => {
  const truncatedReplyTarget = makeMessage({
    id: 'msg_reply_long',
    subject: 'Status update',
    text: 'First part',
    textTruncated: true,
    replyTo: [{ name: 'Reply Target', email: 'reply@example.net' }],
  });
  const replied = composeDraft(
    { mode: 'reply', message: toQuotableMessage(truncatedReplyTarget) },
    identities,
    preferences,
    formatDate,
  );
  if (!replied.quotedTextTruncated) assert.fail('expected truncated reply draft');
  assert.equal(replied.sourceMessageId, 'msg_reply_long');
  assert.equal(replied.preview.from, 'hello@example.com');
  assert.deepEqual(replied.preview.to, [{ name: 'Reply Target', email: 'reply@example.net' }]);
  assert.equal(replied.preview.subject, 'Re: Status update');
  assert.equal(replied.preview.inReplyTo, 'msg_reply_long');
  assert.equal(replied.preview.forwardOf, undefined);
  assert.deepEqual(replied.preview.attachments, []);
  assert.equal(
    replied.preview.body,
    '\n\nRegards, Alex\n\nOn Dec 20, Mira Chen wrote:\n> First part',
  );

  const sentCopy = makeMessage({
    id: 'msg_sent',
    sent: true,
    subject: 'Re: Follow up',
    from: { name: 'Alex Morgan', email: 'hello@example.com' },
    to: [{ name: 'Friend', email: 'friend@example.net' }, { name: 'Second', email: 'second@example.net' }],
    text: 'Sent text',
    textTruncated: false,
  });
  const repliedSent = composeDraft(
    { mode: 'reply', message: toQuotableMessage(sentCopy) },
    identities,
    { ...preferences, replyFromReceivedAddress: false },
    formatDate,
  );
  if (repliedSent.quotedTextTruncated) assert.fail('expected unflagged sent reply');
  assert.equal(repliedSent.full.from, 'hello@example.com');
  assert.deepEqual(repliedSent.full.to, [{ name: 'Friend', email: 'friend@example.net' }]);
  assert.equal(repliedSent.full.subject, 'Re: Follow up');

  const blank = composeDraft(undefined, identities, preferences, formatDate);
  if (blank.quotedTextTruncated) assert.fail('expected unflagged blank draft');
  assert.equal(blank.full.body, '\n\nRegards, Alex');
  assert.equal(blank.full.from, 'alex@example.com');
});

test('quoteMessage and messageText preserve the truncation discriminant', () => {
  const truncated = messageText({ text: 'cut', textTruncated: true });
  assert.deepEqual(truncated, { truncated: true, preview: 'cut' });
  const quotedCut = quoteMessage('forward', { date: '2026-12-20T10:00:00.000Z', from: { name: 'Mira', email: 'm@example.net' }, text: truncated }, formatDate);
  if (!quotedCut.truncated) assert.fail('expected truncated quote');
  assert.equal(quotedCut.preview, '\n\nForwarded message from Mira <m@example.net>\n> cut');

  const whole = messageText({ text: 'whole', textTruncated: false });
  assert.deepEqual(whole, { truncated: false, full: 'whole' });
  const quotedWhole = quoteMessage('reply', { date: '2026-12-20T10:00:00.000Z', from: { name: 'Mira', email: 'm@example.net' }, text: whole }, formatDate);
  if (quotedWhole.truncated) assert.fail('expected whole quote');
  assert.equal(quotedWhole.full, '\n\nOn Dec 20, Mira wrote:\n> whole');
});

test('only nonempty lines from the source preview count, with or without a quote prefix', () => {
  const tracker = createTruncatedQuoteTracker();
  const session = makeSession('u1', 'w1', 'mb1');
  tracker.remember(session, 'first', 'Opening line\r\n\r\n> Nested quote\nLast line');
  tracker.remember(session, 'second', 'Other message');
  const matches = (body: string) => tracker.isQuotedTruncated(session, { inReplyTo: 'first', body });

  assert.equal(matches('My reply\nLast line'), true);
  assert.equal(matches('  > Opening line'), true);
  assert.equal(matches('> > Nested quote'), true);
  assert.equal(matches('> Other message'), false);
  assert.equal(tracker.isQuotedTruncated(session, { forwardOf: 'second', inReplyTo: 'first', body: 'Last line' }), true);
  assert.equal(matches('My reply\n> \n'), false);
  assert.equal(matches('> my own words'), false);
  assert.equal(matches('> Last line'), true);
});

test('truncated quote tracker persists across draft reopen and same-mailbox recovery, and clears across mailboxes or clear()', () => {
  const tracker = createTruncatedQuoteTracker();
  const mailboxA = makeSession('u1', 'w1', 'mb1');
  const mailboxAUnconfirmed = makeSession('u1', 'w1', undefined);
  const mailboxB = makeSession('u1', 'w1', 'mb2');

  const forward = { forwardOf: 'msg_long', body: '> long' };
  tracker.observe(mailboxA, [
    { id: 'msg_short', text: 'short', textTruncated: false },
    { id: 'msg_long', text: 'long', textTruncated: true },
  ]);

  assert.equal(tracker.isQuotedTruncated(mailboxA, forward), true);
  assert.equal(tracker.isQuotedTruncated(mailboxA, { inReplyTo: 'msg_long', body: 'long' }), true);
  assert.equal(tracker.isQuotedTruncated(mailboxA, { forwardOf: 'msg_short', body: '> short' }), false);
  assert.equal(tracker.isQuotedTruncated(mailboxA, { body: '> long' }), false);

  tracker.sync(undefined);
  assert.equal(tracker.isQuotedTruncated(undefined, forward), false);
  tracker.sync(mailboxAUnconfirmed);
  assert.equal(tracker.isQuotedTruncated(mailboxAUnconfirmed, forward), false);
  tracker.sync(mailboxA);
  assert.equal(tracker.isQuotedTruncated(mailboxA, forward), true);

  tracker.sync(mailboxB);
  assert.equal(tracker.isQuotedTruncated(mailboxB, forward), false);
  assert.equal(tracker.isQuotedTruncated(mailboxA, forward), false);

  tracker.remember(mailboxB, 'msg_b', 'long');
  assert.equal(tracker.isQuotedTruncated(mailboxB, { forwardOf: 'msg_b', body: '> long' }), true);
  tracker.clear();
  assert.equal(tracker.isQuotedTruncated(mailboxB, { forwardOf: 'msg_b', body: '> long' }), false);
});

test('inserting identical text next to a quote does not move its identity onto the copy', () => {
  const history = createQuoteHistory();
  const both = history.edit([[0, 4]], 'same', 'samesame', 4);
  assert.deepEqual(both, [[4, 8]]);
  const removed = history.edit(both, 'samesame', 'same', 4);
  assert.deepEqual(removed, []);
  assert.deepEqual(history.edit(removed, 'same', 'samesame', 4, 'historyUndo'), both);
  assert.deepEqual(history.edit(both, 'samesame', 'same', 0, 'historyUndo'), [[0, 4]]);
  assert.deepEqual(history.edit([[0, 4]], 'same', 'samesame', 4, 'historyRedo'), both);
  assert.deepEqual(history.edit(both, 'samesame', 'same', 4, 'historyRedo'), []);
});

test('only original fragments count after editing inside a quote', () => {
  const history = createQuoteHistory();
  const split = history.edit([[2, 6]], '> abcd', '> ab!cd', 5);
  const partial = history.edit(split, '> ab!cd', '> !cd', 2);
  assert.deepEqual(partial, [[3, 5]]);
  assert.deepEqual(history.edit(partial, '> !cd', '> !', 3), []);
});

test('saved quote positions are specific to the mailbox, draft and revision', () => {
  const tracker = createTruncatedQuoteTracker();
  const session = makeSession('u1', 'w1', 'mb1');
  tracker.remember(session, 'source', 'same');
  const draft = { id: 'draft', revision: 'r1', inReplyTo: 'source', body: 'same' };
  tracker.save(session, draft, []);
  assert.deepEqual(tracker.open(session, draft), []);
  assert.deepEqual(tracker.open(session, { ...draft, revision: 'r2' }), [[0, 4]]);
  assert.deepEqual(tracker.open(session, { ...draft, id: 'other' }), [[0, 4]]);
  tracker.sync(makeSession('u1', 'w1', 'mb2'));
  tracker.remember(session, 'source', 'same');
  assert.deepEqual(tracker.open(session, draft), [[0, 4]]);
});
