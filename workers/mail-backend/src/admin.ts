import { WorkerEntrypoint } from 'cloudflare:workers';
import { workspaceMailBucket } from './directory.ts';
import { linkCredentialKeyVersions, rewrapLinkCredentials } from './link-credentials.ts';
import { isDeliveryId, Outbox } from './outbox.ts';
import { enabled, type Env } from './worker.ts';
import { mailboxName } from './mailbox-name.ts';
import { linkRoute, linkRouteById } from './file-links.ts';
import { mailNamespace } from './staff-inbox.ts';

// Internal entrypoint for operators. It has no route and is reachable only
// through a service binding that names it.
export class MailAdmin extends WorkerEntrypoint<Env> {
  async redriveDelivery(id: string): Promise<boolean> {
    if (!enabled(this.env)) throw new Error('Mail backend is disabled');
    if (!isDeliveryId(id)) throw new Error('Invalid delivery id');
    return new Outbox(this.env.DIRECTORY).redrive(id, Date.now());
  }

  async rearmSweeper(workspaceId: string): Promise<void> {
    if (!enabled(this.env)) throw new Error('Mail backend is disabled');
    workspaceMailBucket(workspaceId);
    const sweeper = mailNamespace(this.env, workspaceId, this.env.SWEEPER).getByName(workspaceId) as unknown as { rearm(): Promise<void> };
    await sweeper.rearm();
  }

  async rewrapLinkCredentials(limit: number, cursor: string | null = null): Promise<{ rewrapped: number; failed: number; next: string | null }> {
    if (!enabled(this.env)) throw new Error('Mail backend is disabled');
    return rewrapLinkCredentials(this.env, limit, cursor);
  }

  async revokeFileLink(by: { linkId: string } | { tokenHash: string }): Promise<'revoked' | 'not_found' | 'retry'> {
    if (!enabled(this.env)) throw new Error('Mail backend is disabled');
    return revokeFileLink(this.env, by);
  }

  async linkCredentialKeyVersions(): Promise<number[]> {
    if (!enabled(this.env)) throw new Error('Mail backend is disabled');
    return linkCredentialKeyVersions(this.env);
  }
}

export async function revokeFileLink(env: Pick<Env, 'DIRECTORY' | 'MAILBOX' | 'MAIL_STAFF_WORKSPACE_ID'>, by: { linkId: string } | { tokenHash: string }):
  Promise<'revoked' | 'not_found' | 'retry'> {
  const route = by && 'linkId' in by ? await linkRouteById(env.DIRECTORY, by.linkId) : await linkRoute(env.DIRECTORY, by?.tokenHash);
  if (!route) return 'not_found';
  const mailbox = mailNamespace(env, route.workspaceId, env.MAILBOX).getByName(mailboxName(route.workspaceId, route.mailboxId)) as unknown as {
    operatorRevokeLink(ws: string, mb: string, linkId: string): Promise<'revoked' | 'not_found' | 'retry'>;
  };
  return mailbox.operatorRevokeLink(route.workspaceId, route.mailboxId, route.linkId);
}
