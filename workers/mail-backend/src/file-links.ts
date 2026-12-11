import { isLinkExpiry, LIMITS, mailTextHtml } from '../../../contracts/mail-api/src/limits.ts';
import type { LinkExpiry } from '../../../contracts/mail-api/src/wire.ts';
import { newLocationId } from '../../../packages/link-storage/src/store.ts';
import { isLocationId } from '../../../packages/link-storage/src/location.ts';
import type { LinkLocationUsage } from '../../../packages/link-storage/src/store.ts';
import { isLinkFileName, isLinkHost, isLinkUploadId, type LinkLocationRef, type StoredFileLink } from './link-values.ts';
export { isLinkFileName, isLinkHost, isLinkUploadId, type LinkLocationRef, type StoredFileLink } from './link-values.ts';

export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;
export const LINK_FLOOR_MS = HOUR_MS;
export const LINK_HOURLY_FACTOR = 100;
export const LINK_TOTAL_FACTOR = 1000;
export const LINK_REPORT_CAP = 10;

export type SendLink = {
  id: string; token: string; host: string; name: string; size: number;
  expiresAt: number | null;
  location: LinkLocationRef; key: string; fingerprint: string; uploadId?: string;
};

const encoder = new TextEncoder();
const byteLength = (value: string) => encoder.encode(value).byteLength;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

export function newLinkToken(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(16)));
}

/** True only for the canonical encoding of 16 bytes, so one token has one spelling. */
export function isLinkToken(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{21}[AQgw]$/.test(value)) return false;
  return true;
}

export async function linkTokenHash(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
export const isTokenHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export const newLinkId = (): string => newLocationId();
export const isLinkId = (value: unknown): value is string => typeof value === 'string' && /^[a-z2-7]{26}$/.test(value);

export function isLocationRef(value: unknown): value is LinkLocationRef {
  const ref = (value ?? {}) as Partial<LinkLocationRef>;
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2) return false;
  return (ref.kind === 'deployment' && isLocationId(ref.id)) || (ref.kind === 'workspace' && typeof ref.id === 'string' && /^[a-z2-7]{26}$/.test(ref.id));
}

// URL parsing collapses `.` and `..` segments into a path outside the location's
// bucket or prefix.
export const isObjectKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && byteLength(value) <= 1024 && !/\p{Cc}/u.test(value) &&
  value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
const isFingerprint = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export function isStoredFileLink(value: unknown): value is StoredFileLink {
  const link = (value ?? {}) as Partial<StoredFileLink>;
  return !!value && typeof value === 'object' && isLocationRef(link.location) && isObjectKey(link.key) && isFingerprint(link.fingerprint) &&
    (link.uploadId === undefined || isLinkUploadId(link.uploadId));
}

export function validSendLinks(value: unknown): value is SendLink[] {
  if (!Array.isArray(value) || value.length > LIMITS.fileLinksPerMessage) return false;
  const ids = new Set<string>(), tokens = new Set<string>();
  for (const entry of value) {
    const link = (entry ?? {}) as Partial<SendLink>;
    if (!entry || typeof entry !== 'object' || !isLinkId(link.id) || !isLinkToken(link.token) || !isLinkHost(link.host) ||
        !isLinkFileName(link.name) || !count(link.size) || !(link.expiresAt === null || (count(link.expiresAt) && link.expiresAt <= 8.64e15)) ||
        !isLocationRef(link.location) || !isObjectKey(link.key) || !isFingerprint(link.fingerprint) ||
        (link.uploadId !== undefined && !isLinkUploadId(link.uploadId))) return false;
    if (ids.has(link.id) || tokens.has(link.token)) return false;
    ids.add(link.id);
    tokens.add(link.token);
  }
  return true;
}

export function linkExpiresAt(dateAt: number, expiry: LinkExpiry, testSeconds?: number): number | null {
  if (!isLinkExpiry(expiry)) throw new Error('Invalid link expiry');
  return expiry === 'never' ? null : dateAt + (testSeconds === undefined ? expiry * DAY_MS : testSeconds * 1000);
}

export function linkTestExpirySeconds(env: { MAIL_ENVIRONMENT?: string; LINK_TEST_EXPIRY_SECONDS?: string }): number | undefined | null {
  const raw = env.LINK_TEST_EXPIRY_SECONDS;
  if (raw === undefined) return undefined;
  if (env.MAIL_ENVIRONMENT !== 'test' || !/^[0-9]{1,8}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= 30 ? value : null;
}

export function linkFloorBelow(links: readonly SendLink[] | undefined, now: number, floor = LINK_FLOOR_MS): boolean {
  return (links ?? []).some(link => link.expiresAt !== null && link.expiresAt - now < floor);
}

export const linkUnexpired = (link: Pick<SendLink, 'expiresAt'>, now: number) => link.expiresAt === null || now < link.expiresAt;

export const linkUrl = (link: Pick<SendLink, 'host' | 'token'>) => `https://${link.host}/f/${link.token}`;

const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
export const withoutBidi = (value: string) => value.replace(BIDI, '');

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value < 10 ? (Math.floor(value * 10) / 10).toFixed(1) : Math.floor(value)} ${units[unit]}`;
}

export const formatExpiry = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export function linkTextLines(links: readonly SendLink[] | undefined): string[] {
  if (!links?.length) return [];
  return ['', 'Files shared with download links:', ...links.map(link =>
    `${withoutBidi(link.name)} (${formatSize(link.size)}): ${linkUrl(link)} (${link.expiresAt === null ? 'no expiry date' : `until ${formatExpiry(link.expiresAt)}`})`)];
}

const htmlEscape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function linkedBodyHtml(body: string, links: readonly SendLink[]): string {
  const lines = mailTextHtml(body);
  const list = links.map(link => {
    const name = htmlEscape(withoutBidi(link.name));
    const url = htmlEscape(linkUrl(link));
    const expiry = link.expiresAt === null ? 'no expiry date' : `until ${formatExpiry(link.expiresAt)}`;
    return `<li>${name} (${formatSize(link.size)}): <a href="${url}">${url}</a> (${expiry})</li>`;
  });
  return `<p>${lines}</p><p>Files shared with download links:</p><ul>${list.join('')}</ul>`;
}

export function draftLinkExpiry(value: unknown): LinkExpiry | undefined {
  if (value === undefined) return LIMITS.linkExpiryDefaultDays;
  return isLinkExpiry(value) ? value as LinkExpiry : undefined;
}

export type LinkRoute = { linkId: string; workspaceId: string; mailboxId: string; locationKind: LinkLocationRef['kind']; locationId: string };

const ROUTE_INSERT = `INSERT OR IGNORE INTO file_links (token_hash, link_id, workspace_id, mailbox_id, location_kind, location_id, created_at, upload_id)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
  WHERE ?8 IS NOT NULL OR ?5 = 'deployment' OR EXISTS (SELECT 1 FROM link_storage_locations
    WHERE workspace_id = ?3 AND location_id = ?6 AND state = 'active')`;

export type RouteOutcome = 'routed' | 'retry' | 'breach';

export async function routeLinks(db: D1Database, workspaceId: string, mailboxId: string, links: readonly SendLink[], now: number): Promise<RouteOutcome> {
  if (!links.length) return 'routed';
  const hashes = await Promise.all(links.map(link => linkTokenHash(link.token)));
  await db.batch(links.map((link, i) => db.prepare(ROUTE_INSERT)
    .bind(hashes[i], link.id, workspaceId, mailboxId, link.location.kind, link.location.id, now, link.uploadId ?? null)));
  const { results } = await db.withSession('first-primary').prepare(`SELECT token_hash AS hash, link_id AS linkId, workspace_id AS workspaceId,
      mailbox_id AS mailboxId FROM file_links WHERE token_hash IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(hashes)).all<{ hash: string; linkId: string; workspaceId: string; mailboxId: string }>();
  const rows = new Map(results.map(row => [row.hash, row]));
  let missing = false;
  for (const [i, link] of links.entries()) {
    const row = rows.get(hashes[i]);
    if (!row) { missing = true; continue; }
    if (row.linkId !== link.id || row.workspaceId !== workspaceId || row.mailboxId !== mailboxId) return 'breach';
  }
  return missing ? 'retry' : 'routed';
}

// Read from the primary so a stale replica never routes.
export async function linkRoute(db: D1Database, tokenHash: string): Promise<LinkRoute | null> {
  if (!isTokenHash(tokenHash)) return null;
  return db.withSession('first-primary').prepare(`SELECT link_id AS linkId, workspace_id AS workspaceId, mailbox_id AS mailboxId,
      location_kind AS locationKind, location_id AS locationId FROM file_links WHERE token_hash = ?`).bind(tokenHash).first<LinkRoute>();
}

export async function linkRouteById(db: D1Database, linkId: string): Promise<LinkRoute | null> {
  if (!isLinkId(linkId)) return null;
  return db.withSession('first-primary').prepare(`SELECT link_id AS linkId, workspace_id AS workspaceId, mailbox_id AS mailboxId,
      location_kind AS locationKind, location_id AS locationId FROM file_links WHERE link_id = ?`).bind(linkId).first<LinkRoute>();
}

export async function reportLink(db: D1Database, tokenHash: string, linkId: string, now: number): Promise<boolean> {
  const [counted] = await db.batch([
    db.prepare(`UPDATE file_links SET reports = reports + 1 WHERE token_hash = ? AND link_id = ? AND reports < ${LINK_REPORT_CAP} RETURNING reports`)
      .bind(tokenHash, linkId),
    db.prepare(`INSERT OR IGNORE INTO mail_alerts (key, source, created_at)
      SELECT ?, 'mail:link_reported', ? WHERE changes() = 1 AND EXISTS (SELECT 1 FROM file_links WHERE token_hash = ? AND reports = 1)`)
      .bind(`link_reported:${linkId}`, now, tokenHash),
  ]) as D1Result[];
  return (counted.results?.length ?? 0) === 1;
}

export function fileLinkUsage(db: D1Database): LinkLocationUsage {
  return {
    async inUse({ workspaceId, locationId }) {
      const row = await db.withSession('first-primary').prepare(`SELECT 1 AS used FROM link_objects
        WHERE workspace_id = ?1 AND location_kind = 'workspace' AND location_id = ?2 AND state <> 'deleted'
        UNION ALL SELECT 1 AS used FROM file_links WHERE workspace_id = ?1 AND location_kind = 'workspace' AND location_id = ?2 AND upload_id IS NULL
        LIMIT 1`).bind(workspaceId, locationId).first();
      return row !== null;
    },
  };
}
