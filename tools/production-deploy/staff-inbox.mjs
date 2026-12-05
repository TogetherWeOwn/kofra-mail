import { DeployError } from './deploy.mjs';

// The protected environment holds the complete roster. Every deployment that
// supplies it replaces assignments atomically so removed staff lose access.
export function staffDirectoryBatch(scope, input) {
  const { MAIL_STAFF_WORKSPACE_ID: workspace, MAIL_STAFF_MAILBOX_ID: mailbox } = scope;
  const enabled = scope.MAIL_STAFF_INBOX_ENABLED === 'on';
  if ((enabled || workspace !== undefined || mailbox !== undefined) && (!workspace || !mailbox)) {
    throw new DeployError('Staff mailbox scope is incomplete');
  }
  const query = (sql, ...params) => ({ sql, params });
  // Placement stays in effect with access disabled. Reject a change to an
  // existing staff scope or selection of a mailbox provisioned outside it.
  const guard = query(`INSERT INTO staff_mailbox_access (workspace_id, mailbox_id, access_subject, email, display_name)
    SELECT '', '', NULL, '', '' WHERE
      EXISTS (SELECT 1 FROM staff_mailbox_access WHERE workspace_id <> ? OR mailbox_id <> ?)
      OR EXISTS (
        SELECT 1 FROM mailboxes AS m WHERE (m.workspace_id = ? OR m.id = ?)
          AND NOT EXISTS (SELECT 1 FROM staff_mailbox_access AS s
            WHERE s.workspace_id = m.workspace_id AND s.mailbox_id = m.id))`,
  workspace ?? '', mailbox ?? '', workspace ?? '', mailbox ?? '');
  if (!enabled) return [guard];
  if (!input || input.length > 32_768) throw new DeployError('Staff directory settings unavailable');
  let settings;
  try { settings = JSON.parse(input); } catch { throw new DeployError('Invalid staff directory settings'); }
  const { domain, roster } = settings ?? {};
  if (typeof domain !== 'string' || domain.length > 253 || !domain.includes('.') ||
      !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new DeployError('Invalid staff mailbox domain');
  }
  const privacy = `privacy@${domain}`;
  const support = `support@${domain}`;
  if (!Array.isArray(roster) || roster.length < 1 || roster.length > 32 || roster.some(person =>
    !person || typeof person !== 'object' || !/^[a-zA-Z0-9_-]{1,128}$/.test(person.subject ?? '') ||
    typeof person.email !== 'string' || person.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(person.email) ||
    person.email !== person.email.toLowerCase() || typeof person.displayName !== 'string' ||
    person.displayName.length > 128 || !person.displayName.trim() || /\p{Cc}/u.test(person.displayName))) {
    throw new DeployError('Invalid staff directory roster');
  }
  for (const key of ['subject', 'email']) {
    if (new Set(roster.map(person => person[key])).size !== roster.length) throw new DeployError('Duplicate staff identities');
  }
  // Match row ownership on retry. A conflicting existing row aborts the
  // transaction rather than transferring a domain or mailbox between workspaces.
  return [
    guard,
    query(`INSERT INTO domains (id, workspace_id, name, kind, routing_state, sending_state)
      SELECT ?, ?, ?, 'primary', 'ready', 'off' WHERE NOT EXISTS (
        SELECT 1 FROM domains WHERE workspace_id = ? AND name = ? AND kind = 'primary' AND sending_state = 'off')`,
    domain, workspace, domain, workspace, domain),
    query(`INSERT INTO mailboxes (id, workspace_id, user_id, primary_address)
      SELECT ?, ?, ?, ? WHERE NOT EXISTS (
        SELECT 1 FROM mailboxes WHERE id = ? AND workspace_id = ? AND primary_address = ?)`,
    mailbox, workspace, `staff:${mailbox}`, privacy, mailbox, workspace, privacy),
    ...[[privacy, 'primary'], [support, 'alias']].map(([address, kind]) =>
      query(`INSERT INTO addresses (address_norm, workspace_id, target_kind, target_id, kind, send_as_policy)
        SELECT ?, ?, 'mailbox', ?, ?, 'inactive' WHERE NOT EXISTS (
          SELECT 1 FROM addresses WHERE address_norm = ? AND workspace_id = ? AND target_id = ? AND kind = ? AND send_as_policy = 'inactive')`,
      address, workspace, mailbox, kind, address, workspace, mailbox, kind)),
    query('DELETE FROM staff_mailbox_access WHERE workspace_id = ? AND mailbox_id = ?', workspace, mailbox),
    ...roster.map(person => query('INSERT INTO staff_mailbox_access VALUES (?, ?, ?, ?, ?)',
      workspace, mailbox, person.subject, person.email, person.displayName)),
  ];
}
