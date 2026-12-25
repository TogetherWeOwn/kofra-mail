import type { ThreadingHeaders } from '../../../contracts/mail-api/src/headers.ts';
import type { SendLink } from './file-links.ts';

export const JOURNAL_PAGE_SIZE = 64;

export type JournalResult = { key: string; fingerprint: string; expiresAt: number; result: string };
export type SendAddress = { email: string; name?: string };
export type SendRecipient = SendAddress & { field: 'to' | 'cc' | 'bcc' };
export type SendRecipientKind = 'external' | 'internal';
export type SendFailure = 'invalid_sender' | 'message_too_large' | 'delivery_error' | 'link_expired';
export type SendRecord = {
  id: string; draftId: string; createdAt: number; undoUntil: number; dateAt: number; undoSeconds: number;
  boundary: string; messageId: string;
  ownerUserId: string; from: { email: string; name: string }; replyTo: [] | [SendAddress]; builderVersion: number;
  providerReplyHeaders?: Required<ThreadingHeaders>;
  draft: { rawKey: string; holder: string; revision: string; updatedAt: number };
  attachmentKeys: string[]; uploadIds: string[]; recipients: SendRecipient[];
  parts: SendPart[];
  links?: SendLink[];
};
export type SendPart = { messageId: string; part: number; digest: string; size: number };
export type SendDispatchRow = {
  attempt: number; leaseEpoch: number | null; leaseAttempt: number | null; leaseUntil: number | null;
  nextAttemptAt: number; delayedUntil: number | null; ambiguous: number; providerWait: number; refusals: number; outages: number;
  unfinished: number; heldAt: number | null; graceUntil: number | null; graceReason: SendFailure | null;
};
export type SendFenceOutcome = 'accepted' | 'rejected' | 'try_later' | 'outage' | 'ambiguous' | 'delayed' | 'abandoned';
export type SendFenceRow = { epoch: number; attempt: number; leaseUntil: number; marked: boolean; authorized: boolean; outcome: SendFenceOutcome | null };
export type SendMarkRow = { epoch: number; attempt: number; idx: number; outcome: 'sent' | 'suppressed' | 'failed' | null; providerId: string | null };
export type SendLedgerState = 'pending' | 'attempting' | 'sent' | 'failed' | 'suppressed';
export type SendLedgerChange = { idx: number; state: SendLedgerState; reason: string | null };
type SendProgressState = 'queued' | 'sending' | 'delayed' | 'sent' | 'partial' | 'failed';
export type SentCopy = { id: string; rawKey: string; createdAt: number; threadId: string; dedupeKey: string;
  subjectKey: string; auth: string; attKeys: string[]; flags: number };

export type JournalEvent =
  | { type: 'message'; id: string; rawKey: string; createdAt: number; threadId: string; dedupeKey: string;
      subjectKey: string; auth: string; attKeys: string[] }
  | { type: 'receipt'; id: string; releases?: string[] }
  | { type: 'file_sent'; id: string; messageId: string; folderRev: number }
  | { type: 'flags'; id: string; flags: number; labels: string[]; expiresAt?: number | null }
  | { type: 'label'; id: string; name: string }
  | { type: 'label_delete'; id: string }
  | { type: 'setting'; kind: 'filter' | 'send-as'; id: string; definition: string }
  | { type: 'api_settings'; definition: string }
  | { type: 'draft'; id: string; rawKey: string; holder: string; revision?: string; updatedAt?: number;
      uploadIds?: string[]; attachmentKeys?: string[]; linkUploadIds?: string[] }
  | { type: 'draft_delete'; id: string; deferRelease?: true }
  | { type: 'api_upload'; id: string; objectKey: string; name: string; mediaType: string; size: number; expiresAt: number; holder?: string }
  | { type: 'api_upload_delete'; id: string; objectKey: string }
  | { type: 'api_source_lost'; kind: 'draft' | 'upload' | 'send'; id: string; holder: string }
  | { type: 'api_result'; key: string; fingerprint: string; expiresAt: number; result: string }
  | { type: 'api_result_expire'; key: string; expiresAt: number }
  | { type: 'bayes'; token: string; ham: number; spam: number }
  | { type: 'case_state'; threadId: string; closedAt: number | null }
  | { type: 'purge'; id: string; caseRetention?: true }
  | { type: 'send_create'; send: SendRecord; result: JournalResult }
  | { type: 'send_undo'; id: string; revision: string; updatedAt: number; result: JournalResult }
  | { type: 'send_release'; id: string; at?: number }
  | { type: 'send_queued'; id: string; message: SentCopy; kinds: SendRecipientKind[] }
  | { type: 'send_fail'; id: string; reason: SendFailure; kinds: SendRecipientKind[] }
  | { type: 'send_finish'; id: string }
  | { type: 'send_window'; id: string; undoUntil: number }
  | { type: 'link_state'; sendId: string; linkId: string; revokedAt?: number; deletedAt?: number; expiredAt?: number }
  | { type: 'send_progress'; id: string; state: SendProgressState; terminal?: true; dispatch: SendDispatchRow;
      recipients?: SendLedgerChange[]; fences?: SendFenceRow[]; marks?: SendMarkRow[];
      releaseAdd?: { epoch: number; attempt: number }[]; releaseRemove?: { epoch: number; attempt: number }[] };

export type JournalRow = { seq: number; event: string };

export class MailJournal {
  private readonly sql: SqlStorage;
  constructor(sql: SqlStorage) { this.sql = sql; }

  revision(): number { return this.sql.exec<{ modseq: number }>('SELECT modseq FROM state WHERE id = 1').one().modseq; }
  flushed(): number { return this.sql.exec<{ flushed: number }>('SELECT flushed FROM state WHERE id = 1').one().flushed; }

  append(event: JournalEvent): void { this.appendEncoded(this.revision() + 1, JSON.stringify(event)); }

  appendEncoded(seq: number, event: string): void {
    if (seq !== this.revision() + 1) throw new Error('Mailbox journal gap');
    this.sql.exec('INSERT INTO journal(seq, event) VALUES (?, ?)', seq, event);
    this.sql.exec('UPDATE state SET modseq = ? WHERE id = 1', seq);
  }

  page(after: number, through = Number.MAX_SAFE_INTEGER): JournalRow[] {
    return this.sql.exec<JournalRow>('SELECT seq, event FROM journal WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?',
      after, through, JOURNAL_PAGE_SIZE).toArray();
  }

  checkpoint(seq: number): void {
    this.sql.exec('UPDATE state SET flushed = max(flushed, ?) WHERE id = 1 AND modseq >= ?', seq, seq);
  }

  discardThrough(seq: number): void { this.sql.exec('DELETE FROM journal WHERE seq <= ?', seq); }

  chainedAtOrBefore(seq: number): { seq: number; chain: string } | null {
    return this.sql.exec<{ seq: number; chain: string }>(
      'SELECT seq, chain FROM journal WHERE seq <= ? AND chain IS NOT NULL ORDER BY seq DESC LIMIT 1', seq).toArray()[0] ?? null;
  }

  setChain(seq: number, chain: string): void {
    this.sql.exec('UPDATE journal SET chain = ? WHERE seq = ?', chain, seq);
  }

  event(seq: number): string | null {
    return this.sql.exec<{ event: string }>('SELECT event FROM journal WHERE seq = ?', seq).toArray()[0]?.event ?? null;
  }

  has(seq: number, event: string): boolean {
    return this.sql.exec('SELECT 1 FROM journal WHERE seq = ? AND event = ?', seq, event).toArray().length > 0;
  }
}
