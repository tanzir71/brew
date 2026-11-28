import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { unstable_splitSqlQuery } from 'wrangler';
import { readdir, readFile } from 'node:fs/promises';
import type { D1Database } from '@cloudflare/workers-types';
import { CloudflareStorage } from './src/storage.js';
import { CloudflareArchiveSnapshots } from './src/archive-snapshot.js';
import { openDatabase } from '../node/src/db/database.js';
import { replaceArchiveRows, type ArchiveRows } from '../../packages/db/src/archive-sql.js';
import {
  nativeArchiveSql,
  exportNodeArchive,
  inspectNodeArchive,
} from '../node/src/ports/archive.js';

let runtime: Miniflare;
let database: D1Database;
let storage: CloudflareStorage;
let snapshots: Pick<
  CloudflareArchiveSnapshots,
  'layout' | 'capture' | 'rows' | 'cells' | 'sequences' | 'restore'
>;
let stamp = Date.now();
const id = () => crypto.randomUUID().replaceAll('-', '');
beforeAll(async () => {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('./test/archive-worker.ts', import.meta.url))],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
  });
  runtime = new Miniflare({
    modules: true,
    script: bundled.outputFiles[0]!.text,
    compatibilityDate: '2026-07-01',
    d1Databases: ['DB'],
  });
  database = (await runtime.getD1Database('DB')) as unknown as D1Database;
  const directory = new URL('../../packages/db/migrations/', import.meta.url);
  for (const name of (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort())
    await database.batch(
      unstable_splitSqlQuery(await readFile(new URL(name, directory), 'utf8')).map((sql) =>
        database.prepare(sql),
      ),
    );
}, 30000);
beforeEach(async () => {
  stamp = Date.now();
  await database.batch([
    database.prepare('DROP TRIGGER IF EXISTS reject_archive'),
    database.prepare('DELETE FROM __brew_archive_jobs'),
    database.prepare('DELETE FROM __brew_archive_check'),
    database.prepare('DELETE FROM feeds'),
    database.prepare('DELETE FROM settings'),
    database.prepare(
      'UPDATE __brew_library_identity SET epoch=lower(hex(randomblob(16))) WHERE id=1',
    ),
    database.prepare(
      "INSERT INTO feeds(id,url,title,kind) VALUES(1,'mailto:private@example.test','Private sender','newsletter')",
    ),
    database
      .prepare(
        "INSERT INTO articles(id,feed_id,guid,url,title,content_html,raw_html,published_at,hash,read_at,starred_at) VALUES(42,1,'private','https://source.test/letter','Original letter',?, ?,1000,'private',2000,3000)",
      )
      .bind('Before snapshot', 'Raw original\0♥λ😀\n' + '🫖'.repeat(20000)),
    database.prepare("INSERT INTO settings(key,value) VALUES('private-setting','Keep exactly')"),
    database.prepare("UPDATE sqlite_sequence SET seq=9500 WHERE name='articles'"),
  ]);
  storage = new CloudflareStorage(database);
  snapshots = new Proxy({} as typeof snapshots, {
    get:
      (_target, kind) =>
      async (...args: unknown[]) => {
        const response = await runtime.dispatchFetch('https://archive.test/', {
          method: 'POST',
          body: JSON.stringify({ kind, args, stamp }),
        });
        const result = (await response.json()) as {
          value: unknown;
          error?: string;
          status?: number;
        };
        if (!response.ok) throw Object.assign(new Error(result.error), { status: result.status });
        return result.value;
      },
  });
});
afterAll(() => runtime.dispose());

async function collect(snapshotId: string): Promise<ArchiveRows> {
  const layout = await snapshots.layout();
  const tables: ArchiveRows['tables'] = [];
  for (const table of layout.tables) {
    const rows: ArchiveRows['tables'][number]['rows'] = [];
    let after = -1;
    for (;;) {
      const page = await snapshots.rows(snapshotId, table.name, after);
      if (!page.length) break;
      for (const stored of page) {
        const values = JSON.parse(stored.data) as unknown[];
        const row: ArchiveRows['tables'][number]['rows'][number] = [];
        for (const [index, column] of table.columns.entries()) {
          if (column.type === 'INTEGER' || values[index] === null) {
            row.push(values[index] as number | null);
            continue;
          }
          const marker = values[index] as [string, number];
          expect(marker[0]).toBe('text');
          const parts: Buffer[] = [];
          let part = -1;
          for (;;) {
            const pieces = await snapshots.cells(
              snapshotId,
              table.name,
              stored.position,
              index,
              part,
            );
            if (!pieces.length) break;
            for (const piece of pieces) {
              parts.push(Buffer.from(piece.hex, 'hex'));
              part = piece.part;
            }
          }
          const bytes = Buffer.concat(parts);
          expect(bytes.length).toBe(marker[1]);
          row.push(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        }
        rows.push(row);
        after = stored.position;
      }
    }
    tables.push({ name: table.name, columns: table.columns.map((column) => column.name), rows });
  }
  return {
    tables,
    sequences: (await snapshots.sequences(snapshotId)).map(([name, seq]) => ({ name, seq })),
  };
}
it('captures a coherent native D1 library with byte-exact private originals and creates a portable SQLite archive', async () => {
  const snapshot = await snapshots.capture(id());
  expect(await snapshots.capture(snapshot.id)).toEqual(snapshot);
  await database
    .prepare("UPDATE articles SET title='Newer live edit',raw_html='New raw text' WHERE id=42")
    .run();
  const rows = await collect(snapshot.id);
  const native = openDatabase(':memory:');
  try {
    replaceArchiveRows(nativeArchiveSql(native.sqlite), rows);
    const original = native.sqlite
      .prepare('SELECT title,raw_html,read_at,starred_at FROM articles')
      .get();
    expect(original).toEqual({
      title: 'Original letter',
      raw_html: 'Raw original\0♥λ😀\n' + '🫖'.repeat(20000),
      read_at: 2000,
      starred_at: 3000,
    });
    expect(
      native.sqlite.prepare("SELECT seq FROM sqlite_sequence WHERE name='articles'").get(),
    ).toEqual({ seq: 9500 });
    expect(
      native.sqlite
        .prepare("SELECT count(*) AS total FROM articles_fts WHERE articles_fts MATCH 'Original'")
        .get(),
    ).toEqual({ total: 1 });
    expect(
      (
        await inspectNodeArchive(
          await exportNodeArchive(native, { createdAt: new Date(stamp).toISOString() }),
        )
      ).rows,
    ).toEqual(rows);
  } finally {
    native.close();
  }
});
it('stores a large quote-heavy text cell in bounded binary pieces and restores it with identity rotation', async () => {
  const text = '"'.repeat(1200000);
  await database.prepare('UPDATE articles SET content_html=? WHERE id=42').bind(text).run();
  const snapshot = await snapshots.capture(id());
  expect(
    await database.prepare('SELECT max(length(data)) AS maximum FROM __brew_archive_cells').first(),
  ).toEqual({ maximum: 32768 });
  await storage.libraryScope.identity();
  await database
    .prepare("UPDATE articles SET content_html='Changed',raw_html='Changed' WHERE id=42")
    .run();
  await snapshots.restore(snapshot.id);
  await expect(storage.first('SELECT title FROM articles')).rejects.toThrow(/replaced/);
  const fresh = new CloudflareStorage(database);
  expect(await fresh.first('SELECT content_html,raw_html,read_at FROM articles')).toEqual({
    content_html: text,
    raw_html: 'Raw original\0♥λ😀\n' + '🫖'.repeat(20000),
    read_at: 2000,
  });
  expect(await fresh.first("SELECT seq FROM sqlite_sequence WHERE name='articles'")).toEqual({
    seq: 9500,
  });
  expect(await fresh.first('SELECT count(*) AS total FROM __brew_archive_check')).toEqual({
    total: 1,
  });
});
it('rolls a late replacement failure back with personal data, search and identity, and permits retry', async () => {
  const snapshot = await snapshots.capture(id());
  await database.prepare("UPDATE articles SET title='Newer edit' WHERE id=42").run();
  const before = await storage.libraryScope.identity();
  await database
    .prepare(
      "CREATE TRIGGER reject_archive BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT,'late archive failure'); END",
    )
    .run();
  await expect(snapshots.restore(snapshot.id)).rejects.toThrow(/late archive failure/);
  expect(await storage.first('SELECT title FROM articles')).toEqual({ title: 'Newer edit' });
  expect(await database.prepare('SELECT epoch FROM __brew_library_identity').first()).toEqual({
    epoch: before.epoch,
  });
  expect(
    await storage.first(
      "SELECT count(*) AS total FROM articles_fts WHERE articles_fts MATCH 'Newer'",
    ),
  ).toEqual({ total: 1 });
  await database.prepare('DROP TRIGGER reject_archive').run();
  await snapshots.restore(snapshot.id);
  expect(await new CloudflareStorage(database).first('SELECT title FROM articles')).toEqual({
    title: 'Original letter',
  });
});
it('rejects expired or incomplete snapshots before changing personal rows', async () => {
  const snapshot = await snapshots.capture(id());
  await database
    .prepare("UPDATE __brew_archive_rows SET data='[]' WHERE job_id=? AND table_name='articles'")
    .bind(snapshot.id)
    .run();
  await expect(snapshots.restore(snapshot.id)).rejects.toThrow(/brew_archive_invalid_rows/);
  expect(await storage.first('SELECT title FROM articles')).toEqual({ title: 'Original letter' });
  stamp += 3600001;
  await expect(snapshots.rows(snapshot.id, 'articles')).rejects.toMatchObject({ status: 410 });
  await expect(snapshots.restore(snapshot.id)).rejects.toMatchObject({ status: 410 });
});
