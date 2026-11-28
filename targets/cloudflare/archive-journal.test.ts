import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { readdir, readFile } from 'node:fs/promises';
import { unstable_splitSqlQuery } from 'wrangler';
import type { D1Database } from '@cloudflare/workers-types';
import { openDatabase } from '../node/src/db/database.js';
import { exportNodeArchive, inspectNodeArchive } from '../node/src/ports/archive.js';
import { CloudflareStorage } from './src/storage.js';
import type { ArchiveReceipt, ArchiveReview } from '../../packages/core/src/archive.js';
import type { ArchiveUpload } from '../../packages/core/src/archive-transfer.js';

let runtime: Miniflare, database: D1Database, stamp: number;
let incoming: Awaited<ReturnType<typeof inspectNodeArchive>>, upload: ArchiveUpload;
const id = () => crypto.randomUUID().replaceAll('-', '');
async function call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
  const response = await runtime.dispatchFetch('https://archive.test/', {
    method: 'POST',
    body: JSON.stringify({ kind: 'journal.' + method, args, stamp }),
  });
  const result = (await response.json()) as { value: T; error?: string; status?: number };
  if (!response.ok) throw Object.assign(new Error(result.error), { status: result.status });
  return result.value;
}
const stage = (key = id()) => call<{ id: string }>('stage', key, upload, incoming.rows);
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
  await database.batch([
    database.prepare(
      'CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL UNIQUE)',
    ),
    database.prepare("INSERT INTO d1_migrations(name) VALUES('keep-migration.sql')"),
    database.prepare("UPDATE sqlite_sequence SET seq=1234 WHERE name='d1_migrations'"),
  ]);
  const native = openDatabase(':memory:');
  try {
    native.sqlite
      .prepare(
        "INSERT INTO feeds(id,url,title) VALUES(1,'https://incoming.test/feed','Incoming feed')",
      )
      .run();
    native.sqlite
      .prepare(
        "INSERT INTO articles(id,feed_id,guid,title,url,content_html,raw_html,published_at,hash,read_at,starred_at) VALUES(42,1,'incoming','Imported letter','https://incoming.test/letter',?,?,1000,'new',2000,3000)",
      )
      .run('<p>Private original</p>', 'Private\0λ😀' + '🫖'.repeat(17000));
    native.sqlite
      .prepare("INSERT INTO settings(key,value) VALUES('private-test','Imported')")
      .run();
    native.sqlite.prepare("UPDATE sqlite_sequence SET seq=9500 WHERE name='articles'").run();
    incoming = await inspectNodeArchive(
      await exportNodeArchive(native, {
        createdAt: '2026-11-28T00:00:00.000Z',
        preferences: { theme: 'dark' },
      }),
    );
    upload = {
      manifest: incoming.manifest,
      counts: Object.fromEntries(
        incoming.rows.tables.map((table) => [table.name, table.rows.length]),
      ),
      sequences: incoming.rows.sequences.map((row) => [row.name, row.seq]),
      preferences: { theme: 'light' },
    };
  } finally {
    native.close();
  }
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
      "INSERT INTO feeds(id,url,title) VALUES(1,'https://before.test/feed','Previous feed')",
    ),
    database.prepare(
      "INSERT INTO articles(id,feed_id,guid,title,url,raw_html,published_at,hash) VALUES(42,1,'before','Previous letter','https://before.test/letter','Before raw',100,'old')",
    ),
    database.prepare("INSERT INTO settings(key,value) VALUES('private-test','Previous')"),
    database.prepare("UPDATE sqlite_sequence SET seq=20000 WHERE name='articles'"),
  ]);
});
afterAll(() => runtime.dispose());

it('stages a real archive, reviews without replacing, confirms once, reopens receipts and conditionally undoes', async () => {
  const staged = await stage();
  const beforeEpoch = (await new CloudflareStorage(database).libraryScope.identity()).epoch;
  const review = await call<ArchiveReview>('review', staged.id);
  expect(review.current.articles).toBe(1);
  expect(review.incoming.articles).toBe(1);
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
  expect(await call('review', staged.id)).toEqual(review);
  await expect(call('confirm', staged.id, false)).rejects.toMatchObject({ status: 428 });
  const receipt = await call<ArchiveReceipt>('confirm', staged.id, true);
  expect(receipt).toMatchObject({
    status: 'complete',
    canUndo: true,
    preferences: { theme: 'dark' },
  });
  expect(await call('confirm', staged.id, true)).toEqual(receipt);
  expect(await call('status', staged.id)).toEqual(receipt);
  expect(await call('recent')).toEqual(receipt);
  expect(
    await database.prepare('SELECT raw_html,read_at,starred_at FROM articles').first(),
  ).toEqual({ raw_html: 'Private\0λ😀' + '🫖'.repeat(17000), read_at: 2000, starred_at: 3000 });
  expect(
    await database.prepare("SELECT seq FROM sqlite_sequence WHERE name='articles'").first(),
  ).toEqual({ seq: 9500 });
  expect(
    await database.prepare("SELECT seq FROM sqlite_sequence WHERE name='d1_migrations'").first(),
  ).toEqual({ seq: 1234 });
  expect((await new CloudflareStorage(database).libraryScope.identity()).epoch).not.toBe(
    beforeEpoch,
  );
  const undone = await call<ArchiveReceipt>('undo', staged.id);
  expect(undone).toMatchObject({
    status: 'undone',
    canUndo: false,
    preferences: { theme: 'light' },
  });
  expect(await call('undo', staged.id)).toEqual(undone);
  expect(await database.prepare('SELECT title,raw_html FROM articles').first()).toEqual({
    title: 'Previous letter',
    raw_html: 'Before raw',
  });
  expect(
    await database.prepare("SELECT seq FROM sqlite_sequence WHERE name='articles'").first(),
  ).toEqual({ seq: 20000 });
  expect(await database.prepare('SELECT * FROM d1_migrations').first()).toEqual({
    id: 1,
    name: 'keep-migration.sql',
  });
  expect(
    await database.prepare("SELECT seq FROM sqlite_sequence WHERE name='d1_migrations'").first(),
  ).toEqual({ seq: 1234 });
  expect(
    await database
      .prepare("SELECT count(*) AS n FROM articles_fts WHERE articles_fts MATCH 'Previous'")
      .first(),
  ).toEqual({ n: 1 });
});
it('rejects stale review and late Undo without overwriting newer writes; keeps the previous library downloadable', async () => {
  const staged = await stage();
  await call('review', staged.id);
  await database.prepare("UPDATE articles SET raw_html='Newer before' WHERE id=42").run();
  await expect(call('confirm', staged.id, true)).rejects.toMatchObject({ status: 409 });
  await call('cancel', staged.id);
  const next = await stage();
  await call('review', next.id);
  await call('confirm', next.id, true);
  await database.prepare("UPDATE articles SET raw_html='Newer after' WHERE id=42").run();
  expect(await call('status', next.id)).toMatchObject({ canUndo: false });
  await expect(call('undo', next.id)).rejects.toMatchObject({ status: 409 });
  expect(await database.prepare('SELECT raw_html FROM articles').first()).toEqual({
    raw_html: 'Newer after',
  });
  stamp += 30001;
  await expect(call('undo', next.id)).rejects.toMatchObject({ status: 410 });
  const previous = await call<{ id: string; preferences: Record<string, string> }>(
    'previous',
    next.id,
  );
  expect(previous.preferences).toEqual({ theme: 'light' });
  const response = await runtime.dispatchFetch('https://archive.test/', {
    method: 'POST',
    body: JSON.stringify({ kind: 'rows', args: [previous.id, 'articles'], stamp }),
  });
  expect(response.ok).toBe(true);
  stamp += 86400000;
  await expect(call('previous', next.id)).rejects.toMatchObject({ status: 410 });
  expect(await call('recent')).toBeNull();
});
it('rejects incomplete pieces and changed retries before review; seals a complete upload against further writes', async () => {
  const staged = await stage();
  const row = await database
    .prepare(
      "SELECT position,column_position,part FROM __brew_archive_cells WHERE job_id=? AND table_name='articles' AND part>0 LIMIT 1",
    )
    .bind(staged.id)
    .first<{ position: number; column_position: number; part: number }>();
  await database
    .prepare(
      'DELETE FROM __brew_archive_cells WHERE job_id=? AND table_name=? AND position=? AND column_position=? AND part=?',
    )
    .bind(staged.id, 'articles', row!.position, row!.column_position, row!.part)
    .run();
  await expect(call('review', staged.id)).rejects.toMatchObject({ status: 400 });
  expect(await call('status', staged.id)).toBeNull();
  await stage(staged.id);
  await expect(
    call('putCells', staged.id, 'articles', row!.position, row!.column_position, [
      { part: 0, hex: '41' },
    ]),
  ).rejects.toMatchObject({ status: 409 });
  await call('review', staged.id);
  await expect(
    call('putCells', staged.id, 'articles', row!.position, row!.column_position, [
      { part: 0, hex: '41' },
    ]),
  ).rejects.toMatchObject({ status: 409 });
  await call('cancel', staged.id);
  expect(
    await database
      .prepare('SELECT count(*) AS n FROM __brew_archive_cells WHERE job_id=?')
      .bind(staged.id)
      .first(),
  ).toEqual({ n: 0 });
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
});
it('rolls back a late failed confirmation, leaves its review retryable and commits the receipt with the successful retry', async () => {
  const staged = await stage();
  await call('review', staged.id);
  const epoch = (await new CloudflareStorage(database).libraryScope.identity()).epoch;
  await database
    .prepare(
      "CREATE TRIGGER reject_archive BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT,'late archive failure'); END",
    )
    .run();
  await expect(call('confirm', staged.id, true)).rejects.toThrow(/late archive failure/);
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
  expect((await new CloudflareStorage(database).libraryScope.identity()).epoch).toBe(epoch);
  expect(await call('status', staged.id)).toBeNull();
  expect(
    await database
      .prepare('SELECT state FROM __brew_archive_jobs WHERE id=?')
      .bind(staged.id)
      .first(),
  ).toEqual({ state: 'ready' });
  await database.prepare('DROP TRIGGER reject_archive').run();
  expect(await call('confirm', staged.id, true)).toMatchObject({
    status: 'complete',
    canUndo: true,
  });
});
it('coalesces concurrent review, confirmation and Undo retries by nonce without extra snapshots or replacements', async () => {
  const staged = await stage();
  const reviews = await Promise.all([call('review', staged.id), call('review', staged.id)]);
  expect(reviews[0]).toEqual(reviews[1]);
  expect(
    await database
      .prepare("SELECT count(*) AS n FROM __brew_archive_jobs WHERE kind='undo'")
      .first(),
  ).toEqual({ n: 1 });
  const receipts = await Promise.all([
    call('confirm', staged.id, true),
    call('confirm', staged.id, true),
  ]);
  expect(receipts[0]).toEqual(receipts[1]);
  const undone = await Promise.all([call('undo', staged.id), call('undo', staged.id)]);
  expect(undone[0]).toEqual(undone[1]);
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
});
