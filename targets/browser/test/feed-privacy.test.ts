import { beforeAll, expect, it } from 'vitest';
import init, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BrowserSqliteEngine } from '../src/engine.js';
import { BrowserSqlStorage } from '../src/sql-storage.js';
import { SqlFeeds } from '../../../packages/db/src/sql-feed-service.js';
import { SqlBrewStorage } from '../../../packages/db/src/sql-brew-storage.js';
const directory = fileURLToPath(new URL('../../../packages/db/migrations/', import.meta.url));
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(directory + '/' + name, 'utf8') }));
let sqlite3: Sqlite3Static;
beforeAll(async () => {
  sqlite3 = await init();
});
it('the actual WASM durability boundary commits source privacy atomically, restores on failed persistence and retains inherited labels after reopen', async () => {
  let fail = false,
    saved: Uint8Array | undefined;
  const engine = new BrowserSqliteEngine(
    sqlite3,
    BrowserSqliteEngine.memory(sqlite3),
    async (image) => {
      if (fail) throw new Error('Quota denied');
      saved = image.slice();
    },
  );
  try {
    await engine.migrate(migrations, 'UTC');
    const storage = new BrowserSqlStorage((queries) => engine.execute(queries));
    const xml = { parse: async () => ({ title: 'Private', items: [] }) };
    const service = new SqlFeeds(
      storage,
      xml,
      async () =>
        new Response('<rss></rss>', { headers: { 'content-type': 'application/rss+xml' } }),
    );
    await storage.run(
      "INSERT INTO feeds(id,url,title) VALUES(1,'https://mail.example.test/one','Private source')",
    );
    fail = true;
    await expect(service.markPrivateNewsletter(1)).rejects.toThrow(/Quota denied/);
    expect((await service.listFeeds())[0]!.privateNewsletter).toBeUndefined();
    expect(
      await storage.all("SELECT key FROM settings WHERE key GLOB 'newsletter_privacy:*'"),
    ).toEqual([]);
    fail = false;
    expect((await service.markPrivateNewsletter(1))!.privateNewsletter).toBe(true);
    await storage.run('DELETE FROM feeds WHERE id=1');
    await storage.run(
      "INSERT INTO feeds(id,url,title) VALUES(2,'https://mail.example.test/one','Re-added')",
    );
    expect((await service.listFeeds())[0]!.privateNewsletter).toBe(true);
    await storage.run(
      "INSERT INTO articles(feed_id,guid,url,title,published_at,hash) VALUES(2,'one','https://example.test/story','Private RSS',1000,'one')",
    );
    const query = {
      feedId: 2,
      onlyUnread: false,
      starred: false,
      featured: false,
      sort: 'newest' as const,
      limit: 20,
    };
    expect(
      (await new SqlBrewStorage(storage, 'UTC').compositionItems(query))[0]!.privateNewsletter,
    ).toBe(true);
    expect(saved).toBeDefined();
    const reopened = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3, saved));
    try {
      const restored = new SqlFeeds(
        new BrowserSqlStorage((queries) => reopened.execute(queries)),
        xml,
      );
      expect((await restored.listFeeds())[0]!.privateNewsletter).toBe(true);
    } finally {
      reopened.close();
    }
  } finally {
    engine.close();
  }
});
it('the WASM subscription batch cannot commit a feed without its requested privacy record', async () => {
  let fail = false;
  const engine = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3), async () => {
    if (fail) throw new Error('Quota denied');
  });
  try {
    await engine.migrate(migrations, 'UTC');
    const storage = new BrowserSqlStorage((queries) => engine.execute(queries));
    const service = new SqlFeeds(
      storage,
      { parse: async () => ({ title: 'Private feed', items: [] }) },
      async () =>
        new Response('<rss></rss>', { headers: { 'content-type': 'application/rss+xml' } }),
    );
    fail = true;
    await expect(service.add('https://mail.example.test/new', null, true)).rejects.toThrow(
      /Quota denied/,
    );
    expect(await service.listFeeds()).toEqual([]);
    expect(
      await storage.all("SELECT key FROM settings WHERE key GLOB 'newsletter_privacy:*'"),
    ).toEqual([]);
    fail = false;
    expect(await service.add('https://mail.example.test/new', null, true)).toMatchObject({
      privateNewsletter: true,
    });
  } finally {
    engine.close();
  }
});
