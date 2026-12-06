// Fixtures for the Rust port of this contract (crates/riaklo-mail-contract). Every value is
// declared with its TypeScript type through `satisfies`, so `tsc` fails when wire.ts changes shape.
// rust-fixtures.test.ts writes them to ../fixtures/wire.json; the Rust tests replay that file.
// Synthetic data only.
import { ERROR_CODES, ERROR_STATUS, PROBLEM_TYPE_PREFIX, STORAGE_CHECK_REASONS } from './errors.ts';
import type { FieldError, Problem } from './errors.ts';
import { LIMITS } from './limits.ts';
import type { Limits } from './limits.ts';
import { API_PREFIX, ROUTES } from './routes.ts';
import { MESSAGE_ID_MAX, REFERENCES_RECENT } from './headers.ts';
import { VIEWS } from './wire.ts';
import type {
  AdminMailbox, Address, AddressInput, Alias, AliasInput, ContentUrl, Conversation, Domain, DomainInput, Draft, DraftAttachment,
  DraftAttachmentRef, DraftInput, DriveImport, DriveImportInput, DriveSave, Features, FileLink, Identity, Label, LinkCredentialsInput,
  LinkLocation, LinkLocationCredentials, LinkLocationInput, LinkLocationList, LinkUpload, LinkUploadInput, MailboxInput, MailboxPage,
  MailboxPatch, Member, Message, MessageAttachment, Page, RecipientStatus, Send, SendQuery, Session, Settings, State, ThreadChange,
  ThreadQuery, ThreadSummary, ThreadUpdate, Upload, Verdict, ViewCount, ViewList,
} from './wire.ts';

const at = '2026-11-22T14:36:00.000Z';
const later = '2026-11-23T09:00:00.000Z';

const alice = { name: 'Alice Example', email: 'alice@example.test' } satisfies Address;
const bob = { name: 'Bob Example', email: 'bob@example.test' } satisfies Address;
const carol = { name: '', email: 'carol@example.test' } satisfies Address;

const limits: Limits = LIMITS;

const baseThread = {
  id: 'th_01', subject: 'Quarterly plan', snippet: 'See the attached draft.', lastDate: at, from: alice, count: 3,
  unread: true, starred: false, folders: ['inbox', 'archive', 'spam', 'trash'], labelIds: ['lb_01', 'lb_02'], hasAttachments: true,
} satisfies ThreadSummary;

const baseMessage = {
  id: 'ms_01', threadId: 'th_01', folder: 'inbox', unread: true, starred: false, labelIds: ['lb_01'], sent: false, from: alice,
  to: [bob], cc: [carol], date: at, receivedAt: later, subject: 'Quarterly plan', text: 'Hello Bob,\r\nplan attached.\r\n',
  textTruncated: false, hasHtml: true, remoteImages: false, size: 4096,
  attachments: [{ part: 1, name: 'plan.pdf', type: 'application/pdf', size: 2048, inline: false }],
  verdict: { level: 'none', reasons: [] },
} satisfies Message;

const baseSend = {
  id: 'sd_01', draftId: 'dr_01', state: 'pending', createdAt: at, undoUntil: later, undoRemainingMs: 10000,
  recipients: [{ email: 'bob@example.test', state: 'pending' }],
} satisfies Send;

const recipients = [
  { email: 'bob@example.test', state: 'pending' },
  { email: 'carol@example.test', state: 'sent' },
  { email: 'dan@example.test', state: 'failed', reason: 'rejected' },
  { email: 'erin@example.test', state: 'suppressed' },
] satisfies RecipientStatus[];

const baseFileLink = { id: 'fl_01', sendId: 'sd_01', name: 'video.mp4', size: 1073741824, url: 'https://files.example.test/l/AbCdEf', createdAt: at } satisfies Omit<FileLink, 'state'>;
const baseUpload = { id: 'lu_01', name: 'archive.zip', size: 40000000, partSize: 16777216, parts: 3, expiresAt: later } satisfies Omit<LinkUpload, 'state'>;
const baseLocation = {
  id: 'lo_01', endpoint: 'https://s3.example.test', region: 'auto', bucket: 'links', prefix: 'mail/', pathStyle: true, current: true,
  state: 'active', readKeyIdLast4: 'AB12', writeKeyIdLast4: 'CD34', createdAt: at, rotatedAt: null,
} satisfies LinkLocation;
const credentials = { accessKeyId: 'AKIAEXAMPLE0000TEST', secretAccessKey: 'synthetic-secret-not-real' } satisfies LinkCredentialsInput;

const fullDraftInput = {
  from: 'alice@example.test', to: [{ name: 'Bob Example', email: 'bob@example.test' }, { email: 'bob2@example.test' }],
  cc: [{ email: 'carol@example.test' }], bcc: [{ name: 'Dan', email: 'dan@example.test' }], subject: 'Re: Quarterly plan',
  body: 'Thanks.\nSee attached.', inReplyTo: 'ms_01', forwardOf: 'ms_02',
  attachments: [
    { kind: 'upload', uploadId: 'up_01' },
    { kind: 'message', messageId: 'ms_01', part: 1 },
    { kind: 'link', url: 'https://files.example.test/x', name: 'x.bin' },
    { kind: 'file_link', linkUploadId: 'lu_01', expiry: 30 },
    { kind: 'file_link', linkUploadId: 'lu_02', expiry: 'never' },
    { kind: 'file_link', linkUploadId: 'lu_03' },
  ],
} satisfies DraftInput;

const fullAttachments = [
  { kind: 'upload', uploadId: 'up_01', name: 'a.txt', type: 'text/plain', size: 12 },
  { kind: 'message', messageId: 'ms_01', part: 1, name: 'plan.pdf', type: 'application/pdf', size: 2048 },
  { kind: 'link', url: 'https://files.example.test/x', name: 'x.bin' },
  { kind: 'file_link', linkUploadId: 'lu_01', name: 'video.mp4', size: 1073741824, expiry: 30 },
  { kind: 'file_link', linkUploadId: 'lu_02', name: 'raw.mov', size: 2147483648, expiry: 'never' },
] satisfies DraftAttachment[];

/** `Type.variant` -> value. The Rust tests pick the Rust type from the part before the first `.`. */
export const wireFixtures = {
  'Address.full': alice satisfies Address,
  'Address.empty_name': carol satisfies Address,
  'AddressInput.full': { name: 'Bob Example', email: 'bob@example.test' } satisfies AddressInput,
  'AddressInput.minimal': { email: 'bob@example.test' } satisfies AddressInput,

  'Session.full': {
    user: { id: 'us_01', name: 'Alice Example' }, mailbox: { id: 'mb_01', primaryAddress: 'alice@example.test' },
    workspace: { id: 'ws_01', role: 'admin' }, csrfToken: 'csrf-synthetic-token', authTime: at, limits,
    features: { drive: true, htmlContent: true, m3: true, draftUploads: true, fileLinks: true, staffInbox: true }, state: 'st_01',
  } satisfies Session,
  'Session.minimal': {
    user: { id: 'us_02', name: 'New Admin' }, workspace: { id: 'ws_01', role: 'member' }, csrfToken: 'csrf-2', authTime: later, limits,
    features: { drive: false, htmlContent: false }, state: 'st_02',
  } satisfies Session,
  'Features.full': { drive: true, htmlContent: false, m3: false, draftUploads: true, fileLinks: false, staffInbox: true } satisfies Features,
  'Features.minimal': { drive: false, htmlContent: true } satisfies Features,
  'Limits.full': limits,

  'ViewCount.full': { view: 'starred', unreadThreads: 2 } satisfies ViewCount,
  'ViewList.full': {
    items: VIEWS.map((view, i): ViewCount => ({ view, unreadThreads: i * 3 })), drafts: 4, state: 'st_01',
  } satisfies ViewList,
  'ViewList.empty': { items: [], drafts: 0, state: 'st_00' } satisfies ViewList,

  'ThreadQuery.full': { view: 'inbox', labelId: 'lb_01', q: 'from:alice', tz: 'Europe/Berlin', cursor: 'c1', limit: 25 } satisfies ThreadQuery,
  'ThreadQuery.minimal': { view: 'all' } satisfies ThreadQuery,
  'PageQuery.full': { cursor: 'c1', limit: 100 } satisfies { cursor?: string; limit?: number },
  'PageQuery.empty': {} satisfies { cursor?: string; limit?: number },

  'ThreadSummary.full': { ...baseThread, expiresAt: later, caseClosedAt: at, caseDeleteAt: later } satisfies ThreadSummary,
  'ThreadSummary.minimal': { ...baseThread, folders: ['inbox'], labelIds: [], hasAttachments: false, count: 1, unread: false, starred: true } satisfies ThreadSummary,

  'Page<FileLink>.full': { items: [{ ...baseFileLink, state: 'live' }], nextCursor: 'cur_2' } satisfies Page<FileLink>,
  'Page<FileLink>.last': { items: [], nextCursor: null } satisfies Page<FileLink>,
  'Page<AdminMailbox>.full': {
    items: [{ id: 'mb_01', primaryAddress: 'alice@example.test', displayName: 'Alice', ownerUserId: 'us_01', aliases: [] }], nextCursor: null,
  } satisfies Page<AdminMailbox>,
  'Page<Member>.full': {
    items: [{ id: 'us_01', name: 'Alice', email: 'alice@example.test', status: 'active', hasMailbox: true }], nextCursor: 'cur_9',
  } satisfies Page<Member>,
  'MailboxPage<ThreadSummary>.full': { items: [baseThread], nextCursor: 'cur_2', state: 'st_01' } satisfies MailboxPage<ThreadSummary>,
  'MailboxPage<ThreadSummary>.last': { items: [], nextCursor: null, state: 'st_01' } satisfies MailboxPage<ThreadSummary>,
  'MailboxPage<Draft>.full': {
    items: [{
      id: 'dr_01', revision: 'rev_1', updatedAt: at, from: 'alice@example.test', to: [{ email: 'bob@example.test' }], cc: [], bcc: [],
      subject: 's', body: 'b', attachments: [],
    }], nextCursor: null, state: 'st_01',
  } satisfies MailboxPage<Draft>,
  'MailboxPage<Send>.full': { items: [baseSend], nextCursor: null, state: 'st_01' } satisfies MailboxPage<Send>,

  'Verdict.none': { level: 'none', reasons: [] } satisfies Verdict,
  'Verdict.spam': { level: 'spam', reasons: ['spam_score', 'user_reported'] } satisfies Verdict,
  'Verdict.suspicious': { level: 'suspicious', reasons: ['own_domain_without_dmarc_pass', 'lookalike_domain'] } satisfies Verdict,
  'Verdict.phishing': {
    level: 'phishing',
    reasons: ['own_domain_without_dmarc_pass', 'lookalike_domain', 'link_text_mismatch', 'dangerous_attachment', 'spam_score', 'user_reported'],
  } satisfies Verdict,

  'MessageAttachment.full': { part: 2, name: 'logo.png', type: 'image/png', size: 512, inline: true } satisfies MessageAttachment,
  'Message.full': {
    ...baseMessage, replyTo: [bob], bcc: [carol], send: { id: 'sd_01', state: 'sent' }, folder: 'inbox', sent: true,
  } satisfies Message,
  'Message.minimal': { ...baseMessage, attachments: [], labelIds: [], to: [], cc: [] } satisfies Message,
  'Message.archive': { ...baseMessage, folder: 'archive', unread: false } satisfies Message,
  'Message.spam': { ...baseMessage, folder: 'spam', verdict: { level: 'spam', reasons: ['spam_score'] } } satisfies Message,
  'Message.trash': { ...baseMessage, folder: 'trash', starred: true, textTruncated: true } satisfies Message,
  'Message.send_sending': { ...baseMessage, sent: true, send: { id: 'sd_02', state: 'sending' } } satisfies Message,
  'Message.send_partial': { ...baseMessage, sent: true, send: { id: 'sd_03', state: 'partial' } } satisfies Message,
  'Message.send_failed': { ...baseMessage, sent: true, send: { id: 'sd_04', state: 'failed' } } satisfies Message,
  'Message.send_delayed': { ...baseMessage, sent: true, send: { id: 'sd_05', state: 'delayed' } } satisfies Message,
  'Conversation.full': {
    thread: baseThread, messages: [baseMessage, { ...baseMessage, id: 'ms_02', folder: 'trash' }], state: 'st_01',
  } satisfies Conversation,

  'ThreadChange.full': {
    caseClosed: true, folder: 'archive', unread: false, starred: true, addLabelIds: ['lb_01'], removeLabelIds: ['lb_02'],
  } satisfies ThreadChange,
  'ThreadChange.empty': {} satisfies ThreadChange,
  'ThreadChange.inbox': { folder: 'inbox' } satisfies ThreadChange,
  'ThreadChange.spam': { folder: 'spam' } satisfies ThreadChange,
  'ThreadChange.trash': { folder: 'trash', caseClosed: false } satisfies ThreadChange,
  'ThreadUpdate.full': { ids: ['th_01', 'th_02'], set: { unread: true } } satisfies ThreadUpdate,
  'StateResponse.full': { state: 'st_03' } satisfies { state: State },
  'ContentUrl.full': { url: 'https://content.example.test/b/abc', expiresAt: later } satisfies ContentUrl,
  'BodyUrlInput.full': { remoteImages: true } satisfies { remoteImages: boolean },

  'Label.full': { id: 'lb_01', name: 'Receipts' } satisfies Label,
  'LabelList.full': { items: [{ id: 'lb_01', name: 'Receipts' }, { id: 'lb_02', name: 'Travel' }], state: 'st_01' } satisfies { items: Label[]; state: State },
  'LabelInput.full': { name: 'Receipts' } satisfies { name: string },
  'Identity.primary': { email: 'alice@example.test', name: 'Alice Example', kind: 'primary', primary: true, sendAs: 'active' } satisfies Identity,
  'Identity.alias': { email: 'sales@example.test', name: 'Sales', kind: 'alias', primary: false, sendAs: 'pending' } satisfies Identity,
  'Identity.alias_domain': { email: 'alice@alias.example.test', name: '', kind: 'alias_domain', primary: false, sendAs: 'active' } satisfies Identity,
  'Identity.group': { email: 'team@example.test', name: 'Team', kind: 'group', primary: false, sendAs: 'pending' } satisfies Identity,
  'IdentityList.full': {
    items: [{ email: 'alice@example.test', name: 'Alice', kind: 'primary', primary: true, sendAs: 'active' }],
  } satisfies { items: Identity[] },
  'Settings.undo5': { signature: '-- \nAlice', undoSeconds: 5, defaultFrom: 'alice@example.test', replyFromReceivedAddress: true } satisfies Settings,
  'Settings.undo10': { signature: '', undoSeconds: 10, defaultFrom: 'alice@example.test', replyFromReceivedAddress: false } satisfies Settings,
  'Settings.undo20': { signature: 'x', undoSeconds: 20, defaultFrom: 'a@example.test', replyFromReceivedAddress: false } satisfies Settings,
  'Settings.undo30': { signature: 'x', undoSeconds: 30, defaultFrom: 'a@example.test', replyFromReceivedAddress: true } satisfies Settings,
  'SettingsPatch.full': { signature: 's', undoSeconds: 20, defaultFrom: 'a@example.test', replyFromReceivedAddress: true } satisfies Partial<Settings>,
  'SettingsPatch.empty': {} satisfies Partial<Settings>,
  'SettingsPatch.undo': { undoSeconds: 5 } satisfies Partial<Settings>,

  'Upload.full': { id: 'up_01', name: 'a.txt', type: 'text/plain', size: 12, sha256: 'a'.repeat(64), expiresAt: later } satisfies Upload,

  'DraftAttachmentRef.upload': { kind: 'upload', uploadId: 'up_01' } satisfies DraftAttachmentRef,
  'DraftAttachmentRef.message': { kind: 'message', messageId: 'ms_01', part: 0 } satisfies DraftAttachmentRef,
  'DraftAttachmentRef.link': { kind: 'link', url: 'https://files.example.test/x', name: 'x.bin' } satisfies DraftAttachmentRef,
  'DraftAttachmentRef.file_link_days': { kind: 'file_link', linkUploadId: 'lu_01', expiry: 90 } satisfies DraftAttachmentRef,
  'DraftAttachmentRef.file_link_never': { kind: 'file_link', linkUploadId: 'lu_01', expiry: 'never' } satisfies DraftAttachmentRef,
  'DraftAttachmentRef.file_link_default': { kind: 'file_link', linkUploadId: 'lu_01' } satisfies DraftAttachmentRef,
  'DraftAttachment.upload': fullAttachments[0],
  'DraftAttachment.message': fullAttachments[1],
  'DraftAttachment.link': fullAttachments[2],
  'DraftAttachment.file_link_days': fullAttachments[3],
  'DraftAttachment.file_link_never': fullAttachments[4],
  'DraftInput.full': fullDraftInput,
  'DraftInput.minimal': { from: 'alice@example.test', to: [], cc: [], bcc: [], subject: '', body: '', attachments: [] } satisfies DraftInput,
  'Draft.full': {
    id: 'dr_01', revision: 'rev_7', updatedAt: later, from: 'alice@example.test', to: [{ name: 'Bob', email: 'bob@example.test' }, { email: 'b2@example.test' }],
    cc: [{ email: 'carol@example.test' }], bcc: [{ email: 'dan@example.test' }], subject: 'Re: Quarterly plan', body: 'Thanks.',
    inReplyTo: 'ms_01', forwardOf: 'ms_02', attachments: fullAttachments,
  } satisfies Draft,
  'Draft.minimal': {
    id: 'dr_02', revision: 'rev_1', updatedAt: at, from: 'alice@example.test', to: [], cc: [], bcc: [], subject: '', body: '', attachments: [],
  } satisfies Draft,

  'Send.pending': baseSend satisfies Send,
  'Send.sending': { ...baseSend, state: 'sending', undoRemainingMs: 0 } satisfies Send,
  'Send.sent': { ...baseSend, state: 'sent', undoRemainingMs: 0, messageId: 'ms_09', recipients } satisfies Send,
  'Send.partial': { ...baseSend, state: 'partial', undoRemainingMs: 0, messageId: 'ms_09', recipients } satisfies Send,
  'Send.failed': { ...baseSend, state: 'failed', undoRemainingMs: 0, recipients } satisfies Send,
  'Send.delayed': { ...baseSend, state: 'delayed', undoRemainingMs: 0, delayedUntil: later, recipients } satisfies Send,
  'Send.cancelled': { ...baseSend, state: 'cancelled', undoRemainingMs: 0, recipients: [] } satisfies Send,
  'SendQuery.full': { active: true, cursor: 'c1', limit: 10 } satisfies SendQuery,
  'SendQuery.minimal': {} satisfies SendQuery,

  'FileLink.pending': { ...baseFileLink, state: 'pending', expiresAt: later } satisfies FileLink,
  'FileLink.live': { ...baseFileLink, state: 'live' } satisfies FileLink,
  'FileLink.expired': { ...baseFileLink, state: 'expired', expiresAt: at } satisfies FileLink,
  'FileLink.revoked': { ...baseFileLink, state: 'revoked' } satisfies FileLink,
  'LinkUpload.uploading': { ...baseUpload, state: 'uploading' } satisfies LinkUpload,
  'LinkUpload.complete': { ...baseUpload, state: 'complete' } satisfies LinkUpload,
  'LinkUpload.abandoned': { ...baseUpload, state: 'abandoned' } satisfies LinkUpload,
  'LinkUploadInput.full': { name: 'archive.zip', size: 40000000 } satisfies LinkUploadInput,
  'DriveImport.full': { attachments: fullAttachments } satisfies DriveImport,
  'DriveImportInput.copy': { pickId: 'pick_01', mode: 'copy' } satisfies DriveImportInput,
  'DriveImportInput.link': { pickId: 'pick_02', mode: 'link' } satisfies DriveImportInput,
  'DriveSave.full': { driveFileId: 'df_01', name: 'plan.pdf' } satisfies DriveSave,

  'Domain.primary': { name: 'example.test', kind: 'primary', routing: 'active', sending: 'active' } satisfies Domain,
  'Domain.secondary': { name: 'second.example.test', kind: 'secondary', routing: 'pending', sending: 'off' } satisfies Domain,
  'Domain.alias': { name: 'alias.example.test', kind: 'alias', aliasOf: 'example.test', routing: 'off', sending: 'pending' } satisfies Domain,
  'DomainList.full': { items: [{ name: 'example.test', kind: 'primary', routing: 'active', sending: 'active' }] } satisfies { items: Domain[] },
  'DomainInput.secondary': { name: 'second.example.test', kind: 'secondary' } satisfies DomainInput,
  'DomainInput.alias': { name: 'alias.example.test', kind: 'alias', aliasOf: 'example.test' } satisfies DomainInput,
  'Alias.off': { address: 'a@example.test', mailboxId: 'mb_01', sendAs: 'off' } satisfies Alias,
  'Alias.pending': { address: 'b@example.test', mailboxId: 'mb_01', sendAs: 'pending' } satisfies Alias,
  'Alias.active': { address: 'c@example.test', mailboxId: 'mb_01', sendAs: 'active' } satisfies Alias,
  'AdminMailbox.full': {
    id: 'mb_01', primaryAddress: 'alice@example.test', displayName: 'Alice', ownerUserId: 'us_01',
    aliases: [{ address: 'a@example.test', mailboxId: 'mb_01', sendAs: 'active' }],
  } satisfies AdminMailbox,
  'MailboxInput.full': { primaryAddress: 'alice@example.test', displayName: 'Alice', ownerUserId: 'us_01' } satisfies MailboxInput,
  'MailboxPatch.full': { displayName: 'Alice E.', ownerUserId: 'us_02' } satisfies MailboxPatch,
  'MailboxPatch.empty': {} satisfies MailboxPatch,
  'MailboxPatch.name': { displayName: 'A' } satisfies MailboxPatch,
  'AliasInput.full': { mailboxId: 'mb_01', address: 'a@example.test', sendAs: true } satisfies AliasInput,
  'Member.active': { id: 'us_01', name: 'Alice', email: 'alice@example.test', status: 'active', hasMailbox: true } satisfies Member,
  'Member.invited': { id: 'us_03', name: 'Zed', email: 'zed@example.test', status: 'invited', hasMailbox: false } satisfies Member,

  'LinkLocation.active': baseLocation,
  'LinkLocation.rotated': { ...baseLocation, rotatedAt: later, current: false } satisfies LinkLocation,
  'LinkLocation.deleting': { ...baseLocation, state: 'deleting', prefix: '' } satisfies LinkLocation,
  'LinkCredentialsInput.full': credentials,
  'LinkLocationCredentials.full': { read: credentials, write: credentials } satisfies LinkLocationCredentials,
  'LinkLocationInput.full': {
    read: credentials, write: credentials, endpoint: 'https://s3.example.test', region: 'auto', bucket: 'links', prefix: 'mail/', pathStyle: false,
  } satisfies LinkLocationInput,
  'LinkLocationInput.minimal': {
    read: credentials, write: credentials, endpoint: 'https://s3.example.test', region: 'auto', bucket: 'links', pathStyle: true,
  } satisfies LinkLocationInput,
  'LinkLocationList.full': { deployment: true, items: [baseLocation] } satisfies LinkLocationList,

  'FieldError.required': { field: '/subject', code: 'required' } satisfies FieldError,
  'FieldError.invalid': { field: '/to/0/email', code: 'invalid' } satisfies FieldError,
  'FieldError.too_long': { field: '/subject', code: 'too_long' } satisfies FieldError,
  'FieldError.too_many': { field: '/to', code: 'too_many' } satisfies FieldError,
  'FieldError.not_allowed': { field: '/from', code: 'not_allowed' } satisfies FieldError,
  'Problem.minimal': { type: `${PROBLEM_TYPE_PREFIX}not_found`, title: 'not found', status: 404, code: 'not_found' } satisfies Problem,
  'Problem.full': {
    type: `${PROBLEM_TYPE_PREFIX}invalid_header`, title: 'invalid header', status: 422, code: 'invalid_header', detail: 'The subject has a control character.',
    requestId: 'req_01', errors: [{ field: '/subject', code: 'invalid' }], limit: 998, retryAfterSeconds: 30, maxAgeSeconds: 600,
    reason: 'public_bucket',
  } satisfies Problem,
  ...Object.fromEntries(STORAGE_CHECK_REASONS.map((reason) => [
    `Problem.storage_${reason}`,
    { type: `${PROBLEM_TYPE_PREFIX}storage_check_failed`, title: 'storage check failed', status: 422, code: 'storage_check_failed', reason } satisfies Problem,
  ])),
  ...Object.fromEntries(ERROR_CODES.map((code) => [
    `Problem.code_${code}`,
    { type: `${PROBLEM_TYPE_PREFIX}${code}`, title: code.replaceAll('_', ' '), status: ERROR_STATUS[code], code } satisfies Problem,
  ])),
};

/**
 * Documents the TypeScript types forbid and the server refuses: the Rust types must reject each one.
 * They cannot be typed as TypeScript values, so they are plain JSON literals. Key: `Type.reason`.
 */
export const rejectedFixtures: Record<string, unknown> = {
  'DraftInput.unknown_field': { ...wireFixtures['DraftInput.minimal'], cc2: [] },
  'DraftInput.missing_attachments': { from: 'a@example.test', to: [], cc: [], bcc: [], subject: '', body: '' },
  'DraftInput.null_optional': { ...wireFixtures['DraftInput.minimal'], inReplyTo: null },
  'DraftInput.address_unknown_field': { ...wireFixtures['DraftInput.minimal'], to: [{ email: 'b@example.test', nick: 'b' }] },
  'DraftInput.attachments_not_array': { ...wireFixtures['DraftInput.minimal'], attachments: {} },
  'DraftAttachmentRef.unknown_kind': { kind: 'folder', uploadId: 'up_01' },
  'DraftAttachmentRef.missing_kind': { uploadId: 'up_01' },
  'DraftAttachmentRef.kind_wrong_case': { kind: 'Upload', uploadId: 'up_01' },
  'DraftAttachmentRef.upload_unknown_field': { kind: 'upload', uploadId: 'up_01', name: 'a.txt' },
  'DraftAttachmentRef.link_with_expiry': { kind: 'link', url: 'https://files.example.test/x', name: 'x', expiry: 7 },
  'DraftAttachmentRef.message_negative_part': { kind: 'message', messageId: 'ms_01', part: -1 },
  'DraftAttachmentRef.message_fractional_part': { kind: 'message', messageId: 'ms_01', part: 1.5 },
  'DraftAttachmentRef.expiry_fraction': { kind: 'file_link', linkUploadId: 'lu_01', expiry: 1.5 },
  'DraftAttachmentRef.expiry_negative': { kind: 'file_link', linkUploadId: 'lu_01', expiry: -1 },
  'DraftAttachmentRef.expiry_zero': { kind: 'file_link', linkUploadId: 'lu_01', expiry: 0 },
  'DraftAttachmentRef.expiry_forever': { kind: 'file_link', linkUploadId: 'lu_01', expiry: 'forever' },
  'DraftAttachmentRef.expiry_never_case': { kind: 'file_link', linkUploadId: 'lu_01', expiry: 'Never' },
  'DraftAttachmentRef.expiry_null': { kind: 'file_link', linkUploadId: 'lu_01', expiry: null },
  'DraftAttachmentRef.expiry_bool': { kind: 'file_link', linkUploadId: 'lu_01', expiry: true },
  'DraftAttachmentRef.expiry_string_number': { kind: 'file_link', linkUploadId: 'lu_01', expiry: '30' },
  'DraftAttachmentRef.expiry_too_big': { kind: 'file_link', linkUploadId: 'lu_01', expiry: 4294967296 },
  'DraftAttachment.unknown_kind': { kind: 'drive', uploadId: 'up_01', name: 'a', type: 'text/plain', size: 1 },
  'DraftAttachment.file_link_missing_expiry': { kind: 'file_link', linkUploadId: 'lu_01', name: 'a', size: 1 },
  'DraftAttachment.upload_missing_size': { kind: 'upload', uploadId: 'up_01', name: 'a', type: 'text/plain' },
  'ThreadChange.wrong_enum': { folder: 'Inbox' },
  'ThreadChange.sent_is_not_a_folder': { folder: 'sent' },
  'ThreadChange.unknown_field': { unread: true, snoozed: true },
  'ThreadChange.string_bool': { unread: 'true' },
  'ThreadChange.null_optional': { starred: null },
  'ThreadUpdate.missing_set': { ids: ['th_01'] },
  'ThreadUpdate.unknown_field': { ids: [], set: {}, extra: 1 },
  'ThreadQuery.bad_view': { view: 'drafts' },
  'ThreadQuery.missing_view': { q: 'x' },
  'ThreadQuery.unknown_field': { view: 'inbox', sort: 'asc' },
  'ThreadQuery.negative_limit': { view: 'inbox', limit: -5 },
  'SendQuery.unknown_field': { active: true, state: 'sent' },
  'PageQuery.unknown_field': { cursor: 'c', page: 2 },
  'Send.bad_state': { ...wireFixtures['Send.pending'], state: 'queued' },
  'Send.negative_remaining': { ...wireFixtures['Send.pending'], undoRemainingMs: -1 },
  'Send.fractional_remaining': { ...wireFixtures['Send.pending'], undoRemainingMs: 0.5 },
  'Send.recipient_bad_state': { ...wireFixtures['Send.pending'], recipients: [{ email: 'b@example.test', state: 'delivered' }] },
  'Send.missing_recipients': { id: 'sd_01', draftId: 'dr_01', state: 'pending', createdAt: at, undoUntil: later, undoRemainingMs: 1 },
  'Send.null_optional': { ...wireFixtures['Send.pending'], messageId: null },
  'Settings.undo_7': { ...wireFixtures['Settings.undo5'], undoSeconds: 7 },
  'Settings.undo_string': { ...wireFixtures['Settings.undo5'], undoSeconds: '5' },
  'Settings.undo_fraction': { ...wireFixtures['Settings.undo5'], undoSeconds: 5.5 },
  'SettingsPatch.undo_15': { undoSeconds: 15 },
  'SettingsPatch.unknown_field': { theme: 'dark' },
  'Page<FileLink>.missing_next_cursor': { items: [] },
  'Page<FileLink>.next_cursor_number': { items: [], nextCursor: 5 },
  'MailboxPage<ThreadSummary>.missing_state': { items: [], nextCursor: null },
  'LinkLocation.missing_rotated_at': { ...baseLocation, rotatedAt: undefined },
  'LinkLocation.bad_state': { ...baseLocation, state: 'gone' },
  'Session.bad_role': { ...wireFixtures['Session.minimal'], workspace: { id: 'ws_01', role: 'owner' } },
  'Session.missing_csrf': { ...wireFixtures['Session.minimal'], csrfToken: undefined },
  'Session.null_mailbox': { ...wireFixtures['Session.minimal'], mailbox: null },
  'Session.incomplete_limits': { ...wireFixtures['Session.minimal'], limits: { uploadBytes: 1 } },
  'Features.string_flag': { drive: 'yes', htmlContent: true },
  'DomainInput.kind_primary': { name: 'example.test', kind: 'primary' },
  'DomainInput.unknown_field': { name: 'example.test', kind: 'secondary', routing: 'active' },
  'Domain.bad_service_state': { ...wireFixtures['Domain.primary'], routing: 'on' },
  'DriveImportInput.bad_mode': { pickId: 'pick_01', mode: 'move' },
  'DriveImportInput.unknown_field': { pickId: 'pick_01', mode: 'copy', folder: 'x' },
  'LinkLocationInput.unknown_field': { ...wireFixtures['LinkLocationInput.minimal'], current: true },
  'LinkLocationInput.missing_read': { endpoint: 'https://s3.example.test', region: 'r', bucket: 'b', pathStyle: true, write: credentials },
  'LinkLocationInput.credential_unknown_field': {
    ...wireFixtures['LinkLocationInput.minimal'], read: { ...credentials, sessionToken: 't' },
  },
  'LinkLocationCredentials.unknown_field': { read: credentials, write: credentials, rotate: true },
  'LinkCredentialsInput.missing_secret': { accessKeyId: 'AKIAEXAMPLE0000TEST' },
  'LinkUploadInput.negative_size': { name: 'a', size: -1 },
  'LinkUploadInput.unknown_field': { name: 'a', size: 1, type: 'text/plain' },
  'MailboxInput.unknown_field': { ...wireFixtures['MailboxInput.full'], aliases: [] },
  'MailboxPatch.unknown_field': { primaryAddress: 'x@example.test' },
  'AliasInput.send_as_string': { mailboxId: 'mb_01', address: 'a@example.test', sendAs: 'active' },
  'Message.bad_folder': { ...baseMessage, folder: 'sent' },
  'Message.null_bcc': { ...baseMessage, bcc: null },
  'Message.fractional_size': { ...baseMessage, size: 1.5 },
  'Message.negative_size': { ...baseMessage, size: -1 },
  'Message.bad_verdict_level': { ...baseMessage, verdict: { level: 'danger', reasons: [] } },
  'Message.bad_verdict_reason': { ...baseMessage, verdict: { level: 'spam', reasons: ['smelly'] } },
  'Message.send_bad_state': { ...baseMessage, send: { id: 'sd_01', state: 'pending' } },
  'Identity.bad_kind': { ...wireFixtures['Identity.primary'], kind: 'shared' },
  'Identity.bad_send_as': { ...wireFixtures['Identity.primary'], sendAs: 'off' },
  'FileLink.bad_state': { ...baseFileLink, state: 'deleted' },
  'LinkUpload.bad_state': { ...baseUpload, state: 'done' },
  'Member.bad_status': { ...wireFixtures['Member.active'], status: 'left' },
  'Problem.unknown_code': { type: 'urn:x', title: 't', status: 400, code: 'teapot' },
  'Problem.bad_reason': { ...wireFixtures['Problem.minimal'], reason: 'dns' },
  'Problem.null_optional': { ...wireFixtures['Problem.minimal'], detail: null },
  'FieldError.bad_code': { field: '/x', code: 'weird' },
  'BodyUrlInput.unknown_field': { remoteImages: true, inline: true },
  'BodyUrlInput.not_bool': { remoteImages: 1 },
  'LabelInput.unknown_field': { name: 'x', color: 'red' },
  'AddressInput.unknown_field': { email: 'a@example.test', nick: 'a' },
  'AddressInput.null_name': { name: null, email: 'a@example.test' },
  'AddressInput.missing_email': { name: 'A' },
  'ThreadSummary.bad_folders': { ...baseThread, folders: ['sent'] },
  'ViewList.bad_view': { items: [{ view: 'drafts', unreadThreads: 1 }], drafts: 0, state: 's' },
};

/** Contract constants, as the Rust tests compare them. */
export const contractFixture = {
  limits,
  routes: Object.entries(ROUTES).map(([operation, spec]) => ({ operation, ...spec })),
  errorStatus: ERROR_STATUS,
  errorCodes: ERROR_CODES,
  storageCheckReasons: STORAGE_CHECK_REASONS,
  views: VIEWS,
  apiPrefix: API_PREFIX,
  problemTypePrefix: PROBLEM_TYPE_PREFIX,
  messageIdMax: MESSAGE_ID_MAX,
  referencesRecent: REFERENCES_RECENT,
};
