import { MailApiError, problem, LIMITS } from '@riaklo/mail-contract';
import type { LinkLocation, MailErrorCode, Operation, Problem } from '@riaklo/mail-contract';
import {
  checkLinkLocation, deploymentLocations, keyedFingerprint, linkKek, LinkProbeStore, LinkStorageStore, locationFields, matchesFingerprint, MAX_WORKSPACE_LOCATIONS,
  newLocationId,
  refusedZones, S3Credentials, type Fetcher, type LinkDatabase, type LinkKek, type LinkLocationFields, type LinkLocationUsage, type StoredLocation,
} from '@riaklo/mail-link-storage';
import type { DirectoryDatabase } from './mail-directory.ts';
import type { OperationResult } from './mail-api.ts';

export const LINK_STORAGE_OPS: ReadonlySet<Operation> = new Set<Operation>([
  'listLinkLocations', 'createLinkLocation', 'rotateLinkLocationCredentials', 'deleteLinkLocation',
]);

export interface LinkStorageEnvironment {
  LINK_CRED_KEK?: string;
  LINK_LOCATIONS?: string;
  LINK_REFUSED_ZONES?: string;
  LINK_USAGE?: LinkLocationUsage;
}

export interface LinkStorageContext {
  db: DirectoryDatabase;
  workspaceId: string;
  principal: { role: 'member' | 'admin'; authTime: number };
  env: LinkStorageEnvironment;
  params: Record<string, string>;
  input: Record<string, unknown>;
  idempotencyKey?: string;
  now?: number;
  clock?: () => number;
  fetch?: Fetcher;
}

const fail = (code: MailErrorCode, extra: Omit<Partial<Problem>, 'code' | 'status' | 'type'> = {}): never => {
  throw new MailApiError(problem(code, extra));
};
const invalid = (field: string): never => fail('invalid_request', { errors: [{ field, code: 'invalid' }] });
const iso = (ms: number) => new Date(ms).toISOString();
const locationIdPattern = /^[a-z2-7]{26}$/;
const createFields = ['endpoint', 'region', 'bucket', 'prefix', 'pathStyle', 'read', 'write'];
const IN_PROGRESS = 'in-progress:';
const IN_PROGRESS_MS = 5 * 60_000;

function asLinkLocation(row: StoredLocation): LinkLocation {
  return {
    id: row.locationId, endpoint: row.endpoint, region: row.region, bucket: row.bucket, prefix: row.prefix, pathStyle: row.pathStyle,
    current: row.current, state: row.state, readKeyIdLast4: row.readKeyLast4, writeKeyIdLast4: row.writeKeyLast4,
    createdAt: iso(row.createdAt), rotatedAt: row.rotatedAt === null ? null : iso(row.rotatedAt),
  };
}

function credentialPair(input: Record<string, unknown>): { read: S3Credentials; write: S3Credentials } {
  const read = S3Credentials.from(input.read);
  if (!read) return invalid('/read');
  const write = S3Credentials.from(input.write);
  if (!write) return invalid('/write');
  return { read, write };
}

async function writeConfig(env: LinkStorageEnvironment) {
  const kek = await linkKek(env.LINK_CRED_KEK);
  let configured: unknown;
  try { configured = JSON.parse(env.LINK_REFUSED_ZONES ?? ''); } catch { configured = undefined; }
  const zones = Array.isArray(configured) && configured.length > 0 ? refusedZones(configured) : undefined;
  if (!kek || !zones) return fail('feature_unavailable');
  return { kek, zones };
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(name => [name, canonicalJson((value as Record<string, unknown>)[name])]));
  }
  return value;
}

export async function runLinkStorage(op: Operation, ctx: LinkStorageContext): Promise<OperationResult> {
  if (ctx.principal.role !== 'admin') return fail('forbidden');
  if (op !== 'listLinkLocations' && (ctx.now ?? Date.now()) - ctx.principal.authTime > 600_000) return fail('reauth_required', { maxAgeSeconds: 600 });
  const session = ctx.db.withSession?.('first-primary') ?? ctx.db;
  // D1 statements always have run(); the directory's narrower type omits it.
  const db = session as unknown as LinkDatabase;
  const store = new LinkStorageStore(db);
  const ws = ctx.workspaceId;
  const now = ctx.now ?? Date.now();
  // Rejects only when the probe row cannot be saved; nothing was written to the bucket then.
  const check = (kek: LinkKek, fields: LinkLocationFields, credentials: { read: S3Credentials; write: S3Credentials }, zones: string[]) =>
    checkLinkLocation(fields, credentials, zones, { fetch: ctx.fetch, journal: new LinkProbeStore(db).journal(kek, ws, credentials.write) })
      .catch(() => fail('unavailable'));

  switch (op) {
    case 'listLinkLocations':
      return { body: { deployment: deploymentLocations(ctx.env.LINK_LOCATIONS) !== undefined, items: (await store.list(ws, now)).map(asLinkLocation) } };

    case 'createLinkLocation': {
      const key = ctx.idempotencyKey;
      if (!key) return fail('precondition_required');
      const { kek, zones } = await writeConfig(ctx.env);
      const input = ctx.input;
      const canonical = JSON.stringify([op, canonicalJson(input)]);
      const fingerprint = (await keyedFingerprint(kek, canonical))!;
      const claim = `${IN_PROGRESS}${crypto.randomUUID()}`;
      const replay = async () => {
        const row = await db.prepare('SELECT fingerprint, result FROM directory_api_keys WHERE workspace_id = ? AND key = ? AND expires_at > ?')
          .bind(ws, key, now).first<{ fingerprint: string; result: string }>();
        if (!row) return undefined;
        if (!await matchesFingerprint(kek, canonical, row.fingerprint)) return fail('idempotency_key_reused');
        if (row.result.startsWith(IN_PROGRESS)) return fail('idempotency_in_progress', { retryAfterSeconds: 1 });
        return { body: JSON.parse(row.result) as LinkLocation, replayed: true };
      };
      const earlier = await replay();
      if (earlier) return earlier;
      if (Object.keys(input).some(field => !createFields.includes(field))) return fail('unknown_field');
      const parsed = locationFields(input, zones);
      if (!parsed.ok) return parsed.reason === 'endpoint' ? fail('storage_check_failed', { reason: 'endpoint' }) : invalid(parsed.field || '/');
      const credentials = credentialPair(input);
      if ((await store.list(ws, now)).length >= MAX_WORKSPACE_LOCATIONS) return fail('limit_reached', { limit: MAX_WORKSPACE_LOCATIONS });
      try {
        await db.batch([
          db.prepare('DELETE FROM directory_api_keys WHERE workspace_id = ? AND key = ? AND expires_at <= ?').bind(ws, key, now),
          db.prepare('INSERT INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)')
            .bind(ws, key, fingerprint, claim, now + IN_PROGRESS_MS),
          store.fingerprintVersionStatement(kek.current, now + IN_PROGRESS_MS + LIMITS.idempotencyRetentionSeconds * 1000),
        ]);
      } catch {
        return (await replay()) ?? fail('unavailable');
      }
      try {
        const verdict = await check(kek, parsed.fields, credentials, zones);
        if (!verdict.ok) return fail('storage_check_failed', { reason: verdict.reason });
        const locationId = newLocationId();
        const body = asLinkLocation({ ...parsed.fields, workspaceId: ws, locationId, current: true, state: 'active',
          readKeyLast4: credentials.read.keyIdLast4, writeKeyLast4: credentials.write.keyIdLast4, createdAt: now, rotatedAt: null });
        const ownClaim = { sql: 'EXISTS (SELECT 1 FROM directory_api_keys WHERE workspace_id = ? AND key = ? AND result = ?)', binds: [ws, key, claim] };
        try {
          await db.batch([
            ...await store.createStatements(kek, ws, locationId, parsed.fields, credentials, now, ownClaim),
            db.prepare(`UPDATE directory_api_keys SET result = ?, expires_at = ? WHERE workspace_id = ? AND key = ? AND result = ?
              AND EXISTS (SELECT 1 FROM link_storage_locations WHERE workspace_id = ? AND location_id = ?)`)
              .bind(JSON.stringify(body), now + LIMITS.idempotencyRetentionSeconds * 1000, ws, key, claim, ws, locationId),
          ]);
        } catch {
          return fail('unavailable');
        }
        if (await store.get(ws, locationId)) return { body };
        const ours = await db.prepare('SELECT 1 AS held FROM directory_api_keys WHERE workspace_id = ? AND key = ? AND result = ?')
          .bind(ws, key, claim).first();
        if (ours) return fail('limit_reached', { limit: MAX_WORKSPACE_LOCATIONS });
        return (await replay()) ?? fail('unavailable', { retryAfterSeconds: 1 });
      } finally {
        await db.prepare('DELETE FROM directory_api_keys WHERE workspace_id = ? AND key = ? AND result = ?').bind(ws, key, claim).run()
          .catch(() => {});
      }
    }

    case 'rotateLinkLocationCredentials': {
      const { kek, zones } = await writeConfig(ctx.env);
      const locationId = ctx.params.locationId;
      if (Object.keys(ctx.input).some(field => field !== 'read' && field !== 'write')) return fail('unknown_field');
      const location = locationIdPattern.test(locationId) ? await store.get(ws, locationId) : null;
      if (!location) return fail('not_found');
      const credentials = credentialPair(ctx.input);
      const verdict = await check(kek, location, credentials, zones);
      if (!verdict.ok) return fail('storage_check_failed', { reason: verdict.reason });
      const rotated = await store.rotate(kek, ws, locationId, credentials, (ctx.clock ?? (() => ctx.now ?? Date.now()))());
      return rotated ? { body: asLinkLocation(rotated) } : fail('not_found');
    }

    case 'deleteLinkLocation': {
      const locationId = ctx.params.locationId;
      if (!locationIdPattern.test(locationId) || !await store.get(ws, locationId)) return {};
      const usage = ctx.env.LINK_USAGE;
      if (!usage || typeof usage.inUse !== 'function') return fail('feature_unavailable');
      let outcome: Awaited<ReturnType<LinkStorageStore['delete']>>;
      try {
        outcome = await store.delete(ws, locationId, usage, now);
      } catch {
        return fail('unavailable');
      }
      if (outcome === 'in_use') return fail('location_in_use');
      if (outcome === 'pending') return fail('unavailable', { retryAfterSeconds: 1 });
      return {};
    }

    default:
      return fail('not_found');
  }
}
