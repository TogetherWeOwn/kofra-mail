import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mailNamespace, staffInboxThreadChange } from '../src/staff-inbox.ts';

type Namespace = { name: string; jurisdiction?(region: 'eu'): Namespace };

test('staff mail keeps its EU placement while the staff inbox is switched off for a rollback', () => {
  const eu: Namespace = { name: 'eu' };
  const binding: Namespace = { name: 'global', jurisdiction: region => { assert.equal(region, 'eu'); return eu; } };
  for (const env of [{ MAIL_STAFF_INBOX_ENABLED: 'on', MAIL_STAFF_WORKSPACE_ID: 'staff' }, { MAIL_STAFF_INBOX_ENABLED: 'off', MAIL_STAFF_WORKSPACE_ID: 'staff' },
    { MAIL_STAFF_WORKSPACE_ID: 'staff' }]) {
    assert.equal(mailNamespace(env, 'staff', binding), eu, JSON.stringify(env));
  }
  assert.equal(mailNamespace({ MAIL_STAFF_WORKSPACE_ID: 'staff' }, 'other', binding), binding);
});

test('a staff thread change cannot move mail to trash or spam; case retention owns deletion', () => {
  for (const folder of ['inbox', 'archive']) assert.equal(staffInboxThreadChange({ set: { folder } }), true, folder);
  for (const folder of ['trash', 'spam']) assert.equal(staffInboxThreadChange({ set: { folder } }), false, folder);
});
