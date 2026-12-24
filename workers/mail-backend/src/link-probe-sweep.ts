import { linkKek } from '../../../packages/link-storage/src/kek.ts';
import { recoverLinkProbe } from '../../../packages/link-storage/src/probe.ts';
import { LinkProbeStore, type LinkProbeRow } from '../../../packages/link-storage/src/probe-store.ts';
import type { LinkDatabase } from '../../../packages/link-storage/src/store.ts';

const LEASE = 5 * 60_000, DAY = 24 * 60 * 60_000;
/** The most probes one scheduled run recovers. */
export const LINK_PROBE_PAGE = 12;
/** After this long a recovery sends no more requests; the next run continues. */
const BUDGET_MS = 60_000;

/**
 * Removes what stopped link storage checks left in their buckets (`link_probes`). It needs only
 * `LINK_CRED_KEK`, never the upload or link sweep flags: an admin can check a location while both are off.
 */
export async function sweepLinkProbes(db: LinkDatabase, env: { LINK_CRED_KEK?: string }, now: number): Promise<void> {
  const store = new LinkProbeStore(db);
  const due = await store.due(now, LINK_PROBE_PAGE);
  if (!due.length) return;
  const kek = await linkKek(env.LINK_CRED_KEK);
  const recover = async (claimed: LinkProbeRow): Promise<boolean> => {
    if (!kek) return false;
    const { probe, write } = await store.open(kek, claimed);
    const deadline = Date.now() + BUDGET_MS;
    return recoverLinkProbe(probe, write, { now, fetch: async request => {
      if (Date.now() > deadline) throw new Error('Link probe recovery ran out of time');
      return fetch(request);
    } });
  };
  const results = await Promise.allSettled(due.map(async row => {
    const claimed = await store.claim(row, now + LEASE);
    if (!claimed) return;
    if (await recover(claimed).catch(() => false)) return store.remove(claimed.workspace_id, claimed.nonce);
    if (now - claimed.recover_after >= DAY) {
      await db.prepare('INSERT OR IGNORE INTO mail_alerts (key, source, created_at) VALUES (?, ?, ?)')
        .bind(`delete_failed:${claimed.nonce}`, 'mail:delete_failed', now).run();
    }
    await store.retry(claimed, now);
  }));
  if (results.some(({ status }) => status === 'rejected')) throw new Error('Link probe rows could not be updated');
}
