import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { readdir, readFile } from 'node:fs/promises';
import type { D1Database } from '@cloudflare/workers-types';
import { CloudflareStorage } from './src/storage.js';
import { CloudflareLibraryScope, CloudflareLibraryReplaced } from './src/library-scope.js';
import { CloudflareQueryBudget } from './src/query-budget.js';
import { countD1 } from './test/query-count.js';

const runtime = new Miniflare({
  modules: true,
  script: 'export default {fetch(){return new Response("scope fixture")}}',
  compatibilityDate: '2026-07-01',
  d1Databases: ['DB'],
});
let database: D1Database;
beforeAll(async () => {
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
  await database.batch([
    database.prepare('DELETE FROM __brew_archive_check'),
    database.prepare('DELETE FROM feeds'),
    database.prepare('DELETE FROM tags'),
    database.prepare(
      'INSERT INTO __brew_library_identity(id,epoch) VALUES(1,lower(hex(randomblob(16)))) ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch',
    ),
    database.prepare("INSERT INTO feeds(id,url,title) VALUES(7,'https://scope.test','Source')"),
    database.prepare(
      "INSERT INTO articles(id,feed_id,guid,url,title,published_at,hash) VALUES(7,7,'old','https://scope.test/old','Previous story',1000,'old')",
    ),
  ]);
});
afterAll(() => runtime.dispose());
async function imported() {
  await database.batch([
    database.prepare(
      'UPDATE __brew_library_identity SET epoch=lower(hex(randomblob(16))) WHERE id=1',
    ),
    database.prepare("UPDATE articles SET title='Imported story',read_at=NULL WHERE id=7"),
  ]);
  return (await database
    .prepare('SELECT epoch FROM __brew_library_identity')
    .first<{ epoch: string }>())!.epoch;
}
it('rejects old reads, cached statements and every write in a stale native D1 batch after import', async () => {
  const old = new CloudflareStorage(database);
  await old.first('SELECT title FROM articles WHERE id=7');
  const statement = old.statement('UPDATE articles SET read_at=999 WHERE id=7');
  const epoch = await imported();
  await expect(old.all('SELECT title FROM articles')).rejects.toMatchObject({ epoch });
  await expect(old.run('DELETE FROM articles')).rejects.toBeInstanceOf(CloudflareLibraryReplaced);
  await expect(old.batch([statement, old.statement('DELETE FROM feeds')])).rejects.toBeInstanceOf(
    CloudflareLibraryReplaced,
  );
  await expect(statement.run()).rejects.toBeInstanceOf(CloudflareLibraryReplaced);
  await expect(statement.first()).rejects.toBeInstanceOf(CloudflareLibraryReplaced);
  const fresh = new CloudflareStorage(database);
  await expect(fresh.batch([statement])).rejects.toBeInstanceOf(CloudflareLibraryReplaced);
  expect(await fresh.first('SELECT title,read_at FROM articles WHERE id=7')).toEqual({
    title: 'Imported story',
    read_at: null,
  });
  expect(
    await fresh.first(
      "SELECT count(*) AS total FROM articles_fts WHERE articles_fts MATCH 'Imported'",
    ),
  ).toEqual({ total: 1 });
});
it('shares one captured identity with sibling adapters that have not queried yet', async () => {
  const scope = new CloudflareLibraryScope(database);
  const reader = new CloudflareStorage(database, undefined, scope),
    actions = new CloudflareStorage(database, undefined, scope);
  await reader.first('SELECT title FROM articles WHERE id=7');
  await imported();
  await expect(actions.run('UPDATE articles SET read_at=999 WHERE id=7')).rejects.toBeInstanceOf(
    CloudflareLibraryReplaced,
  );
  expect(await database.prepare('SELECT read_at FROM articles WHERE id=7').first()).toEqual({
    read_at: null,
  });
});
it('keeps reads read-only, counts metadata and guarded batches, and reuses an unchanged scope after rollback', async () => {
  const counted = countD1(database),
    budget = new CloudflareQueryBudget();
  const storage = new CloudflareStorage(counted.database, budget);
  expect(await storage.first('SELECT title FROM articles WHERE id=7')).toEqual({
    title: 'Previous story',
  });
  expect(
    await database.prepare('SELECT count(*) AS total FROM __brew_archive_check').first(),
  ).toEqual({ total: 0 });
  await expect(
    storage.batch([
      storage.statement("INSERT INTO tags(name,color) VALUES('duplicate','#123456')"),
      storage.statement("INSERT INTO tags(name,color) VALUES('duplicate','#123456')"),
    ]),
  ).rejects.toThrow();
  expect(await storage.first('SELECT count(*) AS total FROM tags')).toEqual({ total: 0 });
  expect(budget.used).toBe(4);
  expect(counted.calls).toBe(4);
});
it('rejects an identity removed after capture rather than letting a guard return no rows', async () => {
  const storage = new CloudflareStorage(database);
  await storage.first('SELECT id FROM articles');
  await database.prepare('DELETE FROM __brew_library_identity').run();
  await expect(storage.run('DELETE FROM articles')).rejects.toBeInstanceOf(
    CloudflareLibraryReplaced,
  );
  expect(await database.prepare('SELECT count(*) AS total FROM articles').first()).toEqual({
    total: 1,
  });
});
