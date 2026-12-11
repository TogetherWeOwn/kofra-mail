export function mailboxName(workspaceId: string, mailboxId: string): string {
  return JSON.stringify([workspaceId, mailboxId]);
}
