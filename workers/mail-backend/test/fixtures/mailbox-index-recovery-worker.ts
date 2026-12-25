import { Mailbox } from '../../src/mailbox-do.ts';
import { storedLifecycle } from '../../src/mailbox-index.ts';
import { FLAGS_FLUSH_MS, restoringLife, type Lifecycle } from '../../src/mailbox-recovery.ts';
import { Sweeper } from '../../src/sweeper-do.ts';

const scope = { workspaceId: 'workspace', mailboxId: 'mailbox' };

export class HoldSweeper extends Sweeper {
  async held(holder: string) {
    return JSON.stringify(this.ctx.storage.sql.exec(
      "SELECT key FROM generation_holders WHERE holder = ? AND state IN ('held', 'provisional') ORDER BY key", holder).toArray().map(row => row.key));
  }
}

export class IndexRecoveryMailbox extends Mailbox {
  protected override restoreSliceMs = 10_000;

  override async alarm() {}
  async run() { await super.alarm(); }

  // Return the error as data: Miniflare's direct DO stub does not preserve the thrown error.
  async ingest(id: string, rawKey: string): Promise<string> {
    try {
      await this.mutate(scope.workspaceId, scope.mailboxId, FLAGS_FLUSH_MS, index => index.ingest(id, rawKey, 100));
      return '';
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  async purge(id: string) {
    await this.mutate(scope.workspaceId, scope.mailboxId, 0, index => {
      index.setLabel('trash', 'Trash');
      index.setFlags(id, 0, ['trash']);
      return index.emptyTrash();
    });
  }

  async failCommit(on: boolean) {
    this.ctx.storage.sql.exec(on ? `CREATE TRIGGER fail_commit BEFORE INSERT ON receipts BEGIN SELECT raise(ABORT, 'Injected commit failure'); END`
      : 'DROP TRIGGER fail_commit');
  }

  async evict() {
    await this.ctx.storage.sync();
    this.ctx.abort('Fixture eviction');
  }
  async lifecycle() { return JSON.stringify(storedLifecycle<Lifecycle>(this.ctx.storage)); }

  async settled() {
    const { sql } = this.ctx.storage;
    return storedLifecycle<Lifecycle>(this.ctx.storage)?.state === 'ready'
      && sql.exec('SELECT 1 FROM state WHERE modseq = flushed').toArray().length === 1
      && sql.exec('SELECT 1 FROM mailbox_pending_releases LIMIT 1').toArray().length === 0;
  }

  async expediteReleases() { this.ctx.storage.sql.exec('UPDATE mailbox_pending_releases SET retry_at = 0'); }

  async rows(query: string) { return JSON.stringify(this.ctx.storage.sql.exec(query).toArray()); }
  async seed(query: string) { this.ctx.storage.sql.exec(query); }

  async restartRestore() {
    const life = storedLifecycle<Lifecycle>(this.ctx.storage);
    if (!life) throw new Error('Fixture has no lifecycle');
    this.ctx.storage.sql.exec('UPDATE lifecycle SET value = ? WHERE id = 1',
      JSON.stringify(restoringLife(life.scope, life.incarnation, Date.now())));
  }
}

export default {};
