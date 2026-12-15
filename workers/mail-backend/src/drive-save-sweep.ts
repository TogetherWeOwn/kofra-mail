import type { LinkDatabase } from '../../../packages/link-storage/src/store.ts';

/** The most Drive save records one scheduled run deletes. */
export const DRIVE_SAVE_SWEEP_LIMIT = 100;

/**
 * Deletes Drive save records (`drive:` keys in `directory_api_keys`) whose idempotency retention has ended.
 * Every reader already ignores an expired record, so this only frees the row. Other records are left alone.
 */
export async function sweepDriveSaves(db: LinkDatabase, now: number): Promise<number> {
  const { meta } = await db.prepare(`DELETE FROM directory_api_keys WHERE rowid IN (SELECT rowid FROM directory_api_keys
    WHERE key GLOB 'drive:*' AND expires_at <= ? ORDER BY expires_at LIMIT ?)`).bind(now, DRIVE_SAVE_SWEEP_LIMIT).run();
  return meta.changes ?? 0;
}
