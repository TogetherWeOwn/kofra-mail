const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

/**
 * Limits every implementation enforces and reports in `Session.limits`.
 * Clients read the served values rather than hard-coding them.
 */
export interface Limits {
  /** Largest inbound message the platform accepts; larger mail is rejected before our code runs. */
  inboundMessageBytes: number;
  /** Largest encoded outbound message (headers, body and base64 attachments). */
  outboundMessageBytes: number;
  /** To + Cc + Bcc of one message. */
  recipientsPerMessage: number;
  /** File attachments of one outbound message; link attachments do not count. */
  attachmentsPerMessage: number;
  /** One uploaded file. */
  uploadBytes: number;
  /**
   * UTF-8 bytes of one provider custom header value (In-Reply-To, References),
   * unfolded. `threadingHeaders` trims References to it.
   */
  headerValueBytes: number;
  /** UTF-8 bytes of a subject. */
  subjectBytes: number;
  /** UTF-8 bytes of a draft body. */
  bodyBytes: number;
  /** UTF-8 bytes of the signature setting. */
  signatureBytes: number;
  /** UTF-8 bytes of a display name. */
  displayNameBytes: number;
  /** UTF-8 bytes of one address in a draft (RFC 5321's 254 for a path). */
  addressBytes: number;
  /** UTF-8 bytes of a link attachment's URL and of its name. */
  linkUrlBytes: number;
  linkNameBytes: number;
  /** Characters (code points) of a label name, after trimming. */
  labelNameChars: number;
  labelsPerMessage: number;
  labelsPerMailbox: number;
  aliasesPerMailbox: number;
  /** A new thread starts after this many messages. */
  threadMessages: number;
  pageSizeDefault: number;
  pageSizeMax: number;
  /** Thread ids in one `updateThreads` call. */
  batchThreads: number;
  /** UTF-8 bytes of a search query. */
  queryBytes: number;
  /** Leading UTF-8 bytes of each body that search indexes. */
  searchBodyBytes: number;
  /** Plain text per message in a conversation response; longer text sets `textTruncated`. */
  messageTextBytes: number;
  idempotencyKeyChars: number;
  idempotencyRetentionSeconds: number;
  /** Lifetime of an unattached upload. */
  uploadRetentionSeconds: number;
  /** Lifetime of a signed content URL (bodies, attachments, images). */
  contentUrlSeconds: number;
  /** Largest remote image the image proxy returns. */
  remoteImageBytes: number;
  remoteImageRedirects: number;
  /** Days a message stays in Spam or Trash before it expires. */
  spamTrashRetentionDays: number;
  undoSecondsOptions: readonly number[];
  /** `file_link` attachments of one outbound message; they do not count toward `attachmentsPerMessage`. */
  fileLinksPerMessage: number;
  /** The link expiry choices offered, in days; `linkExpiryDefaultDays` is preselected. */
  linkExpiryDayOptions: readonly number[];
  linkExpiryDefaultDays: number;
  /** The longest custom link expiry, in days (`'never'` is also accepted). */
  linkExpiryMaxDays: number;
  /** One file sent as a link. */
  linkFileBytes: number;
  /** The part size of a link upload; the last part is the remainder. */
  linkPartBytes: number;
}

/**
 * Contract values. Sources: Cloudflare Email Service limits (inbound 25 MiB,
 * 50 recipients, 32 attachments, 2,048-byte header values), Durable Object
 * threading rule (100 messages), and this contract's own bounds.
 */
export const LIMITS = {
  inboundMessageBytes: 25 * MiB,
  // M3-0: 24 MiB is the measured provider-safe ceiling for the tested shape
  // (Cloudflare caps its assembly at 26,214,400 bytes; about 1.3% expansion).
  // Keep 5 MiB until both the serializer and mail parser measure at or below
  // a 64 MiB peak at the larger size. The server checks encodedSize, not the
  // client hint from attachmentBudget.
  outboundMessageBytes: 5 * MiB,
  recipientsPerMessage: 50,
  attachmentsPerMessage: 32,
  uploadBytes: 25 * MiB,
  // The provider accepted 2,049 bytes; keep the documented 2,048.
  headerValueBytes: 2048,
  subjectBytes: 998,
  bodyBytes: 1 * MiB,
  signatureBytes: 10 * KiB,
  displayNameBytes: 256,
  addressBytes: 254,
  linkUrlBytes: 2048,
  linkNameBytes: 255,
  labelNameChars: 72,
  labelsPerMessage: 64,
  labelsPerMailbox: 1000,
  aliasesPerMailbox: 30,
  threadMessages: 100,
  pageSizeDefault: 50,
  pageSizeMax: 100,
  batchThreads: 100,
  queryBytes: 512,
  searchBodyBytes: 64 * KiB,
  messageTextBytes: 64 * KiB,
  idempotencyKeyChars: 64,
  idempotencyRetentionSeconds: 24 * 60 * 60,
  uploadRetentionSeconds: 24 * 60 * 60,
  contentUrlSeconds: 300,
  remoteImageBytes: 5 * MiB,
  remoteImageRedirects: 3,
  spamTrashRetentionDays: 30,
  undoSecondsOptions: [5, 10, 20, 30],
  fileLinksPerMessage: 32,
  linkExpiryDayOptions: [7, 30, 90],
  linkExpiryDefaultDays: 30,
  linkExpiryMaxDays: 3650,
  linkFileBytes: 2 * GiB,
  linkPartBytes: 16 * MiB,
} as const satisfies Limits;

/**
 * True for a valid `file_link` expiry: `'never'`, or a whole number of days
 * from 1 to `linkExpiryMaxDays`.
 */
export function isLinkExpiry(value: unknown, limits: Pick<Limits, 'linkExpiryMaxDays'> = LIMITS): boolean {
  return value === 'never' || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= limits.linkExpiryMaxDays);
}

/** RFC 2045 text line endings, before applying a MIME transfer encoding. */
export function canonicalMailText(text: string): string {
  return text.replace(/\r\n|\r|\n/g, '\r\n');
}

/** The linked MIME alternative renders the compose body as escaped plain text. */
export function mailTextHtml(text: string): string {
  const escaped: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  return text.replace(/\r\n|\r|\n|[&<>"]/g, value => escaped[value] ?? '<br>');
}

/**
 * A conservative estimate of the raw attachment bytes that fit in one
 * outbound message. Pass the body text, or its already-canonicalized UTF-8
 * byte count. Base64 grows bytes by 4/3 and MIME adds CRLF after every 76
 * encoded characters (78/76); the canonical body is counted at the same rate
 * (the backend never encodes it larger than base64). 16 KiB is reserved for
 * headers and MIME structure. A linked message also has an HTML copy; reserve
 * both variants and both link blocks. Files above the estimate may still fit.
 * The server's check at send time is authoritative.
 */
export function attachmentBudget(limits: Pick<Limits, 'outboundMessageBytes'>, body: string | number, fileLinks = 0): number {
  const encoder = new TextEncoder();
  const canonical = typeof body === 'string' ? canonicalMailText(body) : undefined;
  let bodyBytes = canonical === undefined ? body as number : encoder.encode(canonical).length;
  if (fileLinks > 0) {
    // A byte count alone cannot tell how much HTML-escaping expands the text.
    const htmlBytes = canonical === undefined ? bodyBytes * 6 : encoder.encode(mailTextHtml(canonical)).length;
    // A 255-byte name (escaped in HTML), the longest configured host and
    // token (twice in the HTML link), size, expiry and markup fit this bound.
    bodyBytes += htmlBytes + 256 + fileLinks * 3 * KiB;
  }
  const encoded = (raw: number) => Math.ceil((raw * 4 * 78) / (3 * 76));
  return Math.max(0, Math.floor(((limits.outboundMessageBytes - encoded(bodyBytes) - 16 * KiB) * 3 * 76) / (4 * 78)));
}
