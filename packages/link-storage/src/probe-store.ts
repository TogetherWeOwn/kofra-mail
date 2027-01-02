import type { S3Credentials } from './credentials.ts';
import { openCredential, sealCredential, type LinkKek } from './kek.ts';
import { locationFields, refusedZones } from './location.ts';
import type { LinkProbe, LinkProbeJournal } from './probe.ts';
import type { LinkDatabase } from './store.ts';

export interface LinkProbeRow {
  workspace_id: string; nonce: string; endpoint: string; region: string; bucket: string; prefix: string; path_style: number;
  recover_after: number; key_version: number; write_sealed: string; next_attempt_at: number; attempts: number;
}

// A sealed value cannot move between a probe and a stored location.
const sealedFor = (nonce: string) => `link-probe:${nonce}`;
const RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 6 * 60 * 60_000;

/** The `link_probes` rows: what recovery needs after a stopped check, with the candidate write credential sealed. */
export class LinkProbeStore {
  readonly #db: LinkDatabase;
  constructor(db: LinkDatabase) { this.#db = db; }

  journal(kek: LinkKek, workspaceId: string, write: S3Credentials): LinkProbeJournal {
    return {
      record: async ({ fields, nonce, recoverAfter }) => {
        const { version, sealed } = await sealCredential(kek, workspaceId, sealedFor(nonce), 'write', write);
        await this.#db.prepare(`INSERT INTO link_probes (workspace_id, nonce, endpoint, region, bucket, prefix, path_style,
            recover_after, key_version, write_sealed, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(workspaceId, nonce, fields.endpoint, fields.region, fields.bucket, fields.prefix, fields.pathStyle ? 1 : 0,
            recoverAfter, version, sealed, recoverAfter).run();
      },
      clear: ({ nonce }) => this.remove(workspaceId, nonce),
    };
  }

  async remove(workspaceId: string, nonce: string): Promise<void> {
    await this.#db.prepare('DELETE FROM link_probes WHERE workspace_id = ? AND nonce = ?').bind(workspaceId, nonce).run();
  }

  async due(now: number, limit: number): Promise<LinkProbeRow[]> {
    const { results } = await this.#db.prepare('SELECT * FROM link_probes WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?')
      .bind(now, limit).all<LinkProbeRow>();
    return results;
  }

  /** Takes a due row until `until`. Null if another run has it. A run that stops leaves the row due again at `until`. */
  async claim(row: LinkProbeRow, until: number): Promise<LinkProbeRow | null> {
    return this.#db.prepare(`UPDATE link_probes SET next_attempt_at = ?, attempts = attempts + 1
      WHERE workspace_id = ? AND nonce = ? AND next_attempt_at = ? AND attempts = ? RETURNING *`)
      .bind(until, row.workspace_id, row.nonce, row.next_attempt_at, row.attempts).first<LinkProbeRow>();
  }

  /**
   * The probe of a row and its write credential, which is resealed under the current KEK version. Throws if either is unusable.
   * The caller that recorded the row applied its own refused zones; only the required ones are checked again here.
   */
  async open(kek: LinkKek, row: LinkProbeRow): Promise<{ probe: LinkProbe; write: S3Credentials }> {
    const valid = locationFields({ endpoint: row.endpoint, region: row.region, bucket: row.bucket, prefix: row.prefix,
      pathStyle: row.path_style === 1 }, refusedZones([]));
    if (!valid.ok) throw new Error('Invalid link probe location');
    const write = await openCredential(kek, row.workspace_id, sealedFor(row.nonce), 'write', row.key_version, row.write_sealed);
    if (row.key_version !== kek.current) {
      const next = await sealCredential(kek, row.workspace_id, sealedFor(row.nonce), 'write', write);
      await this.#db.prepare(`UPDATE link_probes SET key_version = ?, write_sealed = ? WHERE workspace_id = ? AND nonce = ? AND write_sealed = ?`)
        .bind(next.version, next.sealed, row.workspace_id, row.nonce, row.write_sealed).run();
    }
    return { probe: { fields: valid.fields, nonce: row.nonce, recoverAfter: row.recover_after }, write };
  }

  /** Schedules the next try of a claimed row, later after each failure. */
  async retry(claimed: LinkProbeRow, now: number): Promise<void> {
    const delay = Math.min(RETRY_MS * 2 ** Math.min(claimed.attempts - 1, 10), MAX_RETRY_MS);
    await this.#db.prepare('UPDATE link_probes SET next_attempt_at = ? WHERE workspace_id = ? AND nonce = ? AND next_attempt_at = ? AND attempts = ?')
      .bind(now + delay, claimed.workspace_id, claimed.nonce, claimed.next_attempt_at, claimed.attempts).run();
  }
}
