import type { Draft, DraftAttachment, DraftInput, Id, Identity, Message, Session, Settings } from '@riaklo/mail-contract';

export type MessageText =
  | { readonly truncated: false; readonly full: string }
  | { readonly truncated: true; readonly preview: string };

export type QuotableMessage = Omit<Message, 'text' | 'textTruncated'> & {
  readonly text: MessageText;
};

export type ComposeMode = 'reply' | 'forward';

export type NewComposeDraft = Omit<DraftInput, 'attachments'> & { attachments: DraftAttachment[] };

export type ComposedDraft =
  | { readonly quotedTextTruncated: false; readonly full: NewComposeDraft }
  | { readonly quotedTextTruncated: true; readonly sourceMessageId: Id; readonly preview: NewComposeDraft };

export function messageText(message: Pick<Message, 'text' | 'textTruncated'>): MessageText {
  return message.textTruncated
    ? { truncated: true, preview: message.text }
    : { truncated: false, full: message.text };
}

export function toQuotableMessage(message: Message): QuotableMessage {
  const { text, textTruncated, ...rest } = message;
  return { ...rest, text: messageText({ text, textTruncated }) };
}

export function quoteMessage(
  mode: ComposeMode,
  message: Pick<QuotableMessage, 'date' | 'from' | 'text'>,
  formatDate: (date: Date) => string,
): MessageText {
  const header = mode === 'reply'
    ? `On ${formatDate(new Date(message.date))}, ${message.from.name} wrote:`
    : `Forwarded message from ${message.from.name} <${message.from.email}>`;
  const format = (raw: string) => `\n\n${header}\n${raw.split('\n').map((line) => `> ${line}`).join('\n')}`;
  return message.text.truncated
    ? { truncated: true, preview: format(message.text.preview) }
    : { truncated: false, full: format(message.text.full) };
}

export function composeDraft(
  event: { mode: ComposeMode; message: QuotableMessage } | undefined,
  identities: readonly Identity[],
  preferences: Settings,
  formatDate: (date: Date) => string,
): ComposedDraft {
  const active = identities.filter((identity) => identity.sendAs === 'active');
  const isOwn = (email: string) => active.some((identity) => identity.email.toLowerCase() === email.toLowerCase());
  const message = event?.message;
  const reply = event?.mode === 'reply';
  const prefix = reply ? 'Re:' : 'Fwd:';
  const subject = message ? (message.subject.toLowerCase().startsWith(prefix.toLowerCase()) ? message.subject : `${prefix} ${message.subject}`) : '';
  const signature = preferences.signature ? `\n\n${preferences.signature}` : '';
  const to = message && reply ? (message.sent ? message.to.slice(0, 1) : message.replyTo?.length ? message.replyTo : [message.from]) : [];
  const preferred = message?.sent && reply ? message.from : message && reply && preferences.replyFromReceivedAddress ? [...message.to, ...message.cc].find((address) => isOwn(address.email)) : undefined;
  const from = active.find((identity) => identity.email.toLowerCase() === preferred?.email.toLowerCase())?.email ?? preferences.defaultFrom;
  const base: Omit<NewComposeDraft, 'body'> = {
    from, to, cc: [], bcc: [], subject,
    inReplyTo: reply ? message?.id : undefined,
    forwardOf: reply ? undefined : message?.id,
    attachments: message && !reply
      ? message.attachments.map(({ part, name, type, size }): DraftAttachment => ({ kind: 'message', messageId: message.id, part, name, type, size }))
      : [],
  };
  if (!event) return { quotedTextTruncated: false, full: { ...base, body: signature } };
  const quoted = quoteMessage(event.mode, event.message, formatDate);
  if (quoted.truncated) {
    return {
      quotedTextTruncated: true,
      sourceMessageId: event.message.id,
      preview: { ...base, body: signature + quoted.preview },
    };
  }
  return { quotedTextTruncated: false, full: { ...base, body: signature + quoted.full } };
}

type MailboxScope = { userId: Id; workspaceId: Id; mailboxId: Id };
type TrackerSession = Pick<Session, 'user' | 'workspace' | 'mailbox'>;
type QuotedSource = Pick<Draft, 'forwardOf' | 'inReplyTo' | 'body'>;
type SavedQuote = Pick<Draft, 'id' | 'revision' | 'forwardOf' | 'inReplyTo'>;

function mailboxScope(session: TrackerSession | undefined): MailboxScope | undefined {
  return session?.mailbox
    ? { userId: session.user.id, workspaceId: session.workspace.id, mailboxId: session.mailbox.id }
    : undefined;
}

function sameScope(a: MailboxScope | undefined, b: MailboxScope | undefined): boolean {
  return !!a && !!b && a.userId === b.userId && a.workspaceId === b.workspaceId && a.mailboxId === b.mailboxId;
}

// FNV-1a lets the mailbox tracker compare lines without keeping the original text.
function lineFingerprint(line: string): number {
  let hash = 2166136261;
  for (let i = 0; i < line.length; i++) hash = Math.imul(hash ^ line.charCodeAt(i), 16777619);
  return hash;
}

export type QuoteRange = readonly [number, number];

// Native undo can group several inputs. Only reuse a previous position on a
// history event, never when the user types identical text.
export function createQuoteHistory() {
  type Entry = { fingerprint: number; ranges: QuoteRange[] };
  const undo: Entry[] = [];
  const redo: Entry[] = [];
  function edit(ranges: QuoteRange[], before: string, after: string, caret: number, type?: string, selectionStart?: number) {
    if (!ranges.length && !undo.length && !redo.length) return ranges;
    const current = { fingerprint: lineFingerprint(before), ranges };
    if (type === 'historyUndo' || type === 'historyRedo') {
      const [from, to] = type === 'historyUndo' ? [undo, redo] : [redo, undo];
      const target = lineFingerprint(after);
      const index = from.findLastIndex(entry => entry.fingerprint === target);
      if (index >= 0) {
        to.push(current);
        return from.splice(index)[0].ranges;
      }
    }
    undo.push(current);
    redo.length = 0;
    return editQuote(ranges, before, after, caret, selectionStart);
  }
  return { edit, clear() { undo.length = redo.length = 0; } };
}

function editQuote(ranges: QuoteRange[], before: string, after: string, caret: number, selectionStart = caret): QuoteRange[] {
  // The caret disambiguates deletion when adjacent lines are identical.
  const delta = after.length - before.length;
  let end = before.length;
  while (end + delta > caret && end > 0 && before[end - 1] === after[end + delta - 1]) end--;
  let start = 0;
  const limit = Math.min(end, caret, selectionStart);
  while (start < limit && before[start] === after[start]) start++;

  const result: QuoteRange[] = [];
  function retain(left: number, right: number) {
    if (left < right && /[^\s>]/.test(after.slice(left, right))) result.push([left, right]);
  }
  // Bulk edits can strip every prefix or move a complete quoted line.
  if (delta < 0 && end + delta === after.length && after === before.replace(/^> ?/gm, '')) {
    const offset = (index: number) => before.slice(0, index).replace(/^> ?/gm, '').length;
    for (const [left, right] of ranges) retain(offset(left), offset(right));
    return result;
  }
  if (!start && end === before.length && after.includes('> ')) {
    const lines = new Set(ranges.flatMap(([left, right]) => before.slice(left, right).split(/\n(?:> )?/)));
    for (const match of after.matchAll(/^> (.+)$/gm)) {
      if (lines.has(match[1])) retain(match.index + 2, match.index + match[0].length);
    }
    return result;
  }
  // Exclude inserted text even inside the block. Only original content counts.
  for (const [left, right] of ranges) {
    retain(left, Math.min(right, start));
    retain(Math.max(left, end) + delta, right + delta);
  }
  return result;
}

export function createTruncatedQuoteTracker() {
  let owner: MailboxScope | undefined;
  const previews = new Map<Id, { lines: Set<number>; length: number }>();
  const saved = new Map<Id, { revision: string; ranges: QuoteRange[] }>();

  function sync(session: TrackerSession | undefined) {
    const next = mailboxScope(session);
    if (next && !sameScope(owner, next)) {
      owner = next;
      previews.clear();
      saved.clear();
    }
  }

  function remember(session: TrackerSession | undefined, messageId: Id, preview: string) {
    if (!session?.mailbox) return;
    sync(session);
    if (previews.has(messageId)) return;
    const raw = preview.split('\n');
    const lines = new Set(raw.map(line => line.trim()).filter(Boolean).map(lineFingerprint));
    // quoteMessage prefixes each line with "> ".
    previews.set(messageId, { lines, length: preview.length + 2 * raw.length });
  }

  function observe(session: TrackerSession | undefined, messages: readonly Pick<Message, 'id' | 'text' | 'textTruncated'>[]) {
    for (const message of messages) {
      const text = messageText(message);
      if (text.truncated) remember(session, message.id, text.preview);
    }
  }

  function matchingLines(session: TrackerSession | undefined, draft: QuotedSource): QuoteRange[] {
    const ranges: QuoteRange[] = [];
    if (!sameScope(owner, mailboxScope(session))) return ranges;
    for (const source of [draft.forwardOf, draft.inReplyTo]) {
      const lines = source && previews.get(source)?.lines;
      if (!lines) continue;
      for (const match of draft.body.matchAll(/^.+$/gm)) {
        const line = match[0].trim();
        if (lines.has(lineFingerprint(line)) || (line.startsWith('>') && lines.has(lineFingerprint(line.slice(1).trimStart())))) {
          ranges.push([match.index, match.index + match[0].length]);
        }
      }
    }
    return ranges;
  }

  function isQuotedTruncated(session: TrackerSession | undefined, draft: QuotedSource | undefined): boolean {
    return !!draft && matchingLines(session, draft).length > 0;
  }

  function open(session: TrackerSession | undefined, draft: QuotedSource & Partial<Pick<Draft, 'id' | 'revision'>>): QuoteRange[] {
    if (!sameScope(owner, mailboxScope(session))) return [];
    const known = draft.id && saved.get(draft.id);
    if (known && known.revision === draft.revision) return known.ranges;
    // Only fall back to source lines for a draft without local edit history.
    if (draft.id) return matchingLines(session, draft);
    const source = draft.forwardOf ?? draft.inReplyTo;
    const preview = source && previews.get(source);
    if (!preview || !preview.lines.size) return [];
    return [[draft.body.length - preview.length + 2, draft.body.length]];
  }

  function save(session: TrackerSession | undefined, draft: SavedQuote, ranges: QuoteRange[]) {
    const source = draft.forwardOf ?? draft.inReplyTo;
    if (source && previews.has(source) && sameScope(owner, mailboxScope(session))) {
      saved.set(draft.id, { revision: draft.revision, ranges });
    }
  }

  function clear() {
    owner = undefined;
    previews.clear();
    saved.clear();
  }

  return { sync, remember, observe, isQuotedTruncated, open, save, clear };
}
