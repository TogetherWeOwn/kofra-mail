import { storedJson } from './failures.ts';
import { authVerdict, AUTH_VERDICT, INTERNAL_VERDICT } from './auth-verdict.ts';
import { MAX_RAW_BYTES, sha256 } from './bytes.ts';
import { isObjectKey } from './kofra.ts';
import { ObjectInvalidError, ObjectMissingError } from './object-errors.ts';
import { MailJournal, type JournalEvent, type JournalRow, type SendRecipientKind, type SendRecord, type SentCopy } from './mail-journal.ts';
import { isLinkId } from './file-links.ts';
import { isLinkUploadId } from './link-values.ts';
import {
  checkDispatch, checkFence, checkKinds, checkMark, checkReleaseEntry, checkSendRecord, epochMs, LEDGER_STATES, SEND_FAILURES, sendRow, sentCopyId,
  TERMINAL, validReason, validSendId,
} from './mailbox-send-store.ts';
import { ATTACHMENT_SEARCH_BOUNDARY, FIRST_CLIPPABLE_PART, MAILBOX_SCHEMA, upgradeMailboxSchema } from './mailbox-schema.ts';
import { FOLDER_MASK, SENT, uncertainLastPart } from './mailbox-api-messages.ts';
import { JOURNAL_FLUSH } from './mailbox-timers.ts';
import { IDEM_EXPIRY } from './mailbox-upload.ts';
import type { ConfirmAnswer, ConfirmEntry, HoldTarget } from './sweep-ledger.ts';
import { LIMITS } from '../../../contracts/mail-api/src/limits.ts';
import { indexedAttachmentName } from '../../../contracts/mail-api/src/headers.ts';
import { caseDeadline } from './mailbox-cases.ts';
import { parseObjectKey, type ObjectKind } from './object-key.ts';
import { isDeliveryId } from './outbox.ts';
import type { ReadyLife, RestoringLife } from './mailbox-recovery.ts';
import { copyKeys, MAX_INDEXED_ATTACHMENTS, normalizeSearch, parseMail, partDigest, partStream, readCopyDigest, type ParsedMail } from './parse-mail.ts';
import { MailParseRefused } from './bounded-mime.ts';

export type MailboxObjects = {
  get(key: string): Promise<Uint8Array<ArrayBuffer>>;
  put(key: string, content: Uint8Array<ArrayBuffer>): Promise<void>;
  putUpload?(key: string, content: ReadableStream<Uint8Array>, size: number, digest: string, timeoutMs: number): Promise<void>;
  putStream?(key: string, content: ReadableStream<Uint8Array>, size: number, digest: string): Promise<void>;
  register(kind: ObjectKind, digest: string, holder: string): Promise<string>;
  holdProvisional?(target: HoldTarget, holder: string): Promise<string>;
  hold(key: string, holder: string): Promise<void>;
  release(key: string, holder: string): Promise<void>;
};

export class PermanentMailError extends Error {}
export class MissingMailError extends PermanentMailError {}
export class LifecycleConflict extends Error {}
export class IndexPending extends Error {
  // A message whose Message-ID still has unrecorded copies.
  constructor(readonly next: string | null, readonly identify = false) { super('Mailbox index is incomplete; retry'); }
}

type MessageEvent = Extract<JournalEvent, { type: 'message' }>;
type MessageSource = Pick<MessageEvent, 'id' | 'rawKey' | 'createdAt'>;
type Prepared = Omit<ParsedMail, 'attachments'> & { attachments: Array<{
  part: number; name: string; mimeType: string; size: number; key: string | null;
}> };
type CopyKeys = NonNullable<ParsedMail['copyKeys']>;
// last: the newest key of this message that was ever in use. free: the key for one more copy.
type Repeated = Pick<ParsedMail, 'oldKeys' | 'bodyless'> & { messageId: string; keys: CopyKeys; last: string | undefined; free: string };
type StoredCopy = { id: string; rawKey: string; attKeys: string; indexed: number };
// hidden: copies to delete now. proven: messages of older versions that turned out to be this message.
type Earlier = { duplicate: boolean; attKeys: string[]; hidden: string[]; proven: string[] };
type SnapshotTable = 'messages' | 'labels' | 'drafts' | 'bayes' | 'settings';
export type SnapshotRow = { row_no: number; kind: string; value: string };
type SnapshotMessage = Omit<MessageEvent, 'type'> & { flags: number; gmailId: string | null; labels: string[]; expiresAt?: number | null; folderRev?: number };
export type ApiDraftRef = { id: string; rawKey: string; holder: string; revision: string; updatedAt: number };
export type PendingConfirmation = ConfirmEntry & { seq: number; publishedAt: number | null };
export type HolderConfirmationCursor = [seq: number, key: string, holder: string];
export const HOLDER_CONFIRM_BATCH = 64;
const BACKGROUND_READ_MS = 2000;
const trashLabel = 'trash';
const COPY_ROWS = 64;
const COPY_READS = 8;

const SUBJECT_KEY = /^[a-f0-9]{64}$/;
const messageIdOf = (dedupeKey: string) => dedupeKey.startsWith('<') && /:[a-f0-9]{64}$/.test(dedupeKey) ? dedupeKey.slice(0, -65) : null;
const isCopyKey = (key: string) => /[/:][a-f0-9]{56}00000[a-f0-9]{3}$/.test(key);
// A note about the stored message with this ID. same: its bytes proved that it is the message with this key, although an older version stored
// it under another key. left: the user still saw it when they deleted a copy and this was the newest key. It may be another message that
// looks the same. The notes are among the spam counts, because every deployed version restores those, and reads them only by token.
const note = (kind: 'same' | 'left', key: string, id = '') => `copy/${kind}/${key.slice(-64)}/${id}`;
const STORED_COPY = 'id, raw_key AS rawKey, att_keys AS attKeys, indexed';
const bounded = (s: unknown, limit: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= limit;
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function validMessage(m: Partial<MessageEvent>, snapshot = false): asserts m is MessageEvent {
  const raw = typeof m.rawKey === 'string' ? parseObjectKey(m.rawKey) : null;
  if (!isDeliveryId(m.id) || !isDeliveryId(m.threadId) || raw?.kind !== 'raw' || !count(m.createdAt) ||
      !bounded(m.dedupeKey, 2048) || (!snapshot && (typeof m.subjectKey !== 'string' || !SUBJECT_KEY.test(m.subjectKey))) || typeof m.auth !== 'string' || !AUTH_VERDICT.test(m.auth) ||
      !Array.isArray(m.attKeys) || m.attKeys.length > 4096 ||
      m.attKeys.some(key => typeof key !== 'string' || parseObjectKey(key)?.kind !== 'att')) {
    throw new Error('Invalid mailbox message state');
  }
}

export function storedLifecycle<T>(storage: DurableObjectStorage): T | null {
  storage.sql.exec(MAILBOX_SCHEMA);
  upgradeMailboxSchema(storage.sql);
  const row = storage.sql.exec<{ value: string }>('SELECT value FROM lifecycle WHERE id = 1').toArray()[0];
  return row ? storedJson(row.value) as T : null;
}

function searchNames(parts: { part: number; name: string }[], kept: number) {
  return normalizeSearch(parts.filter(a => a.part <= kept).map(a => indexedAttachmentName(a.name))
    .join(` ${ATTACHMENT_SEARCH_BOUNDARY} `));
}

function storedNames(sql: SqlStorage, id: string, kept: number) {
  return searchNames(sql.exec<{ part: number; name: string }>(
    'SELECT part, name FROM attachments WHERE message_id = ? ORDER BY part', id).toArray(), kept);
}

const FILENAME_BATCH = 16;
const MAX_FILENAME_ATTEMPTS = 4;
const FILENAME_RECHECK_MS = 60 * 60_000;
const retryable = `attempts BETWEEN 1 AND ${MAX_FILENAME_ATTEMPTS - 1}`;

export function filenameBatch(sql: SqlStorage, forSearch = false) {
  const { after_id, through_id, checked_through } = sql.exec<{ after_id: string; through_id: string | null; checked_through: string }>(
    'SELECT after_id, through_id, checked_through FROM mailbox_filename_reindex').one();
  // Search can repair unsafe rows from stored metadata without moving the
  // alarm cursor. Only the alarm verifies ambiguous parts against raw MIME.
  const start = forSearch && checked_through > after_id ? checked_through : after_id;
  const page = through_id ? sql.exec<{ id: string; parts: number }>(`SELECT message_id AS id, count(*) AS parts
      FROM attachments WHERE message_id > ? AND message_id <= ?
      GROUP BY message_id ORDER BY message_id LIMIT ${FILENAME_BATCH}`, start, through_id).toArray()
    : sql.exec<{ id: string; parts: number }>(`SELECT id, ? AS parts FROM mailbox_filename_retry
      WHERE ${retryable} ORDER BY attempts, id LIMIT 2`, MAX_INDEXED_ATTACHMENTS).toArray();
  let after = start;
  let large = 0;
  const rows = [];
  for (const { id, parts } of page) {
    if (parts >= FIRST_CLIPPABLE_PART && ++large > 2) break;
    after = id;
    const row = sql.exec<{ raw_key: string; display: number; kept: number | null; attempts: number | null }>(
      `SELECT m.raw_key, d.id IS NOT NULL AS display, r.attempts,
        CASE WHEN d.id IS NULL THEN v.kept ELSE coalesce(json_extract(d.data, '$.syntheticPart') - 1, ?) END AS kept
        FROM messages m LEFT JOIN mailbox_api_display d ON d.id = m.id
        LEFT JOIN mailbox_filename_parts v ON v.id = m.id
        LEFT JOIN mailbox_filename_retry r ON r.id = m.id WHERE m.id = ? AND m.indexed = 1`, parts, id).toArray()[0];
    if (!row) continue;
    // A previous writer persisted 511 even when verification failed.
    const ambiguous = !row.display && parts === MAX_INDEXED_ATTACHMENTS && uncertainLastPart(sql, id);
    const verify = ambiguous && row.kept !== parts && row.attempts !== 0;
    const kept = row.display || ambiguous ? row.kept : parts;
    rows.push({ id, ...row, verify, kept: verify ? null : kept ?? parts });
  }
  return { after_id, through_id, after, rows, more: !!through_id && page.length > 0 && after !== through_id };
}

function writeFilenames(sql: SqlStorage, rows: ReturnType<typeof filenameBatch>['rows'], alarmTime?: number) {
  let changed = 0;
  for (const row of rows) {
    const { id, raw_key, display } = row;
    if (!sql.exec(`SELECT 1 FROM messages m LEFT JOIN mailbox_api_display d ON d.id = m.id
      WHERE m.id = ? AND m.raw_key = ? AND m.indexed = 1 AND (d.id IS NOT NULL) = ?`, id, raw_key, display).toArray().length) continue;
    const kept = row.kept ?? MAX_INDEXED_ATTACHMENTS - 1;
    const update = sql.exec(`UPDATE fts SET attachment_names = ?1
      WHERE rowid = (SELECT rowid FROM messages WHERE id = ?2) AND id = ?2 AND attachment_names <> ?1`,
      storedNames(sql, id, kept), id);
    const marked = !display && sql.exec(`INSERT INTO mailbox_filename_parts VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET kept = excluded.kept WHERE kept <> excluded.kept`, id, kept).rowsWritten;
    if (update.rowsWritten || marked) changed++;
    if (alarmTime !== undefined && (row.verify || row.attempts)) {
      const attempts = row.kept === null ? (row.attempts ?? 0) + 1 : 0;
      sql.exec('INSERT OR REPLACE INTO mailbox_filename_retry VALUES (?, ?, ?)', id, attempts,
        attempts >= MAX_FILENAME_ATTEMPTS ? alarmTime + FILENAME_RECHECK_MS : null);
    }
  }
  return changed;
}

export function reindexAttachmentNames(sql: SqlStorage, batch: ReturnType<typeof filenameBatch>, now: number) {
  const { after_id, through_id, after, rows, more } = batch;
  const cursor = sql.exec<{ checked_through: string }>(
    'SELECT checked_through FROM mailbox_filename_reindex WHERE after_id = ? AND through_id IS ?',
    after_id, through_id).toArray()[0];
  if (!cursor) return;
  const changed = writeFilenames(sql, rows, now);
  sql.exec('UPDATE mailbox_filename_reindex SET after_id = ?, through_id = ?, revision = revision + ?',
    more ? after : '', more ? through_id : null, changed);
  // A rollback writer can replace already repaired FTS rows. Its checkpoint
  // invalidates read-ahead. Only this writer restores it in the same commit.
  sql.exec('UPDATE mailbox_filename_reindex SET checked_through = ?', more ? cursor.checked_through : '');
  if (more) return 'next';
  if (sql.exec(`SELECT 1 FROM mailbox_filename_retry WHERE ${retryable} LIMIT 1`).toArray().length) return 'retry';
  return false;
}

export class MailboxIndex {
  private readonly storage: DurableObjectStorage;
  private readonly objects: MailboxObjects;
  private readonly holderScope: string;
  private readonly sql: SqlStorage;
  readonly journal: MailJournal;

  constructor(storage: DurableObjectStorage, objects: MailboxObjects, holderScope: string, private readonly mailApiEnabled = false,
    readonly keepsCaseRetention = false) {
    this.storage = storage;
    this.objects = objects;
    this.holderScope = holderScope;
    this.sql = storage.sql;
    this.sql.exec(MAILBOX_SCHEMA);
    upgradeMailboxSchema(this.sql);
    this.journal = new MailJournal(this.sql);
  }

  lifecycle<T>(): T | null {
    const row = this.sql.exec<{ value: string }>('SELECT value FROM lifecycle WHERE id = 1').toArray()[0];
    return row ? storedJson(row.value) as T : null;
  }

  setLifecycle<T extends { state: string; incarnation: string }>(value: T): void {
    const current = this.lifecycle<{ incarnation: string }>();
    if (current ? current.incarnation !== value.incarnation : value.state !== 'init') {
      throw new LifecycleConflict('Mailbox lifecycle changed');
    }
    this.sql.exec('INSERT INTO lifecycle VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value', JSON.stringify(value));
  }

  transaction<T>(operation: () => T): T { return this.storage.transactionSync(operation); }

  async ingest(id: string, rawKey: string, createdAt: number, authResults: string | null = null, internal = false): Promise<void> {
    if (!isDeliveryId(id) || !Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error('Invalid delivery for mailbox');
    if (this.received(id)) return;
    const source: MessageSource = { id, rawKey, createdAt };
    let parsed: ParsedMail | null = await this.parse(rawKey);
    const candidate = this.repeated(parsed);
    // Each message can have 25 MiB. Hold only one while the stored copies are read.
    if (candidate) parsed = null;
    const earlier = candidate && await this.earlierCopy(id, rawKey, candidate);
    let prepared: Prepared | null = null;
    if (!earlier?.duplicate) {
      parsed ??= await this.parse(rawKey);
      if (candidate) parsed.dedupeKey = candidate.free;
      prepared = await this.holdAndStore(source, parsed);
    }
    this.storage.transactionSync(() => {
      if (this.received(id)) return;
      this.commitEvents((earlier?.hidden ?? []).map(id => ({ type: 'purge', id })));
      if (candidate && earlier) this.addNotes('same', candidate.keys.opaque, earlier.proven);
      if (!prepared || this.known(prepared.dedupeKey)) {
        // An attempt that stopped before its transaction still holds its raw object and the attachments it shares with the stored copy.
        const attKeys = prepared ? prepared.attachments.flatMap(a => a.key ? [a.key] : []) : earlier?.attKeys ?? [];
        this.commitEvents([{ type: 'receipt', id, releases: [...new Set([rawKey, ...attKeys])] }]);
      } else {
        const auth = internal ? INTERNAL_VERDICT : authVerdict(authResults, prepared.sender, prepared.singleFrom);
        this.journal.append(this.insertMessage(source, prepared, auth));
      }
    });
  }

  fileSent(id: string, messageId: string, folderRev: number): void {
    const event = { type: 'file_sent', id, messageId, folderRev } as const;
    this.storage.transactionSync(() => {
      if (this.received(id)) return;
      this.apply(event);
      this.journal.append(event);
    });
  }

  received(id: string): boolean {
    return this.sql.exec('SELECT 1 FROM receipts WHERE id = ?', id).toArray().length > 0;
  }

  private addNotes(kind: 'same' | 'left', key: string, ids: string[]) {
    const added = ids.map(id => note(kind, key, id)).filter(token => !this.sql.exec('SELECT 1 FROM bayes WHERE token = ?', token).toArray().length);
    this.commitEvents(added.map(token => ({ type: 'bayes', token, ham: 1, spam: 0 })));
  }

  private known(key: string | null): boolean {
    return this.sql.exec('SELECT 1 FROM fingerprints WHERE key = ?', key).toArray().length > 0;
  }

  private async parse(key: string, late?: Promise<never>): Promise<ParsedMail> {
    if (!key.startsWith('raw/') || !isObjectKey(key)) throw new PermanentMailError('Invalid raw key');
    let content: Uint8Array<ArrayBuffer>;
    try {
      content = await (late ? Promise.race([this.objects.get(key), late]) : this.objects.get(key));
    } catch (error) {
      if (error instanceof ObjectMissingError) throw new MissingMailError('Raw message object does not exist');
      if (error instanceof ObjectInvalidError) throw new PermanentMailError('Invalid mailbox object size');
      throw error;
    }
    if (content.byteLength === 0 || content.byteLength > MAX_RAW_BYTES) throw new PermanentMailError('Invalid mailbox object size');
    try {
      return await parseMail(content, key, this.mailApiEnabled);
    } catch (error) {
      throw new PermanentMailError(error instanceof Error ? error.message : 'Unparseable message', { cause: error });
    }
  }

  skipMissing(id: string): void {
    if (!isDeliveryId(id)) throw new Error('Invalid delivery for mailbox');
    this.storage.transactionSync(() => {
      if (this.received(id)) return;
      this.apply({ type: 'receipt', id });
      this.journal.append({ type: 'receipt', id });
    });
  }

  // A message whose stored copy nobody can read is stored once more, under the next key. No key moves to another row, so a last key without a
  // row always means that the user deleted that copy, also after an older version restored the mailbox. See earlierCopy for the others.
  private repeated({ messageId, copyKeys: keys, oldKeys, bodyless, dedupeKey }: ParsedMail): Repeated | null {
    if (!messageId || !keys) return null;
    const newest = this.newestKey(messageId, keys.opaque);
    const last = newest ?? (this.known(oldKeys.bytes) ? oldKeys.bytes : undefined);
    if (!last && !bodyless && !this.known(oldKeys.body)) return null;
    const free = newest ? copyKeys(messageId, newest.slice(-64), Number.parseInt(newest.slice(-8), 16) + 1) : keys;
    return { messageId, keys, oldKeys, bodyless, last, free: dedupeKey === keys.opaque || last?.startsWith('copy/') ? free.opaque : free.named };
  }

  private newestKey(messageId: string | null, key: string): string | undefined {
    const digits = key.slice(-64, -8);
    return this.sql.exec<{ key: string }>(`SELECT key FROM fingerprints WHERE (key > ?1 AND key < ?1 || 'g') OR (key > ?2 AND key < ?2 || 'g')
      ORDER BY substr(key, -8) DESC LIMIT 1`, `copy/${digits}`, `${messageId}:${digits}`).toArray()[0]?.key;
  }

  // The stored copies of a message, by their keys or by a note that proved it. Those in the list come first.
  private copiesOf(messageId: string | null, key: string, except: string[] = [], deliveryId = ''): StoredCopy[] {
    const digits = key.slice(-64, -8);
    return this.sql.exec<StoredCopy>(`SELECT ${STORED_COPY} FROM messages WHERE id IN (
        SELECT id FROM messages WHERE dedupe_key > ?1 AND dedupe_key < ?1 || 'g'
        UNION ALL SELECT id FROM messages WHERE dedupe_key > ?2 AND dedupe_key < ?2 || 'g'
        UNION ALL SELECT substr(token, -26) FROM bayes WHERE token > ?3 AND token < ?3 || '~')
      AND id NOT IN (SELECT value FROM json_each(?4))
      AND id NOT IN (SELECT id FROM mailbox_copy_checked WHERE delivery_id = ?6) ORDER BY indexed = 2, id DESC LIMIT ?5`,
    `copy/${digits}`, `${messageId}:${digits}`, note('same', copyKeys('', key.slice(-64)).opaque), JSON.stringify(except), COPY_ROWS, deliveryId).toArray();
  }

  private storedAs(key: string): StoredCopy | undefined {
    return this.sql.exec<StoredCopy>(`SELECT ${STORED_COPY} FROM messages WHERE dedupe_key = ?`, key).toArray()[0];
  }

  // Older versions keyed a message by its Message-ID and body, or by all of its bytes when it had no body. The first key also
  // matches a different message that reuses the ID, and the second misses a resend. So compare the stored message. A copy that nobody
  // can read does not count, so that the only readable copy stays.
  private async earlierCopy(deliveryId: string, rawKey: string, { messageId, keys, oldKeys, bodyless, last }: Repeated): Promise<Earlier> {
    const older = [oldKeys.body, oldKeys.bytes].flatMap(key => this.storedAs(key) ?? []);
    const copies = this.copiesOf(messageId, keys.opaque, [], deliveryId);
    const left = last === undefined ? [] : this.sql.exec<StoredCopy>(`SELECT ${STORED_COPY} FROM messages
      WHERE id IN (SELECT substr(token, -26) FROM bayes WHERE token > ?1 AND token < ?1 || '~') ORDER BY id DESC`, note('left', last)).toArray();
    const proven = new Set(copies.map(({ id }) => id));
    const added = new Set(older.filter(copy => !proven.has(copy.id) && parseObjectKey(copy.rawKey)?.digest === parseObjectKey(rawKey)?.digest).map(({ id }) => id));
    const isProven = ({ id }: StoredCopy) => proven.has(id) || added.has(id);

    // Without a row for its last key the message is deleted, unless the user still sees another copy or saw one at that time.
    const newest = last === undefined ? undefined : this.storedAs(last);
    const previouslyChecked = (id: string) => this.sql.exec(
      'SELECT 1 FROM mailbox_copy_checked WHERE delivery_id = ? AND id = ?', deliveryId, id).toArray().length > 0;
    const compared = new Set<string>();
    let deleted = last !== undefined && !newest && !this.sql.exec(
      'SELECT 1 FROM mailbox_copy_checked WHERE delivery_id = ? AND keeps = 1 LIMIT 1', deliveryId).toArray().length;
    const seen = ({ id }: StoredCopy) => left.some(copy => copy.id === id) || !this.hidden(id);
    const rank = (copy: StoredCopy) => copy.id === newest?.id ? 0 : copy.rawKey === rawKey ? 1 : 2;
    const all = [...new Map([newest ?? [], older, copies, left].flat().map(copy => [copy.id, copy])).values()];
    const candidates = all.filter(copy => !previouslyChecked(copy.id) && (!deleted || copy.indexed === 0 || seen(copy)))
      .sort((a, b) => rank(a) - rank(b));

    // Null when nobody can read the copy.
    const same = async (copy: StoredCopy) => await this.visible(copy.id, copy.rawKey)
      ? copy.rawKey === rawKey || await this.storedKey(messageId, copy.rawKey).then(key => key && key === keys.opaque) : null;
    const result = (duplicate: boolean, copy?: StoredCopy): Earlier => {
      if (copy && !proven.has(copy.id)) added.add(copy.id);
      // A restore hid these copies because their object was missing. This delivery has it, so the next restore would show them again.
      const hidden = duplicate ? all.filter(other => other.indexed === 2 && other.rawKey === rawKey && other.id !== copy?.id).map(({ id }) => id) : [];
      return { duplicate, attKeys: copy ? storedJson(copy.attKeys) as string[] : [], hidden, proven: [...added].filter(id => !hidden.includes(id)) };
    };
    const visited: Array<{ id: string; keeps: boolean }> = [];
    const budget = { remaining: COPY_READS };
    for (const copy of candidates.slice(0, COPY_READS)) {
      budget.remaining--;
      const equal = await same(copy);
      if (equal) return result(true, copy);
      // The key of an older version does not tell which message this was. Then the deletion stands.
      const keeps = equal === null && isProven(copy) && seen(copy);
      if (keeps) deleted = false;
      visited.push({ id: copy.id, keeps });
      compared.add(copy.id);
    }
    const pause = (next: string | null = null, identify = false): never => {
      this.storage.transactionSync(() => {
        for (const { id, keeps } of visited) {
          this.sql.exec('INSERT OR IGNORE INTO mailbox_copy_checked VALUES (?, ?, ?)', deliveryId, id, Number(keeps));
        }
      });
      throw new IndexPending(next, identify);
    };
    if (candidates.length > COPY_READS) pause();
    if (deleted || !bodyless) return result(deleted);

    // Revisit old all-bytes rows that were unreadable when their scan mark advanced.
    const unavailable = this.sql.exec<StoredCopy>(`SELECT ${STORED_COPY} FROM messages
      WHERE message_id = ? AND id IN (SELECT id FROM mailbox_copy_keys WHERE key = 'unreadable')
      AND id NOT IN (SELECT id FROM mailbox_copy_checked WHERE delivery_id = ?)
      ORDER BY id LIMIT ?`, messageId, deliveryId, COPY_READS + 1).toArray().filter(copy => !compared.has(copy.id));
    const remaining = budget.remaining;
    for (const copy of unavailable.slice(0, remaining)) {
      budget.remaining--;
      const key = await this.visible(copy.id, copy.rawKey)
        ? copy.rawKey === rawKey ? keys.opaque : await this.storedKey(messageId, copy.rawKey)
        : null;
      if (key) this.sql.exec("UPDATE mailbox_copy_keys SET key = ? WHERE id = ? AND key = 'unreadable'", key, copy.id);
      if (key === keys.opaque) return result(true, copy);
      visited.push({ id: copy.id, keeps: false });
      compared.add(copy.id);
    }
    if (unavailable.length > remaining) pause();
    for (const search of [false, true]) {
      // A restored copy that was keyed by its bytes has no Message-ID until it is indexed. That can happen during the reads below.
      const unindexed = search && this.unidentifiedCopies(1).length > 0;
      const next = search ? await this.recordCopies(messageId, budget) : null;
      const found = this.sql.exec<StoredCopy>(`SELECT ${STORED_COPY} FROM messages
        WHERE id IN (SELECT id FROM mailbox_copy_keys WHERE key = ? LIMIT ?)`, keys.opaque, COPY_READS).toArray();
      for (const copy of found) {
        if (!compared.has(copy.id) && !previouslyChecked(copy.id)) {
          if (!budget.remaining) pause(next, unindexed);
          budget.remaining--;
          if (await same(copy)) return result(true, copy);
        }
        compared.add(copy.id);
        // The recorded key came from the bytes, when they were still there.
        this.storage.transactionSync(() => {
          this.addNotes('same', keys.opaque, [copy.id]);
          this.sql.exec('DELETE FROM mailbox_copy_keys WHERE id = ?', copy.id);
        });
      }
      if (found.length === COPY_READS || next || unindexed) pause(next, unindexed);
    }
    return result(false);
  }

  // A restore hides a message whose object is missing. The object can be back, for example because the sender sent the same bytes again.
  private async visible(id: string, rawKey: string): Promise<boolean> {
    if (!this.hidden(id)) return true;
    this.sql.exec('UPDATE messages SET indexed = 0 WHERE id = ?', id);
    await this.reindex(id, rawKey);
    return !this.hidden(id);
  }

  private hidden(id: string): boolean {
    return this.sql.exec('SELECT 1 FROM messages WHERE id = ? AND indexed <> 1', id).toArray().length > 0;
  }

  private async storedKey(messageId: string, rawKey: string): Promise<string | null> {
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = await this.objects.get(rawKey);
    } catch (error) {
      if (error instanceof ObjectMissingError || error instanceof ObjectInvalidError) return null;
      throw error;
    }
    if (await sha256(raw) !== parseObjectKey(rawKey)?.digest) return null;
    return readCopyDigest(messageId, raw).then(digest => copyKeys(messageId, digest).opaque, () => null);
  }

  // One bounded step. Returns a message with this ID while more are left, and null at the end.
  async recordCopies(messageId: string, budget = { remaining: COPY_READS }): Promise<string | null> {
    const page = this.unrecorded(messageId);
    const recorded: Array<{ id: string; at: number; key: string | null }> = [];
    for (const { id, at, key, rawKey } of page.slice(0, COPY_ROWS)) {
      const byBytes = key.startsWith('raw/');
      if (byBytes) {
        if (!budget.remaining) break;
        budget.remaining--;
      }
      recorded.push({ id, at, key: byBytes ? await this.storedKey(messageId, rawKey) ?? 'unreadable' : null });
    }
    const last = recorded.at(-1);
    if (!last) return page[0]?.id ?? null;
    const saved = this.storage.transactionSync(() => {
      // Indexing after a restore can add a message to this page during the reads.
      const now = this.unrecorded(messageId);
      if (recorded.some(({ id }, i) => now[i]?.id !== id)) return false;
      for (const { id, key } of recorded) if (key) this.sql.exec('INSERT OR REPLACE INTO mailbox_copy_keys VALUES (?, ?)', id, key);
      this.sql.exec(`INSERT INTO mailbox_copy_marks VALUES (?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET internal_date = excluded.internal_date, id = excluded.id`, messageId, last.at, last.id);
      return true;
    });
    return saved && recorded.length === page.length ? null : last.id;
  }

  private unrecorded(messageId: string) {
    const mark = this.sql.exec<{ at: number; id: string }>(
      'SELECT internal_date AS at, id FROM mailbox_copy_marks WHERE message_id = ?', messageId).toArray()[0];
    return this.sql.exec<{ id: string; at: number; rawKey: string; key: string }>(`SELECT m.id, m.internal_date AS at, m.raw_key AS rawKey,
      coalesce(k.key, m.dedupe_key) AS key FROM messages m LEFT JOIN mailbox_copy_keys k ON k.id = m.id
      WHERE m.message_id = ? AND (m.internal_date, m.id) > (?, ?) ORDER BY m.internal_date, m.id LIMIT ?`,
    messageId, mark?.at ?? -1, mark?.id ?? '', COPY_ROWS + 1).toArray();
  }

  messageIdFor(id: string): string | null {
    return this.sql.exec<{ messageId: string | null }>('SELECT message_id AS messageId FROM messages WHERE id = ?', id).toArray()[0]?.messageId ?? null;
  }

  private referenceFor(id: string): string { return `message:${this.holderScope}:${id}`; }

  private async holdAndStore(message: MessageSource, parsed: ParsedMail): Promise<Prepared> {
    const holder = this.referenceFor(message.id);
    await this.objects.hold(message.rawKey, holder);
    const attachments: Prepared['attachments'] = [];
    for (const { external, ...attachment } of parsed.attachments) {
      let key: string | null = null;
      if (external) {
        const digest = external instanceof Uint8Array ? await sha256(external) : await partDigest(external);
        key = await this.objects.register('att', digest, holder);
        const registered = parseObjectKey(key);
        if (registered?.kind !== 'att' || registered.digest !== digest) throw new Error('Invalid registered attachment key');
        if (external instanceof Uint8Array) await this.objects.put(key, external);
        else if (!this.objects.putStream) throw new Error('Attachment stream storage unavailable');
        else await this.objects.putStream(key, partStream(external, digest), external.size, digest);
      }
      attachments.push({ ...attachment, key });
    }
    return { ...parsed, attachments };
  }

  private insertMessage(source: MessageSource, parsed: Prepared, auth: string): MessageEvent {
    let threadId = source.id;
    for (const ref of parsed.refs) {
      const matches = this.sql.exec<{ threadId: string }>(`SELECT m.thread_id AS threadId FROM messages m
        JOIN threads t ON t.id = m.thread_id WHERE m.message_id = ? AND t.subject_key = ? AND t.assigned < 100
        AND NOT EXISTS (SELECT 1 FROM mailbox_closed_cases c WHERE c.thread_id = t.id)
        ORDER BY m.internal_date DESC, m.id DESC LIMIT 1`, ref, parsed.subjectKey).toArray();
      if (matches.length) { threadId = matches[0].threadId; break; }
    }
    const attKeys = [...new Set(parsed.attachments.flatMap(a => a.key ? [a.key] : []))];
    // Without a Message-ID, equal bytes can be two real messages. Only the delivery ID marks a retry.
    const dedupeKey = parsed.dedupeKey ?? `delivery/${source.id}`;
    const event: MessageEvent = { type: 'message', ...source, threadId, dedupeKey,
      subjectKey: parsed.subjectKey, auth, attKeys };
    this.upsertThread(threadId, parsed.subjectNorm, parsed.subjectKey, source.createdAt);
    const rowid = this.sql.exec<{ rowid: number }>(`INSERT INTO messages
      (id, raw_key, size, sent_date, sender, recipients, cc, subject, snippet, thread_id, flags, internal_date,
       gmail_id, message_id, dedupe_key, auth, att_keys, indexed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, ?, ?, 1)
       RETURNING rowid`,
    source.id, source.rawKey, parsed.size, parsed.sentDate, parsed.sender, parsed.to, parsed.cc, parsed.subject,
    parsed.snippet, threadId, source.createdAt, parsed.messageId, dedupeKey, auth, JSON.stringify(attKeys)).one().rowid;
    this.insertDerived(source.id, rowid, parsed);
    this.sql.exec('INSERT INTO receipts VALUES (?)', source.id);
    this.sql.exec('INSERT INTO fingerprints VALUES (?)', dedupeKey);
    return event;
  }

  private upsertThread(id: string, subjectNorm: string, subjectKey: string, createdAt: number) {
    this.sql.exec(`INSERT INTO threads (id, subject_norm, last_date, count, assigned, subject_key) VALUES (?, ?, ?, 1, 1, ?)
      ON CONFLICT(id) DO UPDATE SET count = count + 1, assigned = assigned + 1, last_date = max(last_date, excluded.last_date),
      subject_key = CASE WHEN subject_key = '' THEN excluded.subject_key ELSE subject_key END`, id, subjectNorm, createdAt, subjectKey);
  }

  private insertSearchDisplay(id: string, rowid: number, parsed: ParsedMail | Prepared, names: string) {
    const display = parsed.display;
    const searchBody = display ? normalizeSearch(parsed.body) : parsed.body;
    this.sql.exec('INSERT INTO fts(rowid, id, subject, addresses, body, attachment_names) VALUES (?, ?, ?, ?, ?, ?)',
      rowid, id, display?.searchSubject ?? parsed.subject,
      display ? `${display.searchFrom} ${display.searchTo}`.slice(0, 16_384) : `${parsed.sender} ${parsed.to} ${parsed.cc}`,
      searchBody, names);
    if (display) this.sql.exec('INSERT OR REPLACE INTO mailbox_api_display VALUES (?, ?, ?)', id, JSON.stringify(display),
      searchBody === parsed.body ? null : parsed.body);
  }

  private insertDerived(id: string, rowid: number, parsed: Prepared) {
    this.insertSearchDisplay(id, rowid, parsed, searchNames(parsed.attachments, parsed.visibleParts));
    for (const attachment of parsed.attachments) {
      this.sql.exec('INSERT OR REPLACE INTO attachments VALUES (?, ?, ?, ?, ?, ?)', id, attachment.part, attachment.name,
        attachment.mimeType, attachment.size, attachment.key);
    }
    if (!parsed.display && parsed.attachments.length) {
      this.sql.exec('INSERT OR REPLACE INTO mailbox_filename_parts VALUES (?, ?)', id, parsed.visibleParts);
    }
    if (parsed.attachments.length >= FIRST_CLIPPABLE_PART || (!parsed.display && parsed.attachments.length)) {
      this.sql.exec('UPDATE mailbox_filename_reindex SET rescan = 0, check_visibility = 0');
    }
  }

  private insertRestoredMessage(m: MessageEvent, flags = 0, gmailId: string | null = null) {
    this.sql.exec(`INSERT INTO messages
      (id, raw_key, size, sent_date, sender, recipients, cc, subject, snippet, thread_id, flags, internal_date,
       gmail_id, message_id, dedupe_key, auth, att_keys, indexed) VALUES (?, ?, 0, NULL, '', '', '', '', '', ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    m.id, m.rawKey, m.threadId, flags, m.createdAt, gmailId, messageIdOf(m.dedupeKey), m.dedupeKey, m.auth, JSON.stringify(m.attKeys));
    this.sql.exec('INSERT OR IGNORE INTO receipts VALUES (?)', m.id);
    this.sql.exec('INSERT OR IGNORE INTO fingerprints VALUES (?)', m.dedupeKey);
  }

  unindexed(after: string, limit: number): Array<{ id: string; rawKey: string }> {
    return this.sql.exec<{ id: string; rawKey: string }>(
      'SELECT id, raw_key AS rawKey FROM messages WHERE indexed = 0 AND id > ? ORDER BY id LIMIT ?', after, limit).toArray();
  }

  unidentifiedCopies(limit: number): Array<{ id: string; rawKey: string }> {
    return this.sql.exec<{ id: string; rawKey: string }>(
      'SELECT id, raw_key AS rawKey FROM messages WHERE indexed = 0 AND message_id IS NULL ORDER BY id LIMIT ?', limit).toArray();
  }

  private pendingReindex(id: string): boolean {
    return this.sql.exec('SELECT 1 FROM messages WHERE id = ? AND indexed = 0', id).toArray().length > 0;
  }

  async reindex(id: string, rawKey: string): Promise<void> {
    let prepared: Prepared;
    try {
      prepared = await this.holdAndStore({ id, rawKey, createdAt: 0 }, await this.parse(rawKey));
    } catch (error) {
      if (!this.pendingReindex(id)) return;
      if (!(error instanceof PermanentMailError)) throw error;
      this.storage.transactionSync(() => {
        this.sql.exec('UPDATE messages SET indexed = 2 WHERE id = ? AND indexed = 0', id);
        const life = this.lifecycle<ReadyLife | RestoringLife>();
        if (error.cause instanceof MailParseRefused && life) {
          this.setLifecycle(life.state === 'ready' ? { ...life, restoreRefused: (life.restoreRefused ?? 0) + 1 }
            : { ...life, refused: (life.refused ?? 0) + 1 });
        }
      });
      return;
    }
    this.storage.transactionSync(() => {
      const row = this.sql.exec<{ rowid: number; threadId: string; attKeys: string }>(
        'SELECT rowid, thread_id AS threadId, att_keys AS attKeys FROM messages WHERE id = ? AND indexed = 0', id).toArray()[0];
      if (!row) return;
      const attKeys = new Set<string>(storedJson(row.attKeys) as string[]);
      for (const a of prepared.attachments) if (a.key) attKeys.add(a.key);
      this.sql.exec(`UPDATE messages SET size = ?, sent_date = ?, sender = ?, recipients = ?, cc = ?, subject = ?, snippet = ?,
        message_id = ?, att_keys = ?, indexed = 1 WHERE id = ?`, prepared.size, prepared.sentDate, prepared.sender, prepared.to,
      prepared.cc, prepared.subject, prepared.snippet, prepared.messageId, JSON.stringify([...attKeys]), id);
      this.insertDerived(id, row.rowid, prepared);
      this.sql.exec(`UPDATE threads SET subject_norm = CASE WHEN subject_norm = '' THEN ?1 ELSE subject_norm END,
        subject_key = CASE WHEN subject_key = '' THEN ?2 ELSE subject_key END WHERE id = ?3`, prepared.subjectNorm, prepared.subjectKey, row.threadId);
    });
  }

  search(query: string): string[] {
    const token = query.trim();
    if (!token || token.length > 256) return [];
    return this.sql.exec<{ id: string }>('SELECT id FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT 50',
      `"${token.replaceAll('"', '""')}"`).toArray().map(row => row.id);
  }

  setLabel(id: string, name: string) { this.change({ type: 'label', id, name }); }
  setFlags(id: string, flags: number, labels: string[]) { this.change({ type: 'flags', id, flags, labels }); }
  setBayes(token: string, ham: number, spam: number) { this.change({ type: 'bayes', token, ham, spam }); }
  setSetting(kind: 'filter' | 'send-as', id: string, definition: string) { this.change({ type: 'setting', kind, id, definition }); }

  async emptyTrash(limit = 64): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new Error('Invalid purge limit');
    const inTrash = () => this.sql.exec<{ id: string; rawKey: string; key: string; messageId: string | null }>(`SELECT m.id, m.raw_key AS rawKey,
      m.dedupe_key AS key, m.message_id AS messageId FROM message_labels l JOIN messages m ON m.id = l.message_id WHERE l.label_id = ?
      ORDER BY l.message_id LIMIT ?`, trashLabel, limit).toArray();
    // The key of an older version does not lead to the copies that a restore hid. The bytes do.
    if (this.sql.exec('SELECT 1 FROM messages WHERE indexed = 2 LIMIT 1').toArray().length) for (const { id, rawKey, key, messageId } of inTrash()) {
      const same = messageId && !isCopyKey(key) ? await this.storedKey(messageId, rawKey) : null;
      if (same) this.storage.transactionSync(() => this.addNotes('same', same, [id]));
    }
    return this.storage.transactionSync(() => {
      const trash = inTrash();
      const batch = trash.map(({ id }) => id);
      let emptied = 0;
      for (const { id, key, messageId } of trash) {
        const proven = this.sql.exec<{ token: string }>(`SELECT token FROM bayes WHERE substr(token, -26) = ? AND token > 'copy/' AND token < 'copy0'`, id)
          .toArray().find(({ token }) => token.startsWith('copy/same/'))?.token.slice(0, -27) ?? key;
        const others = this.copiesOf(messageId, proven, batch);
        // After a restore, wait until it is clear which copies the user can see.
        if (this.pendingReindex(id) || others.some(copy => copy.indexed === 0)) continue;
        const listed = others.flatMap(copy => copy.indexed === 1 ? copy.id : []);
        this.addNotes('left', this.newestKey(messageId, proven) ?? key, [...new Set([...listed, ...this.lookAlikes(id, key, batch)])]);
        // The user saw no other copy, so the message goes for good, with the copies that a restore hid. The next call goes on if there are more.
        const gone = listed.length ? [] : others.map(copy => copy.id);
        if (gone.length < COPY_ROWS) {
          gone.push(id);
          emptied++;
        }
        this.commitEvents(gone.map(id => ({ type: 'purge', id })));
      }
      return emptied;
    });
  }

  // Messages of older versions that look the same in the list. Each may be a copy of this message or another one.
  private lookAlikes(id: string, key: string, except: string[]): string[] {
    if (!isCopyKey(key)) return [];
    return this.sql.exec<{ id: string }>(`SELECT o.id FROM messages m JOIN (SELECT * FROM messages
        WHERE message_id = (SELECT message_id FROM messages WHERE id = ?1) AND substr(dedupe_key, -8) >= '00001000'
        ORDER BY internal_date DESC, id DESC LIMIT ?2) o ON o.indexed = 1
        AND o.sent_date IS m.sent_date AND (o.sender, o.recipients, o.cc, o.subject, o.snippet) = (m.sender, m.recipients, m.cc, m.subject, m.snippet)
      WHERE m.id = ?1 AND o.id NOT IN (SELECT value FROM json_each(?3)) LIMIT ?4`, id, COPY_ROWS, JSON.stringify(except), COPY_READS).toArray().map(row => row.id);
  }

  async readObject(key: string): Promise<Uint8Array<ArrayBuffer>> { return this.objects.get(key); }

  resumeFilenameRetries(now: number) {
    // When the alarm budget is exhausted only later mailbox activity can
    // request another attempt. A permanently missing object cannot spin.
    return this.sql.exec(`UPDATE mailbox_filename_retry SET attempts = ?, retry_at = NULL
      WHERE id IN (SELECT id FROM mailbox_filename_retry WHERE retry_at <= ? ORDER BY retry_at LIMIT 2)`,
      MAX_FILENAME_ATTEMPTS - 1, now).rowsWritten > 0;
  }

  prepareFilenameSearch() {
    // Even a one-result page needs a complete index to pick the newest hit.
    // Keep the previous maximum request budget regardless of the page size.
    if (!this.sql.exec('SELECT 1 FROM mailbox_filename_reindex WHERE checked_through < through_id').toArray().length) return true;
    for (let remaining = LIMITS.pageSizeMax; remaining >= 0; remaining -= FILENAME_BATCH) {
      const page = filenameBatch(this.sql, true);
      // Only the alarm can distinguish a real last file from an overflow
      // summary. Leave this page unchecked until it has examined the original.
      if (page.rows.some(row => row.verify)) return false;
      this.storage.transactionSync(() => {
        const changed = writeFilenames(this.sql, page.rows);
        this.sql.exec('UPDATE mailbox_filename_reindex SET checked_through = ?, revision = revision + ?',
          page.more ? page.after : page.through_id, changed);
      });
      if (!page.more) return true;
    }
    return false;
  }

  async visibleParts(rawKey: string) {
    try { return (await this.parse(rawKey)).visibleParts; }
    catch {
      // Neither missing nor temporarily unavailable MIME proves an overflow.
      return null;
    }
  }

  async hydrateApiDisplay(id: string, rawKey: string): Promise<void> {
    let parsed: ParsedMail;
    try { parsed = await this.parse(rawKey); }
    catch (error) {
      if (error instanceof PermanentMailError) return;
      throw error;
    }
    if (!parsed.display) throw new Error('API mailbox display is disabled');
    this.storage.transactionSync(() => {
      const row = this.sql.exec<{ rowid: number }>(`SELECT m.rowid FROM messages m WHERE m.id = ? AND m.raw_key = ? AND m.indexed = 1
        AND NOT EXISTS (SELECT 1 FROM mailbox_api_display d WHERE d.id = m.id)`, id, rawKey).toArray()[0];
      if (!row) return;
      const names = storedNames(this.sql, id, parsed.visibleParts);
      const changed = parsed.attachments.length && !this.sql.exec(`SELECT 1 FROM fts
        WHERE rowid = ? AND attachment_names = ? AND EXISTS (SELECT 1 FROM mailbox_filename_parts WHERE id = ?)`,
        row.rowid, names, id).toArray().length;
      this.sql.exec('DELETE FROM fts WHERE rowid = ?', row.rowid);
      this.insertSearchDisplay(id, row.rowid, parsed, names);
      if (parsed.attachments.length) {
        this.sql.exec('UPDATE mailbox_filename_reindex SET rescan = 0, check_visibility = 0, revision = revision + ?', changed ? 1 : 0);
      }
    });
  }

  // Rows stored before the parser read CSS backgrounds. A slow or failed read never stops the thread from opening.
  async readBackgrounds(rows: { id: string; raw_key: string }[]): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Background read timed out')), BACKGROUND_READ_MS); });
    try {
      for (const { id, raw_key } of rows) {
        try {
          const { display } = await this.parse(raw_key, late);
          this.sql.exec(`UPDATE mailbox_api_display SET data = json_set(data, '$.remoteImages', json(?), '$.backgroundsRead', json('true')) WHERE id = ?`,
            String(!!display?.remoteImages), id);
        } catch (error) { if (!(error instanceof PermanentMailError)) return; }
      }
    } finally { clearTimeout(timer); }
  }

  async prepareApiDraft(id: string, bytes: Uint8Array<ArrayBuffer>, updatedAt: number, attachmentKeys: string[] = []): Promise<ApiDraftRef> {
    if (!bytes.byteLength || bytes.byteLength > MAX_RAW_BYTES || !this.objects.holdProvisional) throw new Error('Invalid draft storage');
    const revision = crypto.randomUUID();
    const holder = `draft:${this.holderScope}:${id}:${revision}`;
    const rawKey = await this.objects.holdProvisional({ kind: 'raw', digest: await sha256(bytes) }, holder);
    try {
      for (const key of attachmentKeys) await this.objects.holdProvisional({ key }, holder);
      await this.objects.put(rawKey, bytes);
    } catch (error) { await this.releaseDraft({ rawKey, holder }, attachmentKeys); throw error; }
    return { id, rawKey, holder, revision, updatedAt };
  }

  async releaseDraft(ref: Pick<ApiDraftRef, 'rawKey' | 'holder'>, attachments: string[] = []): Promise<void> {
    for (const key of new Set([ref.rawKey, ...attachments])) await this.objects.release(key, ref.holder).catch(() => {});
  }

  async prepareUpload(id: string, digest: string, size: number, bytes: ReadableStream<Uint8Array>, remaining: () => number):
    Promise<{ objectKey: string; holder: string }> {
    if (!this.objects.putUpload || !this.objects.holdProvisional) throw new Error('Upload storage unavailable');
    const holder = `upload:${this.holderScope}:${id}`;
    const objectKey = await this.objects.holdProvisional({ kind: 'att', digest }, holder);
    try {
      const timeoutMs = remaining();
      if (timeoutMs <= 0) throw new Error('Upload lease expired before PUT');
      await this.objects.putUpload(objectKey, bytes, size, digest, timeoutMs);
    } catch (error) { await this.releaseUpload(holder, objectKey); throw error; }
    return { objectKey, holder };
  }

  async releaseUpload(holder: string, key: string): Promise<void> {
    await this.objects.release(key, holder).catch(() => {});
  }

  changeMany(events: Iterable<Exclude<JournalEvent, MessageEvent>>, after?: () => void): void {
    this.storage.transactionSync(() => { this.commitEvents(events); after?.(); });
  }

  commitEvents(events: Iterable<Exclude<JournalEvent, MessageEvent>>): void {
    for (const event of events) { this.apply(event); this.journal.append(event); }
  }

  // A restore repeats only the snapshot and the events after it. Queue a release while applying one of those, or a restore loses it.
  enqueueRelease(seq: number, key: string, holder: string): void {
    if (!count(seq) || seq === 0 || !isObjectKey(key) || !bounded(holder, 256)) throw new Error('Invalid pending holder release');
    this.sql.exec('INSERT OR IGNORE INTO mailbox_pending_releases(seq, object_key, holder) VALUES (?, ?, ?)', seq, key, holder);
  }

  casePurgeSequence(): number {
    return this.sql.exec<{ seq: number }>('SELECT seq FROM mailbox_case_purge_checkpoint WHERE id = 1').toArray()[0]?.seq ?? 0;
  }

  private enqueueConfirmation(seq: number, key: string, holder: string, publishedAt: number | null = null): PendingConfirmation {
    if (!count(seq) || seq === 0 || typeof key !== 'string' || !parseObjectKey(key) || !bounded(holder, 256) ||
        (publishedAt !== null && !count(publishedAt))) throw new Error('Invalid pending holder confirmation');
    this.sql.exec('INSERT OR IGNORE INTO mailbox_pending_confirmations(seq, object_key, holder, published_at) VALUES (?, ?, ?, ?)',
      seq, key, holder, publishedAt);
    return { seq, key, holder, publishedAt };
  }

  coverConfirmations(through: number, now: number): void {
    this.sql.exec(`UPDATE mailbox_pending_confirmations SET published_at = ?
      WHERE seq <= ? AND published_at IS NULL`, now, through);
  }

  pendingConfirmations(through: number): PendingConfirmation[] {
    return this.sql.exec<PendingConfirmation>(`SELECT seq, object_key AS key, holder, published_at AS publishedAt
      FROM mailbox_pending_confirmations WHERE seq <= ? ORDER BY seq, object_key, holder LIMIT ?`,
    through, HOLDER_CONFIRM_BATCH).toArray();
  }

  pendingRestoreConfirmations(after: HolderConfirmationCursor = [0, '', '']): PendingConfirmation[] {
    return this.sql.exec<PendingConfirmation>(`SELECT seq, object_key AS key, holder, published_at AS publishedAt
      FROM mailbox_pending_confirmations WHERE published_at IS NOT NULL AND lost_at IS NULL
      AND (seq, object_key, holder) > (?, ?, ?) ORDER BY seq, object_key, holder LIMIT ?`,
    ...after, HOLDER_CONFIRM_BATCH).toArray();
  }

  finishConfirmations(rows: PendingConfirmation[], answers: ConfirmAnswer[], restoring: boolean): void {
    if (answers.length !== rows.length || answers.some(answer =>
      answer !== 'held' && answer !== 'rehold' && answer !== 'released' && answer !== 'lost')) throw new Error('Invalid holder confirmation response');
    const metrics = this.storage.transactionSync(() => {
      const counts = { holder_rehold: 0, holder_released: 0, holder_lost_unreferenced: 0 };
      for (const [i, { seq, key, holder }] of rows.entries()) {
        const answer = answers[i];
        if (answer === 'lost' && restoring) {
          this.sql.exec(`UPDATE mailbox_pending_confirmations SET lost_at = ?
            WHERE seq = ? AND object_key = ? AND holder = ? AND lost_at IS NULL`, Date.now(), seq, key, holder);
          const source = this.lostSource(key, holder);
          if (source) {
            const table = source.kind === 'draft' ? 'drafts' : source.kind === 'send' ? 'mailbox_sends' : 'mailbox_api_uploads';
            this.sql.exec(`INSERT OR IGNORE INTO mailbox_unusable_sources(kind, id, holder)
              SELECT ?, id, holder FROM ${table} WHERE id = ? AND holder = ?`, source.kind, source.id, holder);
          }
          continue;
        }
        const removed = this.sql.exec<{ lostAt: number | null }>(`DELETE FROM mailbox_pending_confirmations
          WHERE seq = ? AND object_key = ? AND holder = ? RETURNING lost_at AS lostAt`, seq, key, holder).toArray();
        if (removed.length !== 1) continue;
        if (answer === 'rehold') counts.holder_rehold++;
        else if (answer === 'released') counts.holder_released++;
        else if (answer === 'lost' && !this.markLostSource(key, holder, removed[0].lostAt !== null)) counts.holder_lost_unreferenced++;
      }
      return counts;
    });
    for (const [code, total] of Object.entries(metrics)) if (total) console.info({ code, count: total });
  }

  private markLostSource(key: string, holder: string, restoreMarked = false): boolean {
    const source = this.lostSource(key, holder);
    if (!source) return false;
    if (restoreMarked || !this.unusable(source.kind, source.id, holder)) this.commitEvents([{ type: 'api_source_lost', ...source, holder }]);
    return true;
  }

  private unusable(kind: 'upload' | 'draft' | 'send', id: string, holder: string): boolean {
    return this.sql.exec('SELECT 1 FROM mailbox_unusable_sources WHERE kind = ? AND id = ? AND holder = ?', kind, id, holder).toArray().length > 0;
  }

  private lostSource(key: string, holder: string): { kind: 'upload' | 'draft' | 'send'; id: string } | undefined {
    const upload = this.sql.exec<{ id: string }>('SELECT id FROM mailbox_api_uploads WHERE holder = ? AND object_key = ?', holder, key).toArray().at(0);
    const draft = !upload && this.sql.exec<{ id: string }>(`SELECT d.id FROM drafts d WHERE d.holder = ? AND
      (d.raw_key = ? OR EXISTS (SELECT 1 FROM mailbox_api_draft_objects a WHERE a.draft_id = d.id AND a.object_key = ?))`, holder, key, key).toArray()[0];
    const send = !upload && !draft && this.sql.exec<{ id: string }>(`SELECT s.id FROM mailbox_sends s WHERE s.holder = ?
      AND s.state <> 'cancelled' AND (s.finish_pending = 1 OR s.state NOT IN ('sent', 'partial', 'failed'))
      AND (json_extract(s.record, '$.draft.rawKey') = ? OR EXISTS (SELECT 1 FROM json_each(s.record, '$.attachmentKeys') k WHERE k.value = ?))`,
    holder, key, key).toArray()[0];
    const id = upload?.id ?? (draft ? draft.id : send ? send.id : undefined);
    if (!id) return undefined;
    return { kind: upload ? 'upload' : draft ? 'draft' : 'send', id };
  }

  private deferDraftRelease(id: string): void {
    const previous = this.sql.exec<{ key: string; holder: string }>('SELECT raw_key AS key, holder FROM drafts WHERE id = ?', id).toArray()[0];
    if (!previous) return;
    const seq = this.journal.revision() + 1;
    this.enqueueRelease(seq, previous.key, previous.holder);
    for (const { key } of this.sql.exec<{ key: string }>('SELECT object_key AS key FROM mailbox_api_draft_objects WHERE draft_id = ?', id)) {
      this.enqueueRelease(seq, key, previous.holder);
    }
  }

  pruneApiKeys(now: number): void {
    this.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM mailbox_api_idempotency WHERE key IN (SELECT k.key FROM mailbox_api_idempotency k
        WHERE expires_at <= ? AND NOT EXISTS (SELECT 1 FROM timers WHERE kind = ? AND ref = k.key)
          AND json_extract(result, '$.status') IS NULL
        ORDER BY expires_at, k.key LIMIT 64)`, now, IDEM_EXPIRY);
      this.sql.exec(`DELETE FROM mailbox_api_in_progress WHERE key IN (SELECT key FROM mailbox_api_in_progress
        WHERE expires_at <= ? ORDER BY expires_at, key LIMIT 64)`, now);
    });
  }

  private change(event: Exclude<JournalEvent, MessageEvent>) { this.changeMany([event]); }

  private apply(event: Exclude<JournalEvent, MessageEvent>, snapshot = false) {
    switch (event.type) {
      case 'receipt':
        if (!isDeliveryId(event.id)) throw new Error('Invalid receipt');
        this.sql.exec('INSERT INTO receipts VALUES (?)', event.id);
        for (const key of event.releases ?? []) this.enqueueRelease(this.journal.revision() + 1, key, this.referenceFor(event.id));
        break;
      case 'label':
        if (!bounded(event.id, 256) || !bounded(event.name, 512)) throw new Error('Invalid label');
        this.sql.exec('INSERT INTO labels VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name', event.id, event.name);
        break;
      case 'label_delete':
        if (!bounded(event.id, 256)) throw new Error('Invalid label deletion');
        this.sql.exec('DELETE FROM message_labels WHERE label_id = ?', event.id);
        this.sql.exec('DELETE FROM labels WHERE id = ?', event.id);
        break;
      case 'api_settings':
        if (!bounded(event.definition, 64 * 1024)) throw new Error('Invalid API settings');
        storedJson(event.definition);
        this.sql.exec('INSERT OR REPLACE INTO mailbox_api_settings VALUES (1, ?)', event.definition);
        break;
      case 'api_result':
        if (!bounded(event.key, 64) || !SUBJECT_KEY.test(event.fingerprint) || !count(event.expiresAt) || !bounded(event.result, 4096)) {
          throw new Error('Invalid API result');
        }
        storedJson(event.result);
        this.sql.exec('INSERT OR REPLACE INTO mailbox_api_idempotency VALUES (?, ?, ?, ?)', event.key, event.fingerprint, event.expiresAt, event.result);
        break;
      case 'api_result_expire':
        if (!bounded(event.key, 64) || !count(event.expiresAt)) throw new Error('Invalid API result expiry');
        this.sql.exec('DELETE FROM mailbox_api_idempotency WHERE key = ? AND expires_at = ?', event.key, event.expiresAt);
        break;
      case 'api_upload':
        if (!bounded(event.id, 64) || typeof event.objectKey !== 'string' || parseObjectKey(event.objectKey)?.kind !== 'att' ||
            !bounded(event.name, 255) || !bounded(event.mediaType, 127) || !count(event.size) || event.size > LIMITS.uploadBytes ||
            !count(event.expiresAt) || event.expiresAt === 0) throw new Error('Invalid API upload');
        if (event.holder !== undefined && !bounded(event.holder, 256)) throw new Error('Invalid upload holder');
        this.sql.exec('INSERT INTO mailbox_api_uploads VALUES (?, ?, ?, ?, ?, ?, ?)', event.id, event.objectKey, event.name,
          event.mediaType, event.size, event.expiresAt, event.holder ?? `upload:${event.id}`);
        if (!snapshot && event.holder !== undefined) this.enqueueConfirmation(this.journal.revision() + 1, event.objectKey, event.holder);
        break;
      case 'api_upload_delete': {
        if (!bounded(event.id, 64) || typeof event.objectKey !== 'string' || parseObjectKey(event.objectKey)?.kind !== 'att') {
          throw new Error('Invalid API upload deletion');
        }
        const removed = this.sql.exec<{ holder: string }>('DELETE FROM mailbox_api_uploads WHERE id = ? AND object_key = ? RETURNING holder',
          event.id, event.objectKey).toArray()[0];
        if (!removed) throw new Error('Missing API upload for deletion');
        this.sql.exec("DELETE FROM mailbox_unusable_sources WHERE kind = 'upload' AND id = ?", event.id);
        this.enqueueRelease(this.journal.revision() + 1, event.objectKey, removed.holder);
        break;
      }
      case 'api_source_lost': {
        if ((event.kind !== 'draft' && event.kind !== 'upload' && event.kind !== 'send') || !bounded(event.id, 256) || !bounded(event.holder, 256)) {
          throw new Error('Invalid unusable source');
        }
        const table = event.kind === 'draft' ? 'drafts' : event.kind === 'send' ? 'mailbox_sends' : 'mailbox_api_uploads';
        const marked = this.sql.exec(`INSERT OR REPLACE INTO mailbox_unusable_sources(kind, id, holder)
          SELECT ?, id, holder FROM ${table} WHERE id = ? AND holder = ?`, event.kind, event.id, event.holder);
        if (marked.rowsWritten) this.sql.exec("INSERT OR IGNORE INTO mailbox_alerts(code, since) VALUES ('holder_source_lost', ?)", Date.now());
        break;
      }
      case 'setting':
        if ((event.kind !== 'filter' && event.kind !== 'send-as') || !bounded(event.id, 256) || !bounded(event.definition, 8192)) {
          throw new Error('Invalid mailbox setting');
        }
        storedJson(event.definition);
        this.sql.exec('INSERT INTO settings VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET definition=excluded.definition',
          event.kind, event.id, event.definition);
        break;
      case 'flags': {
        if (!isDeliveryId(event.id) || !count(event.flags) || !Array.isArray(event.labels) || event.labels.length > 64 ||
            event.labels.some(id => !bounded(id, 256))) throw new Error('Invalid flags');
        const updated = this.sql.exec(`UPDATE messages SET folder_rev = folder_rev + CASE WHEN (flags & ${FOLDER_MASK}) = (?1 & ${FOLDER_MASK}) THEN 0 ELSE 1 END,
          flags = ?1 WHERE id = ?2`, event.flags, event.id);
        if (!updated.rowsWritten) throw new Error('Missing message for flag change');
        this.sql.exec('DELETE FROM message_labels WHERE message_id = ?', event.id);
        for (const id of new Set(event.labels)) this.sql.exec('INSERT INTO message_labels VALUES (?, ?)', event.id, id);
        if (event.expiresAt === null) this.sql.exec('DELETE FROM mailbox_api_expiry WHERE id = ?', event.id);
        else if (event.expiresAt !== undefined) {
          if (!count(event.expiresAt)) throw new Error('Invalid message expiry');
          this.sql.exec('INSERT OR REPLACE INTO mailbox_api_expiry VALUES (?, ?)', event.id, event.expiresAt);
        }
        break;
      }
      case 'draft': {
        const generated = typeof event.rawKey === 'string' && parseObjectKey(event.rawKey)?.kind === 'raw';
        if (!bounded(event.id, 256) || !bounded(event.holder, 256) || typeof event.rawKey !== 'string' ||
            (!generated && (!event.rawKey.startsWith('drafts/') || !isObjectKey(event.rawKey)))) {
          throw new Error('Invalid draft');
        }
        if (event.attachmentKeys !== undefined || event.uploadIds !== undefined) {
          if (!Array.isArray(event.attachmentKeys) || event.attachmentKeys.length > LIMITS.attachmentsPerMessage ||
              event.attachmentKeys.some(key => typeof key !== 'string' || !parseObjectKey(key)) ||
              !Array.isArray(event.uploadIds) || event.uploadIds.length > LIMITS.attachmentsPerMessage ||
              event.uploadIds.some(id => !bounded(id, 64))) throw new Error('Invalid draft attachments');
          if (!snapshot) this.deferDraftRelease(event.id);
        }
        this.sql.exec("DELETE FROM mailbox_unusable_sources WHERE kind = 'draft' AND id = ?", event.id);
        this.sql.exec('INSERT INTO drafts VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET raw_key=excluded.raw_key, holder=excluded.holder',
          event.id, event.rawKey, event.holder);
        if (event.attachmentKeys && event.uploadIds) {
          this.sql.exec('DELETE FROM mailbox_api_draft_objects WHERE draft_id = ?', event.id);
          this.sql.exec('DELETE FROM mailbox_api_draft_uploads WHERE draft_id = ?', event.id);
          for (const key of new Set(event.attachmentKeys)) this.sql.exec('INSERT INTO mailbox_api_draft_objects VALUES (?, ?)', event.id, key);
          for (const id of new Set(event.uploadIds)) this.sql.exec('INSERT INTO mailbox_api_draft_uploads VALUES (?, ?)', event.id, id);
        }
        if (event.linkUploadIds !== undefined) {
          if (!Array.isArray(event.linkUploadIds) || event.linkUploadIds.length > LIMITS.fileLinksPerMessage ||
              !event.linkUploadIds.every(isLinkUploadId) || new Set(event.linkUploadIds).size !== event.linkUploadIds.length) {
            throw new Error('Invalid link upload references');
          }
          this.sql.exec('DELETE FROM mailbox_link_claims WHERE draft_id = ? AND send_id IS NULL', event.id);
          for (const id of event.linkUploadIds) this.sql.exec('INSERT INTO mailbox_link_claims VALUES (?, ?, NULL)', id, event.id);
        }
        if (event.revision != null || event.updatedAt != null) {
          if (!bounded(event.revision, 64) || !count(event.updatedAt)) throw new Error('Invalid API draft metadata');
          this.sql.exec('INSERT OR REPLACE INTO mailbox_api_drafts VALUES (?, ?, ?)', event.id, event.revision, event.updatedAt);
        }
        if (!snapshot && generated) {
          const seq = this.journal.revision() + 1;
          for (const key of new Set([event.rawKey, ...(event.attachmentKeys ?? [])])) this.enqueueConfirmation(seq, key, event.holder);
        }
        break;
      }
      case 'draft_delete':
        if (!bounded(event.id, 256)) throw new Error('Invalid draft deletion');
        if (event.deferRelease) this.deferDraftRelease(event.id);
        this.sql.exec('DELETE FROM mailbox_link_claims WHERE draft_id = ? AND send_id IS NULL', event.id);
        this.sql.exec("DELETE FROM mailbox_unusable_sources WHERE kind = 'draft' AND id = ?", event.id);
        this.sql.exec('DELETE FROM drafts WHERE id = ?', event.id);
        break;
      case 'bayes':
        if (!bounded(event.token, 256) || !count(event.ham) || !count(event.spam)) throw new Error('Invalid Bayes counts');
        this.sql.exec('INSERT INTO bayes VALUES (?, ?, ?) ON CONFLICT(token) DO UPDATE SET ham=excluded.ham, spam=excluded.spam',
          event.token, event.ham, event.spam);
        break;
      case 'case_state': {
        if (!isDeliveryId(event.threadId)) throw new Error('Invalid case ID');
        if (event.closedAt === null) this.sql.exec('DELETE FROM mailbox_closed_cases WHERE thread_id = ?', event.threadId);
        else this.sql.exec('INSERT INTO mailbox_closed_cases VALUES (?, ?, ?)', event.threadId, event.closedAt, caseDeadline(event.closedAt));
        break;
      }
      case 'purge': {
        const row = this.sql.exec<{ rowid: number; threadId: string; fingerprint: string }>(
          'SELECT rowid, thread_id AS threadId, dedupe_key AS fingerprint FROM messages WHERE id = ?', event.id).one();
        const seq = this.journal.revision() + 1;
        for (const key of this.messageObjectKeys(event.id)) this.enqueueRelease(seq, key, this.referenceFor(event.id));
        if (event.caseRetention) {
          this.sql.exec('DELETE FROM fingerprints WHERE key = ?', row.fingerprint);
          this.sql.exec('INSERT OR REPLACE INTO mailbox_case_purge_checkpoint VALUES (1, ?)', seq);
        }
        this.sql.exec('DELETE FROM fts WHERE rowid = ?', row.rowid);
        this.sql.exec('DELETE FROM message_labels WHERE message_id = ?', event.id);
        this.sql.exec('DELETE FROM attachments WHERE message_id = ?', event.id);
        this.sql.exec('DELETE FROM messages WHERE id = ?', event.id);
        this.sql.exec('UPDATE threads SET count = count - 1 WHERE id = ?', row.threadId);
        if (event.caseRetention) this.sql.exec('DELETE FROM threads WHERE id = ? AND count = 0', row.threadId);
        break;
      }
      case 'file_sent': {
        if (!isDeliveryId(event.id) || !isDeliveryId(event.messageId) || !count(event.folderRev)) throw new Error('Invalid sent-copy filing');
        this.sql.exec('INSERT INTO receipts VALUES (?)', event.id);
        const copy = this.sql.exec<{ flags: number; rev: number }>(`SELECT m.flags, m.folder_rev AS rev FROM messages m
          WHERE m.id = ? AND EXISTS (SELECT 1 FROM mailbox_sends s WHERE s.message_id = m.id)`, event.messageId).toArray()[0];
        if (!copy || copy.rev !== event.folderRev || !(copy.flags & SENT) || (copy.flags & FOLDER_MASK) === 0) break;
        this.sql.exec('UPDATE messages SET flags = ?, folder_rev = folder_rev + 1 WHERE id = ?', copy.flags & ~FOLDER_MASK, event.messageId);
        this.sql.exec('DELETE FROM mailbox_api_expiry WHERE id = ?', event.messageId);
        break;
      }
      case 'send_create': {
        const { send, result } = event;
        checkSendRecord(send);
        this.sql.exec(`INSERT INTO mailbox_sends (id, draft_id, state, created_at, undo_until, holder, record, created_seq, finish_pending)
          VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, 0)`, send.id, send.draftId, send.createdAt, send.undoUntil, send.draft.holder,
        JSON.stringify(send), this.journal.revision() + 1);
        for (const id of new Set(send.uploadIds)) this.sql.exec('INSERT INTO mailbox_send_uploads VALUES (?, ?)', send.id, id);
        this.insertSendLinks(send);
        this.sql.exec(`INSERT OR REPLACE INTO mailbox_unusable_sources(kind, id, holder)
          SELECT 'send', ?, holder FROM mailbox_unusable_sources WHERE kind = 'draft' AND id = ? AND holder = ?`,
        send.id, send.draftId, send.draft.holder);
        this.sql.exec("DELETE FROM mailbox_unusable_sources WHERE kind = 'draft' AND id = ?", send.draftId);
        this.sql.exec('DELETE FROM drafts WHERE id = ?', send.draftId);
        this.apply({ type: 'api_result', ...result });
        break;
      }
      case 'send_undo': {
        const row = validSendId(event.id) ? sendRow(this.sql, event.id) : undefined;
        if (!row || row.state !== 'pending' || !bounded(event.revision, 64) || !epochMs(event.updatedAt)) throw new Error('Invalid send undo');
        const seq = this.journal.revision() + 1;
        this.sql.exec(`UPDATE mailbox_sends SET state = 'cancelled', finish_pending = 1, terminal_seq = ? WHERE id = ?`, seq, row.id);
        const { draft, attachmentKeys, uploadIds } = row.record;
        this.sql.exec('INSERT INTO drafts VALUES (?, ?, ?)', row.draftId, draft.rawKey, draft.holder);
        this.sql.exec('INSERT INTO mailbox_api_drafts VALUES (?, ?, ?)', row.draftId, event.revision, event.updatedAt);
        for (const key of new Set(attachmentKeys)) this.sql.exec('INSERT INTO mailbox_api_draft_objects VALUES (?, ?)', row.draftId, key);
        for (const id of new Set(uploadIds)) this.sql.exec('INSERT INTO mailbox_api_draft_uploads VALUES (?, ?)', row.draftId, id);
        this.sql.exec('DELETE FROM mailbox_send_uploads WHERE send_id = ?', row.id);
        this.sql.exec('UPDATE mailbox_link_claims SET send_id = NULL WHERE draft_id = ? AND send_id = ?', row.draftId, row.id);
        this.sql.exec(`INSERT OR REPLACE INTO mailbox_unusable_sources(kind, id, holder)
          SELECT 'draft', ?, holder FROM mailbox_unusable_sources WHERE kind = 'send' AND id = ?`, row.draftId, row.id);
        this.sql.exec("DELETE FROM mailbox_unusable_sources WHERE kind = 'send' AND id = ?", row.id);
        this.apply({ type: 'api_result', ...event.result });
        break;
      }
      case 'send_release': {
        const row = validSendId(event.id) ? sendRow(this.sql, event.id) : undefined;
        if (!row || row.state !== 'pending' || (event.at !== undefined && !epochMs(event.at))) throw new Error('Invalid send release');
        this.sql.exec(`UPDATE mailbox_sends SET state = 'releasing', release_seq = ?, released_at = ? WHERE id = ?`, this.journal.revision() + 1,
          event.at ?? null, row.id);
        break;
      }
      case 'send_queued': {
        const message = { ...event.message, type: 'message' as const };
        const { flags } = event.message;
        delete (message as Partial<SentCopy>).flags;
        validMessage(message);
        if (!count(flags)) throw new Error('Invalid sent copy');
        this.queuedState(event.id, message.id, event.kinds, message.rawKey);
        this.upsertThread(message.threadId, '', message.subjectKey, message.createdAt);
        this.insertRestoredMessage(message, flags);
        break;
      }
      case 'send_fail': {
        const row = validSendId(event.id) ? sendRow(this.sql, event.id) : undefined;
        if (!row || (row.state !== 'releasing' && row.state !== 'pending') || !SEND_FAILURES.includes(event.reason)) throw new Error('Invalid send failure');
        checkKinds(event.kinds, row.record);
        this.sql.exec(`UPDATE mailbox_sends SET state = 'failed', reason = ?, finish_pending = 1, terminal_seq = ? WHERE id = ?`,
          event.reason, this.journal.revision() + 1, row.id);
        this.sql.exec('DELETE FROM mailbox_send_recipients WHERE send_id = ?', row.id);
        for (const [idx, kind] of event.kinds.entries()) {
          this.sql.exec(`INSERT INTO mailbox_send_recipients VALUES (?, ?, ?, 'failed', ?)`, row.id, idx, kind, event.reason);
        }
        break;
      }
      case 'send_finish': {
        const row = validSendId(event.id) ? sendRow(this.sql, event.id) : undefined;
        if (!row || !row.finishPending || !TERMINAL.includes(row.state)) throw new Error('Invalid send finish');
        this.sql.exec('UPDATE mailbox_sends SET finish_pending = 0 WHERE id = ?', row.id);
        if (row.state !== 'cancelled') {
          const seq = this.journal.revision() + 1;
          for (const key of new Set([row.record.draft.rawKey, ...row.record.attachmentKeys])) this.enqueueRelease(seq, key, row.holder);
        }
        this.sql.exec('DELETE FROM mailbox_send_uploads WHERE send_id = ?', row.id);
        this.sql.exec("DELETE FROM mailbox_unusable_sources WHERE kind = 'send' AND id = ?", row.id);
        this.sql.exec('DELETE FROM mailbox_send_release_list WHERE send_id = ?', row.id);
        break;
      }
      case 'send_window': {
        const row = validSendId(event.id) ? sendRow(this.sql, event.id) : undefined;
        if (!row || row.state !== 'pending' || !epochMs(event.undoUntil) || event.undoUntil < row.undoUntil) throw new Error('Invalid send window');
        this.sql.exec('UPDATE mailbox_sends SET undo_until = ? WHERE id = ?', event.undoUntil, row.id);
        break;
      }
      case 'link_state': {
        const { sendId, linkId, revokedAt, deletedAt, expiredAt } = event;
        if (!validSendId(sendId) || !isLinkId(linkId) || (revokedAt === undefined && expiredAt === undefined) ||
            (revokedAt !== undefined && !epochMs(revokedAt)) || (deletedAt !== undefined && (revokedAt === undefined || !epochMs(deletedAt))) ||
            (expiredAt !== undefined && !epochMs(expiredAt))) {
          throw new Error('Invalid link state');
        }
        const updated = this.sql.exec(`UPDATE mailbox_send_links SET revoked_at = coalesce(revoked_at, ?), deleted_at = coalesce(deleted_at, ?),
          expired_at = coalesce(expired_at, ?) WHERE link_id = ? AND send_id = ? RETURNING link_id`,
        revokedAt ?? null, deletedAt ?? null, expiredAt ?? null, linkId, sendId).toArray();
        if (updated.length !== 1) throw new Error('Invalid link state');
        break;
      }
      case 'send_progress': {
        const row = validSendId(event.id) ? sendRow(this.sql, event.id) : undefined;
        const final = event.state === 'sent' || event.state === 'partial' || event.state === 'failed';
        if (!row || row.queuedSeq === null || row.state === 'cancelled' || row.state === 'pending' || row.state === 'releasing' ||
            !['queued', 'sending', 'delayed', 'sent', 'partial', 'failed'].includes(event.state) ||
            (event.terminal !== undefined && event.terminal !== true)) throw new Error('Invalid send progress');
        const terminal = TERMINAL.includes(row.state);
        if (event.terminal ? terminal || !final : terminal !== final) throw new Error('Invalid send progress');
        checkDispatch(event.dispatch);
        const size = row.record.recipients.length;
        const list = <T>(value: T[] | undefined, limit: number): T[] => {
          if (value === undefined) return [];
          if (!Array.isArray(value) || value.length > limit) throw new Error('Invalid send progress');
          return value;
        };
        const recipients = list(event.recipients, size), fences = list(event.fences, 64), marks = list(event.marks, 64 * size);
        const added = list(event.releaseAdd, 64), removed = list(event.releaseRemove, 64);
        for (const change of recipients) {
          if (!change || !count(change.idx) || change.idx >= size || !LEDGER_STATES.includes(change.state) ||
              (change.reason !== null && !validReason(change.reason))) throw new Error('Invalid send ledger change');
        }
        fences.forEach(checkFence);
        for (const mark of marks) checkMark(mark, size);
        [...added, ...removed].forEach(checkReleaseEntry);
        if (event.terminal) {
          this.sql.exec('UPDATE mailbox_sends SET state = ?, finish_pending = 1, terminal_seq = ? WHERE id = ?', event.state, this.journal.revision() + 1, row.id);
        } else this.sql.exec('UPDATE mailbox_sends SET state = ? WHERE id = ?', event.state, row.id);
        const d = event.dispatch;
        this.sql.exec(`INSERT OR REPLACE INTO mailbox_send_dispatch VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row.id, d.attempt,
          d.leaseEpoch, d.leaseAttempt, d.leaseUntil, d.nextAttemptAt, d.delayedUntil, d.ambiguous, d.providerWait, d.refusals, d.outages,
          d.unfinished, d.heldAt, d.graceUntil, d.graceReason);
        for (const { idx, state, reason } of recipients) {
          const updated = this.sql.exec('UPDATE mailbox_send_recipients SET state = ?, reason = ? WHERE send_id = ? AND idx = ? RETURNING idx',
            state, reason, row.id, idx).toArray();
          if (updated.length !== 1) throw new Error('Missing send ledger row');
        }
        for (const f of fences) {
          // An upsert: a replace would delete the fence's Mark set through its foreign key.
          this.sql.exec(`INSERT INTO mailbox_send_fences VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(send_id, epoch, attempt) DO UPDATE SET
            lease_until = excluded.lease_until, marked = excluded.marked, authorized = excluded.authorized, outcome = excluded.outcome`,
          row.id, f.epoch, f.attempt, f.leaseUntil, f.marked ? 1 : 0, f.authorized ? 1 : 0, f.outcome);
        }
        for (const m of marks) {
          this.sql.exec('INSERT OR REPLACE INTO mailbox_send_marks VALUES (?, ?, ?, ?, ?, ?)', row.id, m.epoch, m.attempt, m.idx, m.outcome, m.providerId);
        }
        for (const f of added) this.sql.exec('INSERT OR IGNORE INTO mailbox_send_release_list VALUES (?, ?, ?)', row.id, f.epoch, f.attempt);
        for (const f of removed) this.sql.exec('DELETE FROM mailbox_send_release_list WHERE send_id = ? AND epoch = ? AND attempt = ?', row.id, f.epoch, f.attempt);
        break;
      }
      default: throw new Error('Unexpected journal event');
    }
  }

  private insertSendLinks(send: SendRecord, cancelled = false): void {
    for (const [idx, link] of (send.links ?? []).entries()) {
      this.sql.exec('INSERT INTO mailbox_send_links (link_id, send_id, idx, created_at) VALUES (?, ?, ?, ?)', link.id, send.id, idx, send.createdAt);
      if (link.uploadId && !cancelled) {
        const claim = this.sql.exec(`INSERT INTO mailbox_link_claims VALUES (?, ?, ?)
          ON CONFLICT(upload_id) DO UPDATE SET send_id = excluded.send_id
          WHERE draft_id = excluded.draft_id AND send_id IS NULL RETURNING upload_id`, link.uploadId, send.draftId, send.id).toArray();
        if (claim.length !== 1) throw new Error('Invalid send link ownership');
      }
    }
  }

  private queuedState(id: string, messageId: string, kinds: SendRecipientKind[], rawKey: string): void {
    const row = validSendId(id) ? sendRow(this.sql, id) : undefined;
    if (!row || row.state !== 'releasing' || messageId !== sentCopyId(row.id) || parseObjectKey(rawKey)?.kind !== 'raw') throw new Error('Invalid queued send');
    checkKinds(kinds, row.record);
    this.sql.exec(`UPDATE mailbox_sends SET state = 'queued', message_id = ?, queued_seq = ?, raw_key = ? WHERE id = ?`,
      messageId, this.journal.revision() + 1, rawKey, row.id);
    this.sql.exec('DELETE FROM mailbox_send_recipients WHERE send_id = ?', row.id);
    for (const [idx, kind] of kinds.entries()) this.sql.exec(`INSERT INTO mailbox_send_recipients VALUES (?, ?, ?, 'pending', NULL)`, row.id, idx, kind);
  }

  commitSentCopy(id: string, rawKey: string, createdAt: number, parsed: ParsedMail, flags: number, kinds: SendRecipientKind[]): void {
    const messageId = sentCopyId(id);
    if (this.sql.exec('SELECT 1 FROM messages WHERE id = ?', messageId).toArray().length) throw new Error('Sent copy already indexed');
    const prepared: Prepared = { ...parsed, attachments: parsed.attachments.map(({ external: _external, ...attachment }) => ({ ...attachment, key: null })) };
    const { type: _type, ...message } = this.insertMessage({ id: messageId, rawKey, createdAt }, prepared, 'none');
    this.sql.exec('UPDATE messages SET flags = ? WHERE id = ?', flags, messageId);
    const event: JournalEvent = { type: 'send_queued', id, message: { ...message, flags }, kinds };
    this.queuedState(id, messageId, kinds, rawKey);
    this.journal.append(event);
  }

  messageObjectKeys(id: string): string[] {
    const message = this.sql.exec<{ key: string; attKeys: string }>(
      'SELECT raw_key AS key, att_keys AS attKeys FROM messages WHERE id = ?', id).toArray()[0];
    if (!message) return [];
    const keys = new Set([message.key, ...storedJson(message.attKeys) as string[]]);
    for (const row of this.sql.exec<{ key: string }>(
      'SELECT object_key AS key FROM attachments WHERE message_id = ? AND object_key IS NOT NULL ORDER BY part', id)) keys.add(row.key);
    return [...keys];
  }

  nonDerivedPage(table: SnapshotTable, after: string) {
    switch (table) {
      case 'messages': return this.sql.exec<{ id: string; rawKey: string; flags: number; gmailId: string | null; internalDate: number }>(
        `SELECT id, raw_key AS rawKey, flags, gmail_id AS gmailId, internal_date AS internalDate, thread_id AS threadId, auth
         FROM messages WHERE id > ? ORDER BY id LIMIT 64`, after)
        .toArray().map(row => ({ ...row, labels: this.sql.exec<{ label: string }>(
          'SELECT label_id AS label FROM message_labels WHERE message_id = ? ORDER BY label_id', row.id).toArray().map(x => x.label) }));
      case 'labels': return this.sql.exec('SELECT id, name FROM labels WHERE id > ? ORDER BY id LIMIT 64', after).toArray();
      case 'drafts': return this.sql.exec('SELECT id, raw_key AS rawKey, holder FROM drafts WHERE id > ? ORDER BY id LIMIT 64', after).toArray();
      case 'bayes': return this.sql.exec('SELECT token AS id, ham, spam FROM bayes WHERE token > ? ORDER BY token LIMIT 64', after).toArray();
      case 'settings': return this.sql.exec('SELECT kind, id, definition FROM settings ORDER BY kind, id LIMIT 64').toArray();
    }
  }

  captureSnapshot(): number {
    return this.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM backup_capture');
      this.sql.exec(`INSERT INTO backup_capture(kind, value)
        SELECT 'label', json_object('id', id, 'name', name) FROM labels;
        INSERT INTO backup_capture(kind, value)
        SELECT 'message', json_object('id', id, 'rawKey', raw_key, 'createdAt', internal_date, 'threadId', thread_id,
          'flags', flags, 'folderRev', folder_rev, 'gmailId', gmail_id, 'dedupeKey', dedupe_key, 'auth', auth, 'attKeys', json(att_keys),
          'expiresAt', (SELECT expires_at FROM mailbox_api_expiry WHERE id = m.id),
          'labels', json((SELECT json_group_array(label_id) FROM message_labels WHERE message_id = m.id)))
        FROM messages AS m;
        INSERT INTO backup_capture(kind, value)
        SELECT 'thread', json_object('id', id, 'assigned', assigned, 'lastDate', last_date, 'count', count, 'subjectKey', subject_key)
        FROM threads WHERE count > 0;
        INSERT INTO backup_capture(kind, value)
        SELECT 'case_state', json_object('threadId', thread_id, 'closedAt', closed_at) FROM mailbox_closed_cases;
        INSERT INTO backup_capture(kind, value)
        SELECT 'api_upload', json_object('id', id, 'objectKey', object_key, 'name', name, 'mediaType', media_type,
          'size', size, 'expiresAt', expires_at, 'holder', holder) FROM mailbox_api_uploads;
        INSERT INTO backup_capture(kind, value)
        SELECT 'draft', json_object('id', d.id, 'rawKey', d.raw_key, 'holder', d.holder, 'revision', a.revision, 'updatedAt', a.updated_at,
          'attachmentKeys', json((SELECT json_group_array(object_key) FROM mailbox_api_draft_objects WHERE draft_id = d.id)),
          'uploadIds', json((SELECT json_group_array(upload_id) FROM mailbox_api_draft_uploads WHERE draft_id = d.id)),
          'linkUploadIds', json((SELECT json_group_array(upload_id) FROM mailbox_link_claims WHERE draft_id = d.id AND send_id IS NULL)))
        FROM drafts d LEFT JOIN mailbox_api_drafts a ON a.id = d.id;
        INSERT INTO backup_capture(kind, value)
        SELECT 'send', json_object('id', id, 'draftId', draft_id, 'state', state, 'createdAt', created_at, 'undoUntil', undo_until,
          'holder', holder, 'record', json(record), 'createdSeq', created_seq, 'releaseSeq', release_seq, 'queuedSeq', queued_seq,
          'terminalSeq', terminal_seq, 'messageId', message_id, 'reason', reason, 'finishPending', finish_pending, 'rawKey', raw_key,
          'releasedAt', released_at) FROM mailbox_sends;
        INSERT INTO backup_capture(kind, value)
        SELECT 'send_recipient', json_object('sendId', send_id, 'idx', idx, 'kind', kind, 'state', state, 'reason', reason)
        FROM mailbox_send_recipients;
        INSERT INTO backup_capture(kind, value)
        SELECT 'send_dispatch', json_object('sendId', send_id, 'attempt', attempt, 'leaseEpoch', lease_epoch, 'leaseAttempt', lease_attempt,
          'leaseUntil', lease_until, 'nextAttemptAt', next_attempt_at, 'delayedUntil', delayed_until, 'ambiguous', ambiguous,
          'providerWait', provider_wait, 'refusals', refusals, 'outages', outages, 'unfinished', unfinished, 'heldAt', held_at, 'graceUntil', grace_until,
          'graceReason', grace_reason) FROM mailbox_send_dispatch;
        INSERT INTO backup_capture(kind, value)
        SELECT 'send_fence', json_object('sendId', send_id, 'epoch', epoch, 'attempt', attempt, 'leaseUntil', lease_until,
          'marked', json(CASE marked WHEN 1 THEN 'true' ELSE 'false' END), 'authorized', json(CASE authorized WHEN 1 THEN 'true' ELSE 'false' END),
          'outcome', outcome) FROM mailbox_send_fences;
        INSERT INTO backup_capture(kind, value)
        SELECT 'send_mark', json_object('sendId', send_id, 'epoch', epoch, 'attempt', attempt, 'idx', idx, 'outcome', outcome, 'providerId', provider_id)
        FROM mailbox_send_marks;
        INSERT INTO backup_capture(kind, value)
        SELECT 'send_release', json_object('sendId', send_id, 'epoch', epoch, 'attempt', attempt) FROM mailbox_send_release_list;
        INSERT INTO backup_capture(kind, value)
        SELECT 'link_state', json_object('sendId', send_id, 'linkId', link_id, 'revokedAt', revoked_at, 'deletedAt', deleted_at, 'expiredAt', expired_at)
        FROM mailbox_send_links WHERE revoked_at IS NOT NULL OR expired_at IS NOT NULL;
        INSERT INTO backup_capture(kind, value)
        SELECT 'pending_release', json_object('seq', seq, 'key', object_key, 'holder', holder) FROM mailbox_pending_releases;
        INSERT INTO backup_capture(kind, value)
        SELECT 'pending_confirmation', json_object('seq', seq, 'key', object_key, 'holder', holder, 'publishedAt', published_at)
        FROM mailbox_pending_confirmations;
        INSERT INTO backup_capture(kind, value)
        SELECT 'api_source_lost', json_object('kind', kind, 'id', id, 'holder', holder) FROM mailbox_unusable_sources;
        INSERT INTO backup_capture(kind, value)
        SELECT 'api_settings', json_object('definition', definition) FROM mailbox_api_settings;
        INSERT INTO backup_capture(kind, value)
        SELECT 'api_result', json_object('key', key, 'fingerprint', fingerprint, 'expiresAt', expires_at, 'result', result)
        FROM mailbox_api_idempotency;
        INSERT INTO backup_capture(kind, value)
        SELECT 'bayes', json_object('token', token, 'ham', ham, 'spam', spam) FROM bayes;
        INSERT INTO backup_capture(kind, value)
        SELECT 'setting', json_object('kind', kind, 'id', id, 'definition', definition) FROM settings;
        INSERT INTO backup_capture(kind, value)
        SELECT 'receipt', json_quote(id) FROM receipts;
        INSERT INTO backup_capture(kind, value)
        SELECT 'fingerprint', json_quote(key) FROM fingerprints;`);
      return this.journal.revision();
    });
  }

  snapshotPage(after: number): SnapshotRow[] {
    return this.sql.exec<SnapshotRow>('SELECT row_no, kind, value FROM backup_capture WHERE row_no > ? ORDER BY row_no LIMIT 64', after).toArray();
  }

  clearSnapshot() { this.sql.exec('DELETE FROM backup_capture'); }

  resetForRestore() {
    this.sql.exec(`DELETE FROM fts; DELETE FROM message_labels; DELETE FROM attachments; DELETE FROM messages; DELETE FROM mailbox_closed_cases; DELETE FROM threads;
      DELETE FROM mailbox_copy_checked; DELETE FROM receipts; DELETE FROM fingerprints; DELETE FROM labels; DELETE FROM drafts; DELETE FROM bayes;
      DELETE FROM mailbox_case_purge_checkpoint;
      DELETE FROM mailbox_api_uploads; DELETE FROM mailbox_pending_releases; DELETE FROM mailbox_pending_confirmations;
      DELETE FROM mailbox_unusable_sources;
      DELETE FROM mailbox_send_marks; DELETE FROM mailbox_send_fences; DELETE FROM mailbox_send_release_list; DELETE FROM mailbox_send_dispatch;
      DELETE FROM mailbox_send_stalls; DELETE FROM mailbox_send_recipients; DELETE FROM mailbox_send_uploads; DELETE FROM mailbox_sends;
      DELETE FROM mailbox_send_drivers; DELETE FROM mailbox_send_breaches; DELETE FROM mailbox_send_handoffs;
      DELETE FROM mailbox_send_links; DELETE FROM mailbox_link_routes; DELETE FROM mailbox_link_claims; DELETE FROM mailbox_link_counters;
      DELETE FROM mailbox_send_result_alerts; DELETE FROM mailbox_alerts WHERE code <> 'restore_blocked';
      DELETE FROM settings; DELETE FROM mailbox_api_settings; DELETE FROM mailbox_api_idempotency; DELETE FROM mailbox_api_in_progress;
      DELETE FROM journal; DELETE FROM backup_capture; UPDATE state SET modseq=0, flushed=0 WHERE id=1;`);
    this.sql.exec('DELETE FROM timers WHERE kind <> ?', JOURNAL_FLUSH);
  }

  finishSnapshot(seq: number) {
    this.sql.exec('UPDATE state SET modseq = ?, flushed = ? WHERE id = 1 AND modseq = 0', seq, seq);
    if (this.journal.revision() !== seq) throw new Error('Mailbox snapshot sequence mismatch');
  }

  restoreSnapshotRow(row: SnapshotRow): PendingConfirmation | undefined {
    const value: unknown = storedJson(row.value);
    if (row.kind === 'message') {
      const message = value as SnapshotMessage;
      validMessage({ ...message, type: 'message' }, true);
      if (!count(message.flags) || (message.gmailId !== null && !bounded(message.gmailId, 256))) throw new Error('Invalid snapshot message');
      this.insertRestoredMessage({ ...message, type: 'message' }, 0, message.gmailId);
      this.apply({ type: 'flags', id: message.id, flags: message.flags, labels: message.labels, expiresAt: message.expiresAt });
      if (message.folderRev !== undefined && !count(message.folderRev)) throw new Error('Invalid snapshot message');
      this.sql.exec('UPDATE messages SET folder_rev = ? WHERE id = ?', message.folderRev ?? 0, message.id);
    } else if (row.kind === 'thread') {
      const thread = value as { id: string; assigned: number; lastDate: number; count: number; subjectKey: string };
      if (!isDeliveryId(thread.id) || !count(thread.assigned) || !count(thread.lastDate) || !count(thread.count) ||
          typeof thread.subjectKey !== 'string' || (thread.subjectKey !== '' && !SUBJECT_KEY.test(thread.subjectKey))) {
        throw new Error('Invalid snapshot thread');
      }
      this.sql.exec(`INSERT INTO threads (id, subject_norm, last_date, count, assigned, subject_key) VALUES (?, '', ?, ?, ?, ?)`,
        thread.id, thread.lastDate, thread.count, thread.assigned, thread.subjectKey);
    } else if (row.kind === 'case_state') {
      const { threadId, closedAt } = value as { threadId: string; closedAt: number };
      this.apply({ type: 'case_state', threadId, closedAt });
    } else if (row.kind === 'receipt' || row.kind === 'fingerprint') {
      if (!bounded(value, 2048)) throw new Error('Invalid snapshot key');
      this.sql.exec(`INSERT OR IGNORE INTO ${row.kind === 'receipt' ? 'receipts' : 'fingerprints'} VALUES (?)`, value);
    } else if (row.kind === 'send') {
      const send = value as { id: string; draftId: string; state: string; createdAt: number; undoUntil: number; holder: string;
        record: Parameters<typeof checkSendRecord>[0]; createdSeq: number; releaseSeq: number | null; queuedSeq: number | null;
        terminalSeq: number | null; messageId: string | null; reason: string | null; finishPending: number; rawKey?: string | null; releasedAt?: number | null };
      checkSendRecord(send.record);
      const seqs = [send.releaseSeq, send.queuedSeq, send.terminalSeq];
      if (send.id !== send.record.id || send.draftId !== send.record.draftId || send.holder !== send.record.draft.holder ||
          !epochMs(send.undoUntil) || send.undoUntil < send.record.undoUntil ||
          !['pending', 'releasing', 'queued', 'sending', 'delayed', ...TERMINAL].includes(send.state) || !count(send.createdSeq) ||
          !epochMs(send.createdAt) || !epochMs(send.undoUntil) || seqs.some(seq => seq !== null && !count(seq)) || (send.finishPending !== 0 && send.finishPending !== 1) ||
          (send.messageId !== null && send.messageId !== sentCopyId(send.id)) ||
          (send.reason !== null && !SEND_FAILURES.includes(send.reason as never)) ||
          (send.rawKey != null && parseObjectKey(send.rawKey)?.kind !== 'raw') || (send.releasedAt != null && !epochMs(send.releasedAt))) {
        throw new Error('Invalid snapshot send');
      }
      this.sql.exec(`INSERT INTO mailbox_sends (id, draft_id, state, created_at, undo_until, holder, record, created_seq, release_seq, queued_seq,
        terminal_seq, message_id, reason, finish_pending, raw_key, released_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, send.id,
        send.draftId, send.state, send.createdAt, send.undoUntil, send.holder, JSON.stringify(send.record), send.createdSeq, send.releaseSeq,
        send.queuedSeq, send.terminalSeq, send.messageId, send.reason, send.finishPending, send.rawKey ?? null, send.releasedAt ?? null);
      this.insertSendLinks(send.record, send.state === 'cancelled');
      const finished = send.finishPending === 0 && TERMINAL.includes(send.state as never);
      if (!finished && send.state !== 'cancelled') {
        for (const id of new Set(send.record.uploadIds)) this.sql.exec('INSERT INTO mailbox_send_uploads VALUES (?, ?)', send.id, id);
      }
    } else if (row.kind === 'send_recipient') {
      const entry = value as { sendId: string; idx: number; kind: string; state: string; reason: string | null };
      if (!validSendId(entry.sendId) || !count(entry.idx) || (entry.kind !== 'external' && entry.kind !== 'internal') ||
          !['pending', 'attempting', 'sent', 'failed', 'suppressed'].includes(entry.state) ||
          (entry.reason !== null && !bounded(entry.reason, 64))) throw new Error('Invalid snapshot send recipient');
      this.sql.exec('INSERT INTO mailbox_send_recipients VALUES (?, ?, ?, ?, ?)', entry.sendId, entry.idx, entry.kind, entry.state, entry.reason);
    } else if (row.kind === 'send_dispatch' || row.kind === 'send_fence' || row.kind === 'send_mark' || row.kind === 'send_release') {
      this.restoreSendDispatch(row.kind, value);
    } else if (row.kind === 'link_state') {
      const entry = (value ?? {}) as { sendId?: unknown; linkId?: unknown; revokedAt?: unknown; deletedAt?: unknown; expiredAt?: unknown };
      this.apply({ type: 'link_state', sendId: entry.sendId as string, linkId: entry.linkId as string,
        ...(entry.revokedAt != null && { revokedAt: entry.revokedAt as number }),
        ...(entry.deletedAt != null && { deletedAt: entry.deletedAt as number }),
        ...(entry.expiredAt != null && { expiredAt: entry.expiredAt as number }) });
    } else if (row.kind === 'pending_release') {
      const entry = value as { seq: number; key: string; holder: string };
      this.enqueueRelease(entry.seq, entry.key, entry.holder);
    } else if (row.kind === 'pending_confirmation') {
      const entry = value as PendingConfirmation;
      return this.enqueueConfirmation(entry.seq, entry.key, entry.holder, entry.publishedAt);
    } else if (row.kind === 'label' || row.kind === 'bayes' || row.kind === 'draft' || row.kind === 'setting' ||
      row.kind === 'api_result' || row.kind === 'api_settings' || row.kind === 'api_upload' || row.kind === 'api_source_lost') {
      this.apply({ ...(value as object), type: row.kind } as Exclude<JournalEvent, MessageEvent>, true);
    } else throw new Error('Invalid snapshot state row');
  }

  private restoreSendDispatch(kind: 'send_dispatch' | 'send_fence' | 'send_mark' | 'send_release', value: unknown): void {
    const { sendId, ...entry } = (value ?? {}) as { sendId?: unknown };
    const send = validSendId(sendId) ? sendRow(this.sql, sendId) : undefined;
    if (!send || send.queuedSeq === null) throw new Error('Invalid snapshot send dispatch');
    if (kind === 'send_dispatch') {
      checkDispatch(entry);
      this.sql.exec('INSERT INTO mailbox_send_dispatch VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', send.id, entry.attempt, entry.leaseEpoch,
        entry.leaseAttempt, entry.leaseUntil, entry.nextAttemptAt, entry.delayedUntil, entry.ambiguous, entry.providerWait, entry.refusals,
        entry.outages, entry.unfinished, entry.heldAt, entry.graceUntil, entry.graceReason);
    } else if (kind === 'send_fence') {
      checkFence(entry);
      this.sql.exec('INSERT INTO mailbox_send_fences VALUES (?, ?, ?, ?, ?, ?, ?)', send.id, entry.epoch, entry.attempt, entry.leaseUntil,
        entry.marked ? 1 : 0, entry.authorized ? 1 : 0, entry.outcome);
    } else if (kind === 'send_mark') {
      checkMark(entry, send.record.recipients.length);
      this.sql.exec('INSERT INTO mailbox_send_marks VALUES (?, ?, ?, ?, ?, ?)', send.id, entry.epoch, entry.attempt, entry.idx, entry.outcome, entry.providerId);
    } else {
      checkReleaseEntry(entry);
      this.sql.exec('INSERT INTO mailbox_send_release_list VALUES (?, ?, ?)', send.id, entry.epoch, entry.attempt);
    }
  }

  replayRow(row: JournalRow): void {
    if (row.seq <= this.journal.revision()) {
      if (!this.journal.has(row.seq, row.event)) throw new Error('Conflicting mailbox journal');
      return;
    }
    if (row.seq !== this.journal.revision() + 1) throw new Error('Mailbox journal gap');
    const event = storedJson(row.event) as JournalEvent;
    if (event.type === 'message') {
      validMessage(event);
      this.upsertThread(event.threadId, '', event.subjectKey, event.createdAt);
      this.insertRestoredMessage(event);
    } else this.apply(event);
    this.journal.appendEncoded(row.seq, row.event);
  }

  replay(row: JournalRow): void { this.storage.transactionSync(() => this.replayRow(row)); }
}
