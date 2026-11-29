import { beforeAll, expect, it } from 'vitest';
import init, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import NativeSqlite from 'better-sqlite3';
import { BrowserSqliteEngine } from '../src/engine.js';
import { BrowserSqlStorage } from '../src/sql-storage.js';
import { SqlRuleStorage } from '../../../packages/db/src/sql-rule-storage.js';
import { SqlBrewStorage } from '../../../packages/db/src/sql-brew-storage.js';
import { SqlArticles } from '../../../packages/db/src/sql-article-service.js';
import { SqlSearch } from '../../../packages/db/src/sql-search-service.js';
import { AsyncRulesService } from '../../../packages/core/src/async-rules-service.js';
import { AsyncBrewService } from '../../../packages/core/src/async-brew-service.js';
import { newBrewSection, defaultDelivery } from '../../../packages/core/src/composition-model.js';
const directory = fileURLToPath(new URL('../../../packages/db/migrations/', import.meta.url));
const migrations = readdirSync(directory)
  .filter((n) => n.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(directory + '/' + name, 'utf8') }));
let sqlite3: Sqlite3Static;
beforeAll(async () => {
  sqlite3 = await init();
});
it('atomically persists targeted rule effects in actual WASM, survives reopen, and preserves them in portable SQL rows', async () => {
  let denied = false,
    image: Uint8Array<ArrayBuffer> | undefined;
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
    const sql = new BrowserSqlStorage((q) => engine.execute(q));
    await sql.batch([
      sql.statement("INSERT INTO feeds(id,url,title) VALUES(1,'https://source.test/rss','Design')"),
      sql.statement(
        "INSERT INTO articles(id,feed_id,guid,url,title,published_at,hash) VALUES(1,1,'one','https://source.test/one','Figma story',1000,'one')",
      ),
    ]);
    const clock = { now: () => new Date('2026-11-29T07:00:00Z'), monotonic: () => 0 };
    const brews = new AsyncBrewService(new SqlBrewStorage(sql), clock);
    const draft = {
      name: 'Morning',
      enabled: true,
      timezone: 'UTC',
      schedule: { kind: 'daily' as const, time: '07:00' },
      delivery: defaultDelivery(),
      sections: [
        {
          ...newBrewSection('featured'),
          onlyUnread: false,
          sources: [{ kind: 'featured' as const }],
        },
      ],
    };
    const morning = await brews.createComposition(draft),
      weekend = await brews.createComposition({ ...draft, name: 'Weekend' });
    const rules = new AsyncRulesService(
      new SqlRuleStorage(sql, () => false),
      { test: async () => ({ matched: false, timedOut: false }) },
      { fetch: globalThis.fetch },
      { notify: () => {} },
      clock,
    );
    const rule = await rules.create({
      name: 'Figma mentions',
      enabled: true,
      scope: {},
      matchType: 'all',
      conditions: [],
      actions: [
        { type: 'highlight', color: '#6e9278' },
        { type: 'feature_in_brew', brewConfigId: morning.id },
      ],
      stopProcessing: false,
    });
    const before = image!.slice();
    denied = true;
    await expect(rules.evaluateArticle(1)).rejects.toThrow('Quota denied');
    expect(await sql.all('SELECT * FROM article_brew_features')).toEqual([]);
    expect(await sql.first('SELECT highlight_color AS color FROM articles WHERE id=1')).toEqual({
      color: null,
    });
    expect(await sql.first('SELECT count(*) AS n FROM rule_logs')).toEqual({ n: 0 });
    expect(Buffer.compare(image!, before)).toBe(0);
    denied = false;
    await rules.evaluateArticle(1);
    expect(
      (await brews.previewBrew(morning.id))!.snapshot.sections[0]!.items.map((i) => i.id),
    ).toEqual([1]);
    expect((await brews.previewBrew(weekend.id))!.snapshot.sections[0]!.items).toEqual([]);
    expect((await new SqlArticles(sql).get(1))!.highlightedBy).toEqual({
      id: rule.id,
      name: 'Figma mentions',
      featuredBrews: [{ id: morning.id, name: 'Morning' }],
    });
    expect(
      (await new SqlSearch(sql, clock).search('Figma', 'all')).items[0]!.highlightedBy,
    ).toEqual({ id: rule.id, name: 'Figma mentions' });
    const reopened = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3, image));
    try {
      const restored = new BrowserSqlStorage((q) => reopened.execute(q));
      expect(
        await restored.all('SELECT article_id,brew_config_id FROM article_brew_features'),
      ).toEqual([{ article_id: 1, brew_config_id: morning.id }]);
      const rows = reopened.archiveRows();
      expect(rows.tables.find((t) => t.name === 'article_brew_features')!.rows).toEqual([
        [1, morning.id],
      ]);
      const native = new NativeSqlite(Buffer.from(reopened.image()));
      try {
        expect(native.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(
          native.prepare('SELECT article_id,brew_config_id FROM article_brew_features').all(),
        ).toEqual([{ article_id: 1, brew_config_id: morning.id }]);
      } finally {
        native.close();
      }
    } finally {
      reopened.close();
    }
  } finally {
    engine.close();
  }
});
