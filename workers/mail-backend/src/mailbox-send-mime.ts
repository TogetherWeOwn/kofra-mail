import { hasHeaderControl, indexedAttachmentName, isSafeMessageId } from '../../../contracts/mail-api/src/headers.ts';
import {
  buildSendRequest, buildSentCopyFromParts, encodedSentCopySize, fillRustParts, LINK_SEND_MIME_VERSION, planInRust, rustHeaders, SEND_MIME_VERSION, SendMimeInvariantError,
  sendRequestOf, type SendMimeAttachment as SendMimeBuiltAttachment, type SendRequest,
} from './send-mime.ts';
import { rustSendMimeEnabled, type RustPlan, type RustRequest } from './rust-send-mime.ts';

export type SendMimeAddress = { email: string; name?: string };
export type SendMimeAttachment = { name: string; type: string; size: number };
export type SendMimeMessage = {
  messageId: string;
  boundary: string;
  date: number;
  from: SendMimeAddress;
  // Email Service accepts one Reply-To address; the send record rejects more.
  replyTo: [] | [SendMimeAddress];
  to: SendMimeAddress[];
  cc: SendMimeAddress[];
  bcc: SendMimeAddress[];
  subject: string;
  text: string;
  html?: string;
  attachments: SendMimeAttachment[];
  inReplyTo?: string;
  references?: string;
};
export type SendMimeParts = (index: number) => Promise<Uint8Array<ArrayBuffer>>;

export interface SendMimeBuilder {
  readonly version: number;
  encodedSize(message: SendMimeMessage): number;
  build(message: SendMimeMessage, parts: SendMimeParts): Promise<Uint8Array<ArrayBuffer>>;
  request(message: SendMimeMessage, parts: SendMimeParts): Promise<SendRequest>;
}

export type SendMimeBuilders = { readonly current: number; get(version: number): SendMimeBuilder | undefined };

export function mimeBuilders(...builders: SendMimeBuilder[]): SendMimeBuilders {
  const byVersion = new Map(builders.map(builder => [builder.version, builder]));
  if (!builders.length || byVersion.size !== builders.length) throw new Error('Invalid MIME builder set');
  return { current: Math.max(...byVersion.keys()), get: version => byVersion.get(version) };
}

const encoder = new TextEncoder();
function fileName(name: string): string {
  const whole = name.toWellFormed();
  return whole && encoder.encode(whole).byteLength <= 255 && !hasHeaderControl(whole) && !whole.includes('\t')
    ? whole : indexedAttachmentName(whole);
}

function fileType(type: string): string {
  const whole = type.toWellFormed();
  return whole.length <= 255 && !hasHeaderControl(whole) && !/^\s*(?:multipart|message)\//i.test(whole)
    ? whole : 'application/octet-stream';
}

function cleanMimeMessageV1(message: SendMimeMessage): SendMimeMessage {
  const { inReplyTo, references, ...rest } = message;
  const safeReferences = references?.split(' ').filter(isSafeMessageId).join(' ');
  return {
    ...rest,
    subject: message.subject.toWellFormed(),
    attachments: message.attachments.map(({ name, type, size }) => ({ name: fileName(name), type: fileType(type), size })),
    ...(inReplyTo && isSafeMessageId(inReplyTo) && { inReplyTo }),
    ...(safeReferences && { references: safeReferences }),
  };
}

function inputFor(message: SendMimeMessage, version: number) {
  if (message.replyTo.length > 1) throw new SendMimeInvariantError('More than one frozen Reply-To address');
  return {
    from: message.from,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    text: message.text,
    ...(message.replyTo[0] && { frozenReplyTo: message.replyTo[0] }),
    ...(message.inReplyTo || message.references ? { threading: { inReplyTo: message.inReplyTo, references: message.references } } : {}),
    dateAt: message.date,
    messageId: message.messageId,
    boundary: message.boundary,
    builderVersion: version,
    ...(version === LINK_SEND_MIME_VERSION && { html: message.html }),
  };
}

const rustPlanFor = (raw: SendMimeMessage, version: number, mode: 0 | 1 | 2): RustPlan | undefined => planInRust((): RustRequest => ({
  mode, clean: true, version, dateAt: raw.date, messageId: raw.messageId, boundary: raw.boundary,
  from: raw.from, to: raw.to, cc: raw.cc, bcc: raw.bcc, replyTo: raw.replyTo, subject: raw.subject, text: raw.text, html: raw.html,
  inReplyTo: raw.inReplyTo, references: raw.references, attachments: raw.attachments,
}));

const typed = (raw: SendMimeMessage): boolean => typeof raw.subject === 'string' && Array.isArray(raw.attachments) && Array.isArray(raw.replyTo) &&
  (raw.references === undefined || typeof raw.references === 'string') && (raw.inReplyTo === undefined || typeof raw.inReplyTo === 'string') &&
  raw.attachments.every(attachment => typeof attachment?.name === 'string' && typeof attachment.type === 'string' && typeof attachment.size === 'number');

const sentCopyMimeBuilder = (version: number): SendMimeBuilder => ({
  version,
  encodedSize(raw) {
    const rust = rustPlanFor(raw, version, 0);
    if (rust) return rust.encodedSize;
    const message = cleanMimeMessageV1(raw);
    return encodedSentCopySize({ ...inputFor(message, version), attachments: message.attachments });
  },
  async build(raw, parts) {
    const rust = rustPlanFor(raw, version, 1);
    if (rust) return fillRustParts(rust, parts);
    const message = cleanMimeMessageV1(raw);
    return buildSentCopyFromParts({ ...inputFor(message, version), attachments: message.attachments }, parts);
  },
  async request(raw, parts) {
    let contents: Uint8Array<ArrayBuffer>[] | undefined;
    let copy: SendMimeMessage | undefined;
    if (rustSendMimeEnabled() && typed(raw)) {
      const message: SendMimeMessage = copy = { ...raw, attachments: raw.attachments.map(({ name, type, size }) => ({ name, type, size })) };
      if (message.replyTo.length > 1) throw new SendMimeInvariantError('More than one frozen Reply-To address');
      contents = [];
      for (const [index, attachment] of message.attachments.entries()) {
        const data = await parts(index);
        if (data.byteLength !== attachment.size) throw new SendMimeInvariantError('Send attachment size changed');
        contents.push(data);
      }
      const rust = rustPlanFor(message, version, 2);
      if (rust) {
        const { to, cc, bcc, from, text } = message;
        const input = { from, to, cc, bcc, text, subject: message.subject.toWellFormed(), builderVersion: version,
          ...(message.replyTo[0] && { frozenReplyTo: message.replyTo[0] }), ...(version === LINK_SEND_MIME_VERSION && { html: message.html }) };
        return sendRequestOf(input, rust.files, contents, rustHeaders(rust));
      }
    }
    const message = cleanMimeMessageV1(copy ?? raw);
    return buildSendRequest({ ...inputFor(message, version),
      attachments: contents ? message.attachments.map((attachment, index) => ({ ...attachment, bytes: contents[index] })) : await attachmentsOf(message, parts) });
  },
});

async function attachmentsOf(message: SendMimeMessage, parts: SendMimeParts): Promise<SendMimeBuiltAttachment[]> {
  const attachments: SendMimeBuiltAttachment[] = [];
  for (const [index, attachment] of message.attachments.entries()) {
    const data = await parts(index);
    if (data.byteLength !== attachment.size) throw new SendMimeInvariantError('Send attachment size changed');
    attachments.push({ ...attachment, bytes: data });
  }
  return attachments;
}

export const defaultMimeBuilders = () => ({
  ...mimeBuilders(sentCopyMimeBuilder(SEND_MIME_VERSION), sentCopyMimeBuilder(LINK_SEND_MIME_VERSION)), current: SEND_MIME_VERSION,
});
