import type { Limits } from './limits.ts';

/** Opaque server id: 1 to 64 characters of `[A-Za-z0-9_-]`. Clients never parse ids. */
export type Id = string;
/** RFC 3339 UTC timestamp with a `Z` suffix, for example `2026-11-22T14:36:00.000Z`. */
export type UTCDate = string;
/** Opaque change marker for the whole mailbox. Any write returns a new value. */
export type State = string;

export interface Address { name: string; email: string }
/** In requests the display name is optional. */
export interface AddressInput { name?: string; email: string }

export interface Session {
  /** The account user id (`sub` of the suite's sign-in), never an email address. */
  user: { id: Id; name: string };
  /**
   * The one mailbox this session reads and writes; URLs never name a mailbox.
   * Absent when the user has no mailbox yet (for example a new workspace's
   * first admin): then every user route answers 403 `forbidden`, admin routes still work.
   */
  mailbox?: { id: Id; primaryAddress: string };
  workspace: { id: Id; role: 'member' | 'admin' };
  /** Sent back as `X-CSRF-Token` on every non-GET request. */
  csrfToken: string;
  /** Last interactive sign-in step; admin writes need it to be at most 10 minutes old. */
  authTime: UTCDate;
  limits: Limits;
  features: Features;
  state: State;
}

export interface Features {
  /** Save to Drive and Attach from Drive (needs the Drive picker and per-action tokens). */
  drive: boolean;
  /** Formatted (HTML) bodies through the content origin. */
  htmlContent: boolean;
  /** Outbound sends and undo. Omitted by older implementations. */
  m3?: boolean;
  /** Inline draft uploads. Omitted by older implementations. */
  draftUploads?: boolean;
  /** Link uploads and `file_link` attachments (section 8.8). Omitted by older implementations. */
  fileLinks?: boolean;
  /** Shared staff intake with case-based retention and inbound-only controls. */
  staffInbox?: boolean;
}

/** Where a message lives. Each message is in exactly one folder. */
export type Folder = 'inbox' | 'archive' | 'spam' | 'trash';

/**
 * A listing. A thread is in a view when at least one of its messages qualifies:
 * - `inbox`, `spam`, `trash`: a message in that folder;
 * - `archive`: no message in `inbox`, and a message in `archive`;
 * - `sent`: a message with `sent: true` outside Spam and Trash;
 * - `starred`: a starred message outside Spam and Trash;
 * - `all`: a message outside Spam and Trash.
 */
export type View = 'inbox' | 'starred' | 'sent' | 'archive' | 'spam' | 'trash' | 'all';
export const VIEWS = ['inbox', 'starred', 'sent', 'archive', 'spam', 'trash', 'all'] as const satisfies readonly View[];

export interface ViewCount { view: View; unreadThreads: number }
export interface ViewList { items: ViewCount[]; drafts: number; state: State }

export interface ThreadQuery {
  view: View;
  /** Narrow the view to threads with a qualifying message carrying this label. */
  labelId?: Id;
  /** Search query (README "Search"); at most `limits.queryBytes`. */
  q?: string;
  /** IANA time zone for `before:` and `after:`; UTC when absent. */
  tz?: string;
  cursor?: string;
  /** 1 to `limits.pageSizeMax`; default `limits.pageSizeDefault`. */
  limit?: number;
}

export interface Page<T> {
  items: T[];
  /** `null` on the last page. Valid only with the same query parameters. */
  nextCursor: string | null;
}
/** A page of mailbox data, with the mailbox state it was read at. */
export interface MailboxPage<T> extends Page<T> { state: State }

/** Summary fields are computed over the thread's qualifying messages for the requested view. */
export interface ThreadSummary {
  id: Id;
  subject: string;
  snippet: string;
  /** Latest `receivedAt` of a qualifying message; listings sort by `lastDate` desc, then `id` desc. */
  lastDate: UTCDate;
  /** Sender of the latest qualifying message. */
  from: Address;
  count: number;
  unread: boolean;
  starred: boolean;
  /** Folders of all the thread's messages, each once, in `Folder` declaration order. */
  folders: Folder[];
  labelIds: Id[];
  hasAttachments: boolean;
  /** Spam and Trash views only: the earliest time a qualifying message expires. */
  expiresAt?: UTCDate;
  caseClosedAt?: UTCDate;
  caseDeleteAt?: UTCDate;
}

export type VerdictLevel = 'none' | 'spam' | 'suspicious' | 'phishing';
export type VerdictReason =
  | 'own_domain_without_dmarc_pass'
  | 'lookalike_domain'
  | 'link_text_mismatch'
  | 'dangerous_attachment'
  | 'spam_score'
  | 'user_reported';
/** For `phishing` the client shows the warning and the content origin disables links. */
export interface Verdict { level: VerdictLevel; reasons: VerdictReason[] }

export interface MessageAttachment {
  /** Index of the MIME part within the message; addresses the attachment with the message id. */
  part: number;
  name: string;
  /** Declared type; downloads are always served as `application/octet-stream`. */
  type: string;
  size: number;
  /** Shown inline in the formatted body (a `cid:` image). */
  inline: boolean;
}

export type SendSummaryState = 'sending' | 'sent' | 'partial' | 'failed' | 'delayed';

export interface Message {
  id: Id;
  threadId: Id;
  folder: Folder;
  unread: boolean;
  starred: boolean;
  labelIds: Id[];
  /** Written by this mailbox through the send path. */
  sent: boolean;
  from: Address;
  replyTo?: Address[];
  to: Address[];
  cc: Address[];
  /** Only on this mailbox's own sent copies. */
  bcc?: Address[];
  /** The message's `Date` header, or `receivedAt` when absent or invalid. */
  date: UTCDate;
  receivedAt: UTCDate;
  subject: string;
  /** Plain text, at most `limits.messageTextBytes`. */
  text: string;
  textTruncated: boolean;
  /** A formatted body exists. `getBodyUrl` serves every message: HTML sanitised, plain text escaped. */
  hasHtml: boolean;
  /** The formatted body references remote images (blocked until the user asks). */
  remoteImages: boolean;
  size: number;
  attachments: MessageAttachment[];
  verdict: Verdict;
  /** Only on sent copies: the delivery outcome (`getSend` has per-recipient detail). */
  send?: { id: Id; state: SendSummaryState };
}

export interface Conversation { thread: ThreadSummary; messages: Message[]; state: State }

/** Set semantics, never toggles, so a repeated call has the same effect. */
export interface ThreadChange {
  caseClosed?: boolean;
  folder?: Folder;
  unread?: boolean;
  starred?: boolean;
  addLabelIds?: Id[];
  removeLabelIds?: Id[];
}

/** Applies to every message of each thread, all or nothing. */
export interface ThreadUpdate {
  ids: Id[];
  set: ThreadChange;
  /**
   * The `folders` the client last saw for every listed thread. The whole call fails with 412 `revision_mismatch` if a
   * thread has left one of them, or has messages in Spam or Trash that the client did not list. Messages added to Inbox
   * or Archive, such as a sent reply, do not count as a move. A call that finds every listed thread already entirely in
   * `set.folder` passes, so repeating it still succeeds.
   */
  ifFolders?: Record<Id, Folder[]>;
}

export interface ContentUrl {
  /** Absolute URL on the content origin; put it only in a sandboxed iframe or a download link. */
  url: string;
  expiresAt: UTCDate;
}

export interface Label { id: Id; name: string }

export type IdentityKind = 'primary' | 'alias' | 'alias_domain' | 'group';
export interface Identity {
  email: string;
  name: string;
  kind: IdentityKind;
  primary: boolean;
  /** A primary or alias is `active` only when it is in the deployed sender allow-list; it starts `pending`. */
  sendAs: 'active' | 'pending';
}

export interface Settings {
  signature: string;
  undoSeconds: 5 | 10 | 20 | 30;
  /** An active identity, or the pending primary when there is no active identity. Setting it explicitly requires an active identity. */
  defaultFrom: string;
  /** Reply from the address the message was sent to, when it is one of ours. */
  replyFromReceivedAddress: boolean;
}

export interface Upload {
  id: Id;
  name: string;
  type: string;
  size: number;
  sha256: string;
  /** Released at this time unless a draft refers to it. */
  expiresAt: UTCDate;
}

/**
 * How long a file link stays live after the message's `Date`: a number of whole
 * days (7, 30 or 90 are the offered choices; any value from 1 to
 * `limits.linkExpiryMaxDays` is accepted), or `'never'` (live until revoked or deleted).
 */
export type LinkExpiry = number | 'never';

export type DraftAttachmentRef =
  | { kind: 'upload'; uploadId: Id }
  | { kind: 'message'; messageId: Id; part: number }
  | { kind: 'link'; url: string; name: string }
  /**
   * A completed link upload (section 8.8), sent as a revocable download link
   * instead of an attached file. `expiry` defaults to `limits.linkExpiryDefaultDays`.
   */
  | { kind: 'file_link'; linkUploadId: Id; expiry?: LinkExpiry };

export type DraftAttachment =
  | { kind: 'upload'; uploadId: Id; name: string; type: string; size: number }
  | { kind: 'message'; messageId: Id; part: number; name: string; type: string; size: number }
  | { kind: 'link'; url: string; name: string }
  | { kind: 'file_link'; linkUploadId: Id; name: string; size: number; expiry: LinkExpiry };

export interface DraftInput {
  from: string;
  to: AddressInput[];
  cc: AddressInput[];
  bcc: AddressInput[];
  subject: string;
  /** Plain text. */
  body: string;
  /** Our id of the message being answered; the server sets In-Reply-To, References and the thread. */
  inReplyTo?: Id;
  /** Our id of the message being forwarded. */
  forwardOf?: Id;
  attachments: DraftAttachmentRef[];
}

export interface Draft extends Omit<DraftInput, 'attachments'> {
  id: Id;
  /** Changes on every write; send it as `If-Match`. */
  revision: string;
  updatedAt: UTCDate;
  attachments: DraftAttachment[];
}

/** Server-internal steps between `pending` and `sending` (release, enqueue) report as `sending`. */
export type SendState = 'pending' | 'sending' | 'sent' | 'partial' | 'failed' | 'delayed' | 'cancelled';
export type RecipientState = 'pending' | 'sent' | 'failed' | 'suppressed';

export interface RecipientStatus {
  email: string;
  state: RecipientState;
  /** For `failed`: a provider-neutral reason, for example `rejected`, `invalid_address`, `quota`. */
  reason?: string;
}

export interface Send {
  id: Id;
  /** The draft id restored by undo. */
  draftId: Id;
  state: SendState;
  createdAt: UTCDate;
  /** Undo is possible until the server releases the message, never before this time. */
  undoUntil: UTCDate;
  /** Milliseconds left at response time (0 unless `pending`), so clients need not trust their clock. */
  undoRemainingMs: number;
  /** The sent copy in this mailbox, once released. */
  messageId?: Id;
  /** For `delayed`: when the server will try again. */
  delayedUntil?: UTCDate;
  recipients: RecipientStatus[];
}

export interface SendQuery { active?: boolean; cursor?: string; limit?: number }

/**
 * A file link of a sent message (section 8.8). The URL carries the link's
 * token: anyone who has it can download the file while the link is `live`.
 * - `pending`: the message is not released yet (its undo window, or release in progress);
 * - `live`: downloads work;
 * - `expired`: `expiresAt` has passed;
 * - `revoked`: the sender revoked it.
 */
export interface FileLink {
  id: Id;
  sendId: Id;
  name: string;
  size: number;
  url: string;
  createdAt: UTCDate;
  /** Absent for a link that never expires. */
  expiresAt?: UTCDate;
  state: 'pending' | 'live' | 'expired' | 'revoked';
}

/**
 * A file uploaded for a file link, in `limits.linkPartBytes` parts streamed
 * through the mail app to the workspace's link storage (section 8.8). Only a
 * `complete` upload can be attached to a draft as a `file_link`.
 */
export interface LinkUpload {
  id: Id;
  name: string;
  size: number;
  /** Every part is this size except the last, which is the remainder. */
  partSize: number;
  parts: number;
  /** `abandoned` is returned only by a replay of a create whose upload is no longer usable. */
  state: 'uploading' | 'complete' | 'abandoned';
  /** Released at this time unless a draft refers to it. */
  expiresAt: UTCDate;
}
export interface LinkUploadInput { name: string; size: number }

/** Result of a Drive pick: copies become uploads, links become link attachments. */
export interface DriveImport { attachments: DraftAttachment[] }
export interface DriveImportInput {
  /** Issued by the Drive-hosted picker; it names the picked files and expires in 5 minutes. */
  pickId: string;
  mode: 'copy' | 'link';
}
export interface DriveSave { driveFileId: Id; name: string }

export type ServiceState = 'off' | 'pending' | 'active';

export interface Domain {
  name: string;
  kind: 'primary' | 'secondary' | 'alias';
  /** For `alias`: the domain it maps to. */
  aliasOf?: string;
  routing: ServiceState;
  sending: ServiceState;
}
export interface DomainInput { name: string; kind: 'secondary' | 'alias'; aliasOf?: string }

export interface Alias { address: string; mailboxId: Id; sendAs: ServiceState }

export interface AdminMailbox {
  id: Id;
  primaryAddress: string;
  displayName: string;
  /** The workspace member who owns it; chosen by an admin, never matched by email. */
  ownerUserId: Id;
  aliases: Alias[];
}
export interface MailboxInput { primaryAddress: string; displayName: string; ownerUserId: Id }
export interface MailboxPatch { displayName?: string; ownerUserId?: Id }
export interface AliasInput { mailboxId: Id; address: string; sendAs: boolean }

export interface Member { id: Id; name: string; email: string; status: 'active' | 'invited'; hasMailbox: boolean }

/**
 * A workspace's own S3-compatible bucket for file links, which overrides the
 * deployment's link storage for new links (section 8.7). The fields never
 * change; only the credentials rotate. Secrets are write-only: only each
 * access key id's last 4 characters are returned.
 */
export interface LinkLocation {
  id: Id;
  /** `https://<host>`: port 443, no path. */
  endpoint: string;
  region: string;
  bucket: string;
  /** `''` or a key prefix ending in `/`. */
  prefix: string;
  pathStyle: boolean;
  /** New links use the current location; older locations keep serving the links made with them. */
  current: boolean;
  /**
   * `deleting` while a delete checks whether anything still uses the location: its links keep
   * working, but new links wait (503) rather than use another location. It is `active` again if
   * the delete is refused or does not finish.
   */
  state: 'active' | 'deleting';
  readKeyIdLast4: string;
  writeKeyIdLast4: string;
  createdAt: UTCDate;
  rotatedAt: UTCDate | null;
}
export interface LinkCredentialsInput { accessKeyId: string; secretAccessKey: string }
/** `read` is a read-only key (downloads); `write` a read-write key (uploads and cleanup). */
export interface LinkLocationCredentials { read: LinkCredentialsInput; write: LinkCredentialsInput }
export interface LinkLocationInput extends LinkLocationCredentials {
  endpoint: string;
  region: string;
  bucket: string;
  prefix?: string;
  pathStyle: boolean;
}
export interface LinkLocationList {
  /** Whether the deployment configures link storage for workspaces without a current location. */
  deployment: boolean;
  items: LinkLocation[];
}
