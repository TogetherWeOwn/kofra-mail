import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { before, test, type TestContext } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { TextEncoder } from 'node:util';
import { build } from 'esbuild';
import { sha256 } from '../src/bytes.ts';
import { ATTACHMENT_SEARCH_BOUNDARY } from '../src/mailbox-schema.ts';
import type { MailboxApi as MailboxApiClass } from '../src/mailbox-api.ts';
import type {
  MailboxIndex as MailboxIndexClass,
  MailboxObjects,
  filenameBatch as filenameBatchFn,
  reindexAttachmentNames as reindexAttachmentNamesFn,
} from '../src/mailbox-index.ts';

type SearchModules = {
  MailboxApi: typeof MailboxApiClass;
  MailboxIndex: typeof MailboxIndexClass;
  filenameBatch: typeof filenameBatchFn;
  reindexAttachmentNames: typeof reindexAttachmentNamesFn;
  MAX_INDEXED_ATTACHMENTS: number;
};

let modules: SearchModules;
const encoder = new TextEncoder();
const NOW = 1_700_000_000_000;

before(async () => {
  const bundled = await build({
    stdin: {
      contents: [
        "export { MailboxApi } from './src/mailbox-api.ts';",
        "export { MailboxIndex, filenameBatch, reindexAttachmentNames } from './src/mailbox-index.ts';",
        "export { MAX_INDEXED_ATTACHMENTS } from './src/parse-mail.ts';",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
  });
  modules = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as SearchModules;
});

function wrapSqlite(db: DatabaseSync): DurableObjectStorage {
  let depth = 0;
  const sql = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) {
      const normalized = query.replace(/^(?:--[^\n]*\n|\s)+/, '');
      const params = bindings as SQLInputValue[];
      if (params.length === 0 && !/^(?:SELECT|WITH|PRAGMA)\b/i.test(normalized) && !/\bRETURNING\b/i.test(normalized) &&
        (/^(?:CREATE|DROP|ALTER)\b/i.test(normalized) || normalized.replace(/;+$/, '').includes(';'))) {
        db.exec(query);
        const rows: T[] = [];
        return {
          toArray: () => rows,
          one: () => { throw new Error('Expected 1 SQL row, got 0'); },
          rowsWritten: 0,
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      }
      const statement = db.prepare(query);
      let rows: T[] = [];
      let rowsWritten = 0;
      if (statement.columns().length > 0) {
        rows = statement.all(...params) as T[];
      } else {
        rowsWritten = Number(statement.run(...params).changes);
      }
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected 1 SQL row, got ${rows.length}`);
          return rows[0];
        },
        rowsWritten,
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  } as unknown as SqlStorage;

  return {
    sql,
    transactionSync<T>(operation: () => T): T {
      const savepoint = `sp_${++depth}`;
      db.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = operation();
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        throw error;
      } finally {
        depth--;
      }
    },
  } as unknown as DurableObjectStorage;
}

function makeId(n: number): string {
  return `01KBN8ZJ7G000000000000${String(n).padStart(4, '0')}`;
}

function buildMime(id: string, filenames: string[]): Uint8Array<ArrayBuffer> {
  const parts = [
    'From: Sender <sender@example.test>',
    'To: Reader <reader@example.test>',
    `Message-ID: <${id}@example.test>`,
    `Subject: Pack ${id}`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary=pack',
    '',
    '--pack',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Packing list',
    ...filenames.flatMap((name, i) => [
      '--pack',
      'Content-Type: application/octet-stream',
      `Content-Disposition: attachment; filename="${name}"`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(`p${i + 1}`).toString('base64'),
    ]),
    '--pack--',
    '',
  ];
  return new Uint8Array(encoder.encode(parts.join('\r\n')));
}

function createOfflineIndex(t: TestContext, mailApiEnabled: boolean) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  const rawObjects = new Map<string, Uint8Array<ArrayBuffer>>();
  const forbidden = (op: string) => async (): Promise<never> => {
    throw new Error(`Unexpected storage operation: ${op}`);
  };
  const objects: MailboxObjects = {
    get: async key => {
      const bytes = rawObjects.get(key);
      if (!bytes) throw new Error(`Missing raw object: ${key}`);
      return bytes;
    },
    put: forbidden('put'),
    putStream: forbidden('putStream'),
    putUpload: forbidden('putUpload'),
    register: forbidden('register'),
    hold: async () => {},
    release: async () => {},
  };

  let storage = wrapSqlite(db);
  let index = new modules.MailboxIndex(storage, objects, 'offline-scope', mailApiEnabled);
  let createdAt = 1_000;

  async function ingestMime(id: string, filenames: string[]) {
    const raw = buildMime(id, filenames);
    const rawKey = `raw/${await sha256(raw)}/${id}`;
    rawObjects.set(rawKey, raw);
    await index.ingest(id, rawKey, createdAt++);
    return rawKey;
  }

  async function queryThreads(q: string): Promise<string[]> {
    const api = new modules.MailboxApi(index, storage.sql, 'workspace', 'mailbox', 'incarnation-1', NOW);
    const result = await api.call('listThreads', { view: 'all', q }, undefined, { canSendAs: [] });
    assert.equal(result.error, undefined, `unexpected error for ${q}: ${JSON.stringify(result.error)}`);
    const { items } = result.body as { items: Array<{ id: string }> };
    return items.map(thread => thread.id).sort();
  }

  function queryFts(q: string): string[] {
    return index.search(q).sort();
  }

  async function rebuildFullIndex() {
    db.exec('DELETE FROM fts; DELETE FROM attachments; DELETE FROM mailbox_api_display; DELETE FROM mailbox_filename_parts; UPDATE messages SET indexed = 0;');
    assert.deepEqual(queryFts('packing'), []);
    const pending = index.unindexed('', 100);
    assert.ok(pending.length > 0);
    for (const row of pending) await index.reindex(row.id, row.rawKey);
    assert.deepEqual(index.unindexed('', 100), []);
  }

  function reopenHandle(nextMailApiEnabled = mailApiEnabled) {
    storage = wrapSqlite(db);
    index = new modules.MailboxIndex(storage, objects, 'offline-scope', nextMailApiEnabled);
  }

  return {
    db,
    get sql() { return storage.sql; },
    get index() { return index; },
    ingestMime,
    queryThreads,
    queryFts,
    rebuildFullIndex,
    reopenHandle,
  };
}

for (const mailApiEnabled of [true, false]) {
  test(`indexes trailing filenames past 8192 chars and isolates filename phrases (mailApiEnabled=${mailApiEnabled})`, async t => {
    const env = createOfflineIndex(t, mailApiEnabled);
    const prefix = Array.from({ length: 32 }, (_, i) => `${String(i).padStart(2, '0')}-${'x'.repeat(251)}`);
    const straddle = `cutoff-${'q'.repeat(25)}-straddle.txt`;
    assert.ok(prefix.join(' ').length < 8192);
    assert.ok([...prefix, straddle].join(' ').length > 8192);

    const longId = makeId(1);
    const splitId = makeId(2);
    const sameId = makeId(3);
    const contiguousId = makeId(4);

    const longKey = await env.ingestMime(longId, [...prefix, straddle, 'blueprint.txt', 'floor plan.pdf']);
    await env.ingestMime(splitId, ['blue.pdf', 'train.txt']);
    await env.ingestMime(sameId, ['BLUE-train.pdf']);
    await env.ingestMime(contiguousId, ['blue.pdf-train.txt']);

    const verify = async () => {
      for (const q of ['straddle', '"straddle.txt"', 'blueprint', '"blueprint.txt"', 'floor', '"floor plan.pdf"', '"floor plan"', 'blueprint floor']) {
        assert.deepEqual(await env.queryThreads(q), [longId], q);
      }
      for (const q of ['straddle', 'straddle.txt', 'blueprint', 'blueprint.txt', 'floor', 'floor plan.pdf']) {
        assert.deepEqual(env.queryFts(q), [longId], `fts:${q}`);
      }
      assert.deepEqual(await env.queryThreads('"straddle txt blueprint"'), []);
      assert.deepEqual(await env.queryThreads('"txt blueprint"'), []);
      assert.deepEqual(await env.queryThreads('"txt floor"'), []);
      assert.deepEqual(env.queryFts('txt floor'), []);
      assert.deepEqual(await env.queryThreads(`"txt ${ATTACHMENT_SEARCH_BOUNDARY} floor"`), []);
      assert.deepEqual(await env.queryThreads(`"pdf ${ATTACHMENT_SEARCH_BOUNDARY} train"`), []);
      assert.deepEqual(await env.queryThreads(ATTACHMENT_SEARCH_BOUNDARY), []);
      assert.deepEqual(await env.queryThreads('blue train'), [splitId, sameId, contiguousId].sort());
      assert.deepEqual(await env.queryThreads('"blue train"'), [sameId]);
      assert.deepEqual(await env.queryThreads('"blue pdf train"'), [contiguousId]);
      assert.deepEqual(await env.queryThreads('"packing list" "blue pdf train"'), [contiguousId]);
      assert.deepEqual(env.queryFts('blue train'), [sameId]);
      assert.deepEqual(env.queryFts('blue pdf train'), [contiguousId]);
    };

    await verify();
    await env.rebuildFullIndex();
    await verify();

    if (!mailApiEnabled) {
      env.reopenHandle(true);
      await env.index.hydrateApiDisplay(longId, longKey);
      await verify();
    }
  });
}

for (const mailApiEnabled of [true, false]) {
  test(`in-place filename rebuild repairs clipped 8192-char rows and unseparated boundaries (mailApiEnabled=${mailApiEnabled})`, async t => {
    const env = createOfflineIndex(t, mailApiEnabled);
    const prefix = Array.from({ length: 33 }, (_, i) => `${String(i).padStart(2, '0')}-${'x'.repeat(246)}`);
    const clipped = prefix.join(' ').slice(0, 8192);
    assert.equal(clipped.length, 8192);

    const longId = makeId(10);
    const splitId = makeId(11);
    await env.ingestMime(longId, [...prefix, 'blueprint.txt', 'floor plan.pdf']);
    await env.ingestMime(splitId, ['blue.pdf', 'train.txt']);

    const seedLegacyClipped = () => {
      env.db.prepare('UPDATE fts SET attachment_names = ? WHERE id = ?').run(clipped, longId);
      env.db.prepare('UPDATE fts SET attachment_names = ? WHERE id = ?').run('blue.pdf train.txt', splitId);
      if (!mailApiEnabled) env.db.exec('DELETE FROM mailbox_filename_parts');
      env.db.exec('UPDATE mailbox_filename_reindex SET rescan = 1, check_visibility = 1');
      env.reopenHandle(mailApiEnabled);
      assert.deepEqual(env.queryFts('blueprint'), []);
      assert.deepEqual(env.queryFts('floor'), []);
      assert.deepEqual(env.queryFts('blue pdf train'), [splitId]);
    };

    seedLegacyClipped();
    let remaining: ReturnType<typeof modules.reindexAttachmentNames> = 'next';
    for (let i = 0; i < 8 && remaining; i++) {
      remaining = modules.reindexAttachmentNames(env.sql, modules.filenameBatch(env.sql), NOW);
    }
    assert.equal(remaining, false);

    for (const q of ['blueprint', '"blueprint.txt"', 'floor', '"floor plan.pdf"']) {
      assert.deepEqual(await env.queryThreads(q), [longId], `batch:${q}`);
    }
    assert.deepEqual(await env.queryThreads('"txt floor"'), []);
    assert.deepEqual(await env.queryThreads('"blue pdf train"'), []);
    assert.deepEqual(env.queryFts('blue pdf train'), []);

    seedLegacyClipped();
    for (const q of ['blueprint', '"blueprint.txt"', 'floor', '"floor plan.pdf"']) {
      assert.deepEqual(await env.queryThreads(q), [longId], `on-demand:${q}`);
    }
    assert.deepEqual(await env.queryThreads('"txt floor"'), []);
    assert.deepEqual(await env.queryThreads('"blue pdf train"'), []);
    assert.deepEqual(env.queryFts('blue pdf train'), []);
  });
}

test('enforces parser attachment and filename bounds during indexing and rebuild', async t => {
  const env = createOfflineIndex(t, true);
  const max = modules.MAX_INDEXED_ATTACHMENTS;
  assert.equal(max, 512);

  const atLimitPrefix = Array.from({ length: max - 2 }, (_, i) => `part-${String(i + 1).padStart(3, '0')}-${'a'.repeat(12)}.dat`);
  assert.ok(atLimitPrefix.join(' ').length > 8192);
  const atLimitId = makeId(20);
  await env.ingestMime(atLimitId, [...atLimitPrefix, 'blueprint.txt', 'floor plan.pdf']);

  const overflowPrefix = Array.from({ length: max - 3 }, (_, i) => `pad-${String(i + 1).padStart(3, '0')}-${'b'.repeat(12)}.dat`);
  const overlongName = `longprefix-${'z'.repeat(244)} hiddenmarker.txt`;
  assert.ok(Buffer.byteLength(overlongName, 'utf8') > 255);
  const overflowId = makeId(21);
  await env.ingestMime(overflowId, [...overflowPrefix, overlongName, 'floor/plan.pdf', 'unlisted-512.txt', 'unlisted-513.txt']);

  const realSummaryId = makeId(22);
  await env.ingestMime(realSummaryId, [...atLimitPrefix, 'cover.txt', '(2 more attachments)']);

  const verify = async () => {
    for (const q of ['blueprint', '"blueprint.txt"', 'floor', '"floor plan.pdf"']) {
      assert.deepEqual(await env.queryThreads(q), [atLimitId], q);
    }
    assert.deepEqual(await env.queryThreads('"txt floor"'), []);
    assert.deepEqual(await env.queryThreads('floorplan'), [overflowId]);
    assert.deepEqual(await env.queryThreads('"floorplan.pdf"'), [overflowId]);
    assert.deepEqual(await env.queryThreads('hiddenmarker'), []);
    assert.deepEqual(await env.queryThreads('unlisted'), []);
    assert.deepEqual(await env.queryThreads('"more attachments"'), [realSummaryId]);
    assert.deepEqual(await env.queryThreads('"cover txt more"'), []);
  };

  await verify();
  await env.rebuildFullIndex();
  await verify();
});
