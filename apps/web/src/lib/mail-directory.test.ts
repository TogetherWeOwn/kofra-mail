import assert from 'node:assert/strict';
import test from 'node:test';
import { isMailApiError } from '@riaklo/mail-contract';
import { testDatabase } from '../../../../packages/link-storage/test/d1.ts';
import { Directory, type DirectoryDatabase } from './server/mail-directory.ts';

const members = async () => ['ana', 'ben', 'new'].map((id) => ({ id, name: id, email: `${id}@example.com`, status: 'active' as const }));

function setup() {
  const db = testDatabase();
  db.raw.exec(`INSERT INTO domains VALUES ('d1', 'w1', 'example.com', 'primary', NULL, 'active', 'active')`);
  for (const user of ['ana', 'ben']) {
    db.raw.exec(`INSERT INTO mailboxes VALUES ('box-${user}', 'w1', '${user}', '${user}@example.com')`);
    db.raw.exec(`INSERT INTO mailbox_profiles (workspace_id, mailbox_id, display_name) VALUES ('w1', 'box-${user}', '${user}')`);
  }
  const directory = new Directory(db as unknown as DirectoryDatabase, 'w1', members);
  /** Transfers box-ben to the new member, with `before` running between its owner check and its write. */
  const transfer = (before: () => unknown) => new Directory({
    prepare: (sql) => (db as unknown as DirectoryDatabase).prepare(sql),
    batch: async (statements) => { await before(); return (db as unknown as DirectoryDatabase).batch(statements); },
  }, 'w1', members).run('updateMailbox', { mailboxId: 'box-ben' }, { ownerUserId: 'new', displayName: 'Renamed' });
  const ben = () => ({ ...db.raw.prepare(`SELECT m.user_id, p.display_name FROM mailboxes m
    JOIN mailbox_profiles p ON p.mailbox_id = m.id WHERE m.id = 'box-ben'`).get() });
  return { directory, transfer, ben };
}

for (const [rival, take] of [
  ['transfer', (directory: Directory) => directory.run('updateMailbox', { mailboxId: 'box-ana' }, { ownerUserId: 'new' })],
  ['new mailbox', (directory: Directory) => directory.run('createMailbox', {},
    { primaryAddress: 'new@example.com', displayName: 'New', ownerUserId: 'new' }, 'create-new')],
] as const) {
  test(`a transfer answers address_taken when a ${rival} takes the member between its check and its write`, async () => {
    const { directory, transfer, ben } = setup();
    await assert.rejects(transfer(() => take(directory)), (error) => isMailApiError(error, 'address_taken'));
    assert.deepEqual(ben(), { user_id: 'ben', display_name: 'ben' }, 'the refused transfer stores nothing');
  });
}

test('a transfer whose write fails for another reason keeps that error', async () => {
  const { transfer, ben } = setup();
  const failure = new Error('D1 is unavailable');
  await assert.rejects(transfer(() => { throw failure; }), (error) => error === failure);
  assert.deepEqual(ben(), { user_id: 'ben', display_name: 'ben' });
});
