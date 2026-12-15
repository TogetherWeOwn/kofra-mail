import { readdir, readFile } from 'node:fs/promises';
import { URL } from 'node:url';

const migrations = new URL('../../migrations/', import.meta.url);

// Every migration in order, as production applies them before installing the Workers.
export async function directoryMigrationBatches(): Promise<string[][]> {
  const names = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
  return Promise.all(names.map(async name => {
    const sql = await readFile(new URL(name, migrations), 'utf8');
    // Keep the semicolons inside the SQLite trigger bodies.
    return sql.split(/;\s*\n(?=\s*(?:CREATE |ALTER |--|$))/).filter(s => s.trim());
  }));
}

export async function migrateDirectory(db: D1Database): Promise<void> {
  for (const statements of await directoryMigrationBatches()) {
    await db.batch(statements.map(s => db.prepare(s)));
  }
}

export async function seedDirectory(db: D1Database, workspaceId: string, mailboxIds: string[]): Promise<void> {
  await db.prepare(`INSERT INTO domains VALUES ('d1', ?, 'example.test', 'primary', NULL, 'ready', 'ready')`)
    .bind(workspaceId).run();
  for (const id of mailboxIds) {
    const address = `${id}@example.test`;
    await db.batch([
      db.prepare('INSERT INTO mailboxes (id, workspace_id, user_id, primary_address) VALUES (?, ?, ?, ?)')
        .bind(id, workspaceId, `user-${id}`, address),
      db.prepare("INSERT INTO addresses VALUES (?, ?, 'mailbox', ?, 'primary', 'allowed')")
        .bind(address, workspaceId, id),
    ]);
  }
}
