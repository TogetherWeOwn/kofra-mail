import { linkKek } from '../../../packages/link-storage/src/kek.ts';
import { LinkStorageStore, type LinkDatabase } from '../../../packages/link-storage/src/store.ts';
import { workspaceMailBucket } from './directory.ts';

export type LinkCredentialEnv = { LINK_CRED_KEK?: string; DIRECTORY: D1Database };

export interface LinkReadCredential { accessKeyId: string; secretAccessKey: string }

const locationId = (value: unknown): value is string => typeof value === 'string' && /^[a-z2-7]{26}$/.test(value);

function store(env: LinkCredentialEnv): LinkStorageStore {
  // A stale replica must not keep serving a rotated or deleted location's old key.
  return new LinkStorageStore(env.DIRECTORY.withSession('first-primary') as unknown as LinkDatabase);
}

export async function linkReadCredential(env: LinkCredentialEnv, ws: unknown, loc: unknown): Promise<LinkReadCredential | null> {
  if (typeof ws !== 'string' || !locationId(loc)) return null;
  try { workspaceMailBucket(ws); } catch { return null; }
  const kek = await linkKek(env.LINK_CRED_KEK);
  if (!kek) return null;
  try {
    const credentials = await store(env).credential(kek, ws, loc, 'read', { rewrap: false });
    return credentials && credentials.reveal();
  } catch {
    return null;
  }
}

export async function rewrapLinkCredentials(env: LinkCredentialEnv, limit: number, cursor: string | null = null) {
  const kek = await linkKek(env.LINK_CRED_KEK);
  if (!kek) throw new Error('Link credential KEK unavailable');
  return store(env).rewrapStale(kek, limit, cursor);
}

export async function linkCredentialKeyVersions(env: LinkCredentialEnv): Promise<number[]> {
  return store(env).keyVersionsInUse(Date.now());
}
