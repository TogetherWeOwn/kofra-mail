import type { Operation } from '../../../contracts/mail-api/src/service.ts';

export interface StaffInboxEnvironment {
  MAIL_STAFF_INBOX_ENABLED?: string;
  MAIL_STAFF_WORKSPACE_ID?: string;
  MAIL_STAFF_MAILBOX_ID?: string;
}

export function staffInboxScope(env: StaffInboxEnvironment) {
  const { MAIL_STAFF_INBOX_ENABLED: flag, MAIL_STAFF_WORKSPACE_ID: workspaceId, MAIL_STAFF_MAILBOX_ID: mailboxId } = env;
  if (flag === 'on' && workspaceId && mailboxId) return { workspaceId, mailboxId };
}

// Keep placement stable when the inbox is disabled during a rollback.
export function mailNamespace<T>(env: StaffInboxEnvironment, workspaceId: string, binding: T & { jurisdiction?(region: 'eu'): T }): T {
  if (env.MAIL_STAFF_WORKSPACE_ID !== workspaceId) return binding;
  if (!binding.jurisdiction) throw new Error('Staff mail Durable Object jurisdiction unavailable');
  return binding.jurisdiction('eu');
}

const staffOperations = new Set<Operation>([
  'getSession', 'listViews', 'listThreads', 'getThread', 'updateThreads',
  'listLabels', 'createLabel', 'renameLabel', 'deleteLabel',
]);

export function staffInboxOperation(operation: Operation): boolean {
  return staffOperations.has(operation);
}

export function staffInboxThreadChange(input: unknown): boolean {
  if (!input || typeof input !== 'object' || !('set' in input)) return false;
  const change = input.set;
  if (!change || typeof change !== 'object') return false;
  // The case retention rule owns deletion in the staff mailbox.
  return !('folder' in change) || change.folder === 'inbox' || change.folder === 'archive';
}
