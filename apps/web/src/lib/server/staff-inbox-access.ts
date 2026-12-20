import { createRemoteJWKSet, jwtVerify } from 'jose';
import { sha256 } from '../../../../../workers/mail-backend/src/bytes.ts';
import { staffInboxScope, type StaffInboxEnvironment } from '../../../../../workers/mail-backend/src/staff-inbox.ts';
import type { DirectoryDatabase } from './mail-directory.ts';

interface AccessSettings extends StaffInboxEnvironment {
  MAIL_ACCESS_ISSUER?: string;
  MAIL_ACCESS_AUDIENCE?: string;
}

let keySet: { issuer: string; resolve: ReturnType<typeof createRemoteJWKSet> } | undefined;

export async function resolveStaffInbox(request: Request, env: AccessSettings, db: DirectoryDatabase) {
  const scope = staffInboxScope(env);
  const issuer = env.MAIL_ACCESS_ISSUER;
  const audience = env.MAIL_ACCESS_AUDIENCE;
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!scope || !issuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
      !audience || !/^[a-f0-9]{64}$/.test(audience) || !token || token.length > 8192) return null;

  if (keySet?.issuer !== issuer) {
    keySet = { issuer, resolve: createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), { timeoutDuration: 3000 }) };
  }
  const claims = await jwtVerify(token, keySet.resolve, {
    issuer, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'nbf', 'sub'],
  }).then(({ payload }) => payload, () => null);
  if (!claims || claims.type !== 'app' || !claims.sub || claims.sub.length > 128 ||
      typeof claims.email !== 'string' || !claims.email || claims.email.length > 254 ||
      typeof claims.iat !== 'number' || !Number.isSafeInteger(claims.iat) || claims.iat < 0 ||
      claims.iat * 1000 > Date.now()) return null;

  // Use the primary on every request so removing an assignment revokes access
  // even when an already issued Access session has time left.
  const subject = claims.sub;
  const email = claims.email.toLowerCase();
  const lookup = () => (db.withSession?.('first-primary') ?? db).prepare(`
    SELECT a.display_name, m.id, m.primary_address
    FROM staff_mailbox_access a JOIN mailboxes m ON m.workspace_id = a.workspace_id AND m.id = a.mailbox_id
    WHERE a.workspace_id = ? AND a.mailbox_id = ? AND a.access_subject = ? AND a.email = ?
  `).bind(scope.workspaceId, scope.mailboxId, subject, email)
    .first<{ display_name: string; id: string; primary_address: string }>();
  const assignment = await lookup();
  if (!assignment) return null;

  const csrfToken = await sha256(new Uint8Array(new TextEncoder().encode(`mail-csrf:${token}`)));
  return {
    lookup,
    mailbox: { id: assignment.id, primary_address: assignment.primary_address },
    principal: {
      userId: claims.sub,
      workspaceId: scope.workspaceId,
      name: assignment.display_name,
      role: 'member' as const,
      authTime: claims.iat * 1000,
      credentialEpoch: 0,
      csrfToken,
    },
  };
}
