import { readdir, readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import type { Miniflare, WorkerOptions } from 'miniflare';

const migrations = new URL('../../migrations/', import.meta.url);
const setupHost = 'directory-setup.test';

// What directory setup needs of a D1 database. A D1Database fits it too.
interface SetupStatement {
  bind(...values: unknown[]): SetupStatement;
  run(): Promise<unknown>;
}
export interface SetupDatabase {
  prepare(sql: string): SetupStatement;
  batch(statements: SetupStatement[]): Promise<unknown>;
}

// Adds a Worker that runs directory setup on its own D1 binding. The Worker under test stays first, so it keeps
// Miniflare's defaults: getD1Database() and the other getters read it, and dispatchFetch() reaches it.
export function withDirectorySetup(worker: WorkerOptions, binding = 'DIRECTORY'): { workers: WorkerOptions[] } {
  return { workers: [worker, {
    name: 'directory-setup', compatibilityDate: '2025-06-01', routes: [`${setupHost}/*`], d1Databases: { DB: binding }, modules: true,
    script: `export default { async fetch(request, { DB }) {
      const statements = await request.json();
      await DB.batch(statements.map(({ sql, values }) => DB.prepare(sql).bind(...values)));
      return new Response(null, { status: 204 });
    } };`,
  }] };
}

// Prepares statements in the setup Worker. Miniflare's D1 proxy blocks Node on a synchronous reply for each prepare(),
// and that reply can be missing when Node wakes.
export function directorySetup(mf: Miniflare): SetupDatabase {
  const queries = new WeakMap<SetupStatement, { sql: string; values: unknown[] }>();
  const statement = (sql: string, values: unknown[]): SetupStatement => {
    const self: SetupStatement = { bind: (...next) => statement(sql, next), run: () => batch([self]) };
    queries.set(self, { sql, values });
    return self;
  };
  const batch = async (statements: SetupStatement[]) => {
    const response = await mf.dispatchFetch(`http://${setupHost}/`, { method: 'POST', body: JSON.stringify(statements.map(s => queries.get(s))) });
    if (response.status !== 204) throw new Error(`Directory setup answered ${response.status}: ${await response.text()}`);
  };
  return { prepare: sql => statement(sql, []), batch };
}

// Every migration in order, as production applies them before installing the Workers.
export async function directoryMigrationBatches(): Promise<string[][]> {
  const names = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
  return Promise.all(names.map(async name => {
    const sql = await readFile(new URL(name, migrations), 'utf8');
    // Keep the semicolons inside the SQLite trigger bodies.
    return sql.split(/;\s*\n(?=\s*(?:CREATE |ALTER |--|$))/).filter(s => s.trim());
  }));
}

export async function migrateDirectory(db: SetupDatabase): Promise<void> {
  for (const statements of await directoryMigrationBatches()) {
    await db.batch(statements.map(s => db.prepare(s)));
  }
}

export async function seedDirectory(db: SetupDatabase, workspaceId: string, mailboxIds: string[]): Promise<void> {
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
