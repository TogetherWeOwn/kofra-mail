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
type QuotedSource = Pick<Draft, 'forwardOf' | 'inReplyTo'>;

function mailboxScope(session: TrackerSession | undefined): MailboxScope | undefined {
  return session?.mailbox
    ? { userId: session.user.id, workspaceId: session.workspace.id, mailboxId: session.mailbox.id }
    : undefined;
}

function sameScope(a: MailboxScope | undefined, b: MailboxScope | undefined): boolean {
  return !!a && !!b && a.userId === b.userId && a.workspaceId === b.workspaceId && a.mailboxId === b.mailboxId;
}

export function createTruncatedQuoteTracker() {
  let owner: MailboxScope | undefined;
  const ids = new Set<Id>();

  function sync(session: TrackerSession | undefined) {
    const next = mailboxScope(session);
    if (next && !sameScope(owner, next)) {
      owner = next;
      ids.clear();
    }
  }

  function remember(session: TrackerSession | undefined, messageId: Id) {
    const scope = mailboxScope(session);
    if (!scope) return;
    if (!sameScope(owner, scope)) {
      owner = scope;
      ids.clear();
    }
    ids.add(messageId);
  }

  function observe(session: TrackerSession | undefined, messages: readonly Pick<Message, 'id' | 'text' | 'textTruncated'>[]) {
    for (const message of messages) {
      if (messageText(message).truncated) remember(session, message.id);
    }
  }

  function isQuotedTruncated(session: TrackerSession | undefined, draft: QuotedSource | undefined): boolean {
    if (!draft || !sameScope(owner, mailboxScope(session))) return false;
    return (draft.forwardOf !== undefined && ids.has(draft.forwardOf))
      || (draft.inReplyTo !== undefined && ids.has(draft.inReplyTo));
  }

  function clear(event?: Pick<PageTransitionEvent, 'persisted'>) {
    if (event?.persisted) return;
    owner = undefined;
    ids.clear();
  }

  return { sync, remember, observe, isQuotedTruncated, clear };
}
