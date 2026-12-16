import { LIMITS, MailApiError, problem } from '@riaklo/mail-contract';
import type { DriveSave, MailErrorCode, Problem } from '@riaklo/mail-contract';
import type { LinkDatabase } from '@riaklo/mail-link-storage';
import { driveSaveNumber } from '../drive-saves.ts';

type DriveFile = { ok: true; value: { id: string; name: string } } | { ok: false; problem: string };

/** Riaklo Drive's `MailSave` entrypoint, reached through a private service binding. */
export interface DriveBinding {
  find(accountId: string, operationId: string): Promise<DriveFile>;
  save(accountId: string, operationId: string, name: string, bytes: ArrayBuffer): Promise<DriveFile>;
}

export interface DriveSaveRequest {
  db: LinkDatabase;
  drive: DriveBinding;
  workspaceId: string;
  mailboxId: string;
  accountId: string;
  idempotencyKey: string;
  messageId: string;
  part: number;
  now: number;
  read(): Promise<{ name: string; bytes: ArrayBuffer }>;
}

// A request that may have stored a file at Drive holds the key for this long before a retry may reconcile.
const IN_PROGRESS_MS = 5 * 60 * 1000;
// A finished save keeps only `done`: the file is Drive's to report. A record from before kept `file` and reads the same.
// `nonce` names this record's Drive operation, so a key used again after its record expired starts a new operation
// instead of finding or recreating an earlier file. A record from before has none and keeps the earlier operation id.
// A page save's record also holds its key and `of`, which names the account user, mailbox and attachment, so a reload
// can find the account's latest page save of the attachment among the records themselves.
type Slot = ({ until: number } | { done: true }) & { nonce?: string; of?: string; page?: string };

// Drive problems a retry can clear. Every other problem is final for this request.
const transient = new Set(['unavailable', 'readOnly', 'pendingUploadsFull']);
const final: Record<string, MailErrorCode> = {
  missing: 'not_found', tooLarge: 'payload_too_large', quota: 'limit_reached', duplicate: 'limit_reached',
  invalid: 'invalid_request', unauthorized: 'forbidden', accountClosed: 'forbidden',
};
const fail = (code: MailErrorCode, extra: { retryAfterSeconds?: number } = {}): never => { throw new MailApiError(problem(code, extra)); };

async function sha256(value: unknown): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))));
}
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function uuid(bytes: Uint8Array): string {
  const h = hex(bytes.slice(0, 16));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// The Drive operation of a save (see `nonce` above).
const operationOf = async ({ accountId, mailboxId }: DriveSaveRequest, idempotencyKey: string, fingerprint: string, nonce: string | undefined) =>
  uuid(await sha256([accountId, mailboxId, idempotencyKey, fingerprint, ...(nonce ? [nonce] : [])]));

function driveFile(result: DriveFile): DriveSave | undefined {
  if (result.ok) return { driveFileId: result.value.id, name: result.value.name };
  if (result.problem === 'missing') return undefined;
  if (transient.has(result.problem)) fail('unavailable', { retryAfterSeconds: 1 });
  fail(final[result.problem] ?? 'internal');
}

/**
 * Saves one attachment into the account user's Drive. The key is pinned to its request in
 * `directory_api_keys` before Drive is called, and Drive stores the file under an operation id
 * derived from the key, the request and the record's nonce, so a retry after a lost reply or a crash
 * returns the first file instead of a second one. Mail keeps no file details: a replay asks Drive.
 * `idempotencyKey` in the result names the save that answered, when it is not the key sent. Mail then answers
 * that save's refusal as `error`, so the response still names it.
 */
export async function saveAttachmentToDrive(request: DriveSaveRequest): Promise<{
  body?: DriveSave; replayed?: boolean; idempotencyKey?: string; error?: Pick<Problem, 'code' | 'retryAfterSeconds' | 'limit' | 'errors'>;
}> {
  const { db, workspaceId, accountId, mailboxId, now } = request;
  const fingerprint = hex(await sha256(['saveAttachmentToDrive', request.messageId, request.part]));
  const where = 'WHERE workspace_id = ? AND key = ?';
  const recordOf = async (idempotencyKey: string) => `drive:${hex(await sha256([accountId, mailboxId, idempotencyKey]))}`;
  // A page numbers its saves of an attachment in its keys. A key a client chose is not a page save.
  const number = await driveSaveNumber(request.messageId, request.part, request.idempotencyKey);
  const of = number === undefined ? undefined : hex(await sha256([accountId, mailboxId, fingerprint]));

  let idempotencyKey = request.idempotencyKey;
  let key = await recordOf(idempotencyKey);
  // A page that saw no answer sends save 0. It answers as the latest page save to start whose record lasts, so a reload
  // recovers a save whose reply was lost, and the page continues from it. Every other key is its own save.
  // A save that never finished, is no longer running and holds no file at Drive stored nothing, whether Drive refused it
  // and Mail could not free its key or it stopped before Drive stored. An earlier save answers instead, when one is left.
  let latest: { key: string; fingerprint: string; result: string } | undefined;
  if (number === 0 && of) {
    const { results } = await db.prepare(`SELECT key, fingerprint, result FROM directory_api_keys WHERE workspace_id = ? AND fingerprint = ?
      AND key GLOB 'drive:*' AND expires_at > ? AND json_extract(result, '$.of') = ? ORDER BY expires_at DESC, rowid DESC`)
      .bind(workspaceId, fingerprint, now, of).all<{ key: string; fingerprint: string; result: string }>();
    for (const record of results) {
      const slot = JSON.parse(record.result) as Slot;
      latest ??= record;
      if (!('until' in slot) || slot.until > now) { latest = record; break; }
      const found = await request.drive.find(accountId, await operationOf(request, slot.page ?? '', fingerprint, slot.nonce))
        .catch(() => fail('unavailable', { retryAfterSeconds: 1 }));
      if (driveFile(found)) { latest = record; break; }
    }
  }
  if (latest) { idempotencyKey = (JSON.parse(latest.result) as Slot).page ?? idempotencyKey; key = latest.key; }
  const row = latest ?? await db.prepare(`SELECT fingerprint, result FROM directory_api_keys ${where} AND expires_at > ?`)
    .bind(workspaceId, key, now).first<{ fingerprint: string; result: string }>();
  const answered = idempotencyKey === request.idempotencyKey ? {} : { idempotencyKey };
  try {
    return { ...await save(request, idempotencyKey, key, row, fingerprint, of), ...answered };
  } catch (error) {
    // A refusal of the save the page reached through a later key names that save, so the page's next key follows it.
    if (answered.idempotencyKey && error instanceof MailApiError) {
      const { code, retryAfterSeconds, limit, errors } = error.problem;
      return { error: { code, retryAfterSeconds, limit, errors }, idempotencyKey };
    }
    throw error;
  }
}

async function save(request: DriveSaveRequest, idempotencyKey: string, key: string, row: { fingerprint: string; result: string } | null | undefined,
  fingerprint: string, of: string | undefined): Promise<{ body: DriveSave; replayed?: boolean }> {
  const { db, drive, workspaceId, accountId, now } = request;
  const where = 'WHERE workspace_id = ? AND key = ?';
  if (row && row.fingerprint !== fingerprint) fail('idempotency_key_reused');
  const slot = row ? JSON.parse(row.result) as Slot : undefined;
  const nonce = slot ? slot.nonce : crypto.randomUUID();
  const operationId = await operationOf(request, idempotencyKey, fingerprint, nonce);
  const page = of ? { of, page: idempotencyKey } : {};
  const claim = JSON.stringify({ until: now + IN_PROGRESS_MS, nonce, ...page } satisfies Slot);
  if (row && slot) {
    // A replay asks Drive again, so it returns only a file Drive still holds for an eligible account.
    // A call that never answers is an outage, as it is on a fresh save.
    if (!('until' in slot)) {
      const found = await drive.find(accountId, operationId).catch(() => fail('unavailable', { retryAfterSeconds: 1 }));
      return { body: driveFile(found) ?? fail('not_found'), replayed: true };
    }
    if (slot.until > now) fail('idempotency_in_progress', { retryAfterSeconds: 1 });
    const taken = await db.prepare(`UPDATE directory_api_keys SET result = ? ${where} AND result = ?`)
      .bind(claim, workspaceId, key, row.result).run();
    if (!taken.meta.changes) fail('idempotency_in_progress', { retryAfterSeconds: 1 });
  } else {
    await db.batch([
      db.prepare(`DELETE FROM directory_api_keys ${where} AND expires_at <= ?`).bind(workspaceId, key, now),
      db.prepare('INSERT INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .bind(workspaceId, key, fingerprint, claim, now + LIMITS.idempotencyRetentionSeconds * 1000),
    ]).catch(() => fail('unavailable', { retryAfterSeconds: 1 }));
    // This request's claim is still the key's record. No other request writes the same claim text.
    if (!await db.prepare(`SELECT 1 FROM directory_api_keys ${where} AND result = ?`).bind(workspaceId, key, claim).first()) fail('idempotency_in_progress', { retryAfterSeconds: 1 });
  }

  const inherited = !!row;
  // Drive may hold a file for this operation once find returns one or the save starts.
  let started = false;
  try {
    const found = driveFile(await drive.find(accountId, operationId));
    started = !!found;
    let file = found;
    if (!file) {
      const attachment = await request.read();
      started = true;
      file = driveFile(await drive.save(accountId, operationId, attachment.name, attachment.bytes)) ?? fail('not_found');
    }
    await db.prepare(`UPDATE directory_api_keys SET result = ? ${where} AND result = ?`)
      .bind(JSON.stringify({ done: true, nonce, ...page } satisfies Slot), workspaceId, key, claim).run();
    return { body: file, replayed: !!found };
  } catch (error) {
    // A key that an earlier request or this save may have used stays bound to this request, and a retry
    // reconciles at once. A fresh key is freed when Drive holds nothing for it or refused the save outright.
    // A 404 means the member discarded the operation in Drive, which stays gone, so the key keeps its nonce.
    const refused = error instanceof MailApiError && error.problem.status < 500 && error.problem.status !== 404;
    const release = inherited || (started && !refused)
      ? db.prepare(`UPDATE directory_api_keys SET result = ? ${where} AND result = ?`).bind(JSON.stringify({ until: 0, nonce, ...page } satisfies Slot), workspaceId, key, claim)
      : db.prepare(`DELETE FROM directory_api_keys ${where} AND result = ?`).bind(workspaceId, key, claim);
    await release.run().catch(() => {});
    if (error instanceof MailApiError) throw error;
    return fail('unavailable', { retryAfterSeconds: 1 });
  }
}
