type DirectoryDatabase = { withSession(constraint: 'first-primary'): Pick<D1DatabaseSession, 'prepare'> };

export type SenderCheck = { workspaceId: string; mailboxId: string; ownerUserId: string; from: string };

type Placeholder = `?${number}`;

const active = (from: Placeholder) => `EXISTS (SELECT 1 FROM addresses a WHERE a.address_norm = ${from} AND a.workspace_id = m.workspace_id
      AND a.target_kind = 'mailbox' AND a.target_id = m.id AND a.send_as_policy = 'active'
      AND (a.kind = 'alias' OR (a.kind = 'primary' AND a.address_norm = m.primary_address)))`;
export const SENDER_CHECK = `SELECT m.user_id = ?3 AS owner,
    ${active('?4')} AS active
  FROM mailboxes m WHERE m.workspace_id = ?1 AND m.id = ?2`;

export const senderHolds = (workspace: Placeholder, mailbox: Placeholder, owner: Placeholder, from: Placeholder) =>
  `EXISTS (SELECT 1 FROM mailboxes m WHERE m.workspace_id = ${workspace} AND m.id = ${mailbox} AND m.user_id = ${owner}
    AND ${active(from)})`;

export type SenderState = 'ok' | 'not_owner' | 'inactive';

export async function senderState(directory: DirectoryDatabase, { workspaceId, mailboxId, ownerUserId, from }: SenderCheck): Promise<SenderState> {
  const row = await directory.withSession('first-primary').prepare(SENDER_CHECK)
    .bind(workspaceId, mailboxId, ownerUserId, from).first<{ owner: number; active: number }>();
  if (row?.owner !== 1) return 'not_owner';
  return row.active === 1 ? 'ok' : 'inactive';
}

export async function senderActive(directory: DirectoryDatabase, check: SenderCheck): Promise<boolean> {
  return await senderState(directory, check) === 'ok';
}
