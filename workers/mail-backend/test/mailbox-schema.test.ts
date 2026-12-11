import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MAILBOX_SCHEMA, upgradeMailboxSchema } from '../src/mailbox-schema.ts';

const ADDED = [['messages', 'folder_rev'], ['mailbox_sends', 'raw_key'], ['mailbox_sends', 'released_at'], ['mailbox_send_links', 'expired_at']];

function columnsAfterUpgrade(written: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(':memory:');
  db.exec(MAILBOX_SCHEMA);
  written(db);
  const sql = { exec: (query: string) => {
    const rows = /^\s*SELECT/i.test(query) ? db.prepare(query).all() : (db.exec(query), []);
    return { toArray: () => rows };
  } };
  upgradeMailboxSchema(sql as unknown as SqlStorage);
  return [...new Set(ADDED.map(([table]) => table))].map(table => db.prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all().map(({ name }) => name));
}

test('a mailbox written before the added columns gains them in the column order a new mailbox has', () => {
  const fresh = columnsAfterUpgrade(() => {});
  const old = columnsAfterUpgrade(db => { for (const [table, column] of ADDED) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`); });
  assert.deepEqual(old, fresh);
});
