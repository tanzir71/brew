import { beforeAll, expect, it, vi } from 'vitest';
import init, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { BrowserSqliteEngine } from '../src/engine.js';
import { BrowserSqlStorage } from '../src/sql-storage.js';
import { SqlBrewStorage } from '../../../packages/db/src/sql-brew-storage.js';
import { AsyncBrewService } from '../../../packages/core/src/async-brew-service.js';
import { newBrewSection, defaultDelivery } from '../../../packages/core/src/composition-model.js';
import type { AIConfiguration } from '../../../packages/core/src/ai-config.js';
const directory = fileURLToPath(new URL('../../../packages/db/migrations/', import.meta.url));
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(directory + '/' + name, 'utf8') }));
let sqlite3: Sqlite3Static;
beforeAll(async () => {
  sqlite3 = await init();
});

it('round-trips the actual WASM Brief cache and rolls back a late durability failure with its issue', async () => {
  let denied = false,
    image: Uint8Array | undefined;
  const engine = new BrowserSqliteEngine(
    sqlite3,
    BrowserSqliteEngine.memory(sqlite3),
    async (bytes) => {
      if (denied) throw new Error('Quota denied');
      image = bytes.slice();
    },
  );
  try {
    await engine.migrate(migrations, 'UTC');
    const sql = new BrowserSqlStorage((queries) => engine.execute(queries));
    await sql.batch([
      sql.statement(
        "INSERT INTO feeds(id,url,title) VALUES(1,'https://source.test/feed','Source')",
      ),
      sql.statement(
        "INSERT INTO articles(id,feed_id,guid,url,title,content_html,summary_html,published_at,hash) VALUES(1,1,'1','https://source.test/1','SQLite gains concurrent writes','<p>SQLite gains concurrent writes.</p>','<p>Concurrent writes.</p>',1000,'1')",
      ),
    ]);
    const generate = vi.fn(async () => ({
      provider: 'byo' as const,
      model: 'wasm-model',
      text: JSON.stringify({
        sentences: [{ text: 'SQLite gains concurrent writes.', citations: [1] }],
      }),
    }));
    const ai: AIConfiguration = {
      status: { available: ['byo'], configured: true, enabled: true, state: 'ready' },
      port: {
        provider: 'byo',
        model: 'wasm-model',
        cacheIdentity: 'https://models.test/v1/chat/completions',
        generate,
      },
    };
    const storage = new SqlBrewStorage(sql);
    const service = new AsyncBrewService(
      storage,
      { now: () => new Date('2026-11-29T07:00:00Z'), monotonic: () => performance.now() },
      undefined,
      { ai },
    );
    const config = await service.createComposition({
      name: 'Morning',
      enabled: true,
      timezone: 'UTC',
      schedule: { kind: 'daily', time: '07:00' },
      delivery: defaultDelivery(),
      sections: [
        {
          ...newBrewSection('database'),
          depth: 'brief',
          onlyUnread: false,
          sources: [{ kind: 'feed', id: 1 }],
        },
      ],
    });
    const before = image!.slice();
    expect((await service.previewBrew(config.id))?.snapshot.sections[0]?.briefStatus?.state).toBe(
      'pending',
    );
    expect(Buffer.compare(image!, before)).toBe(0);
    expect(generate).not.toHaveBeenCalled();
    denied = true;
    await expect(service.generateComposition(config.id)).rejects.toThrow('Quota denied');
    expect(await sql.first('SELECT count(*) n FROM briefs')).toEqual({ n: 0 });
    expect(await sql.first('SELECT count(*) n FROM brews')).toEqual({ n: 0 });
    expect(Buffer.compare(image!, before)).toBe(0);
    denied = false;
    const issue = await service.generateComposition(config.id);
    expect(issue.sections[0]?.brief?.citations).toEqual([{ number: 1, articleId: 1 }]);
    expect(generate).toHaveBeenCalledTimes(2);
    const reopened = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3, image));
    try {
      const restoredSql = new BrowserSqlStorage((queries) => reopened.execute(queries));
      const restored = new AsyncBrewService(
        new SqlBrewStorage(restoredSql),
        { now: () => new Date('2026-11-29T07:00:00Z'), monotonic: () => performance.now() },
        undefined,
        { ai },
      );
      expect((await restored.previewBrew(config.id))?.snapshot.sections[0]?.brief).toEqual(
        issue.sections[0]?.brief,
      );
      expect(generate).toHaveBeenCalledTimes(2);
      expect(await restoredSql.first('SELECT count(*) n FROM briefs')).toEqual({ n: 1 });
    } finally {
      reopened.close();
    }
  } finally {
    engine.close();
  }
});
