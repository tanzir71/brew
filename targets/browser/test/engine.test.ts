import { beforeAll, expect, test } from 'vitest';
import init, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import NativeSqlite from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { BrowserSqliteEngine } from '../src/engine.js';
import { migrateDatabase } from '../../node/src/db/database.js';
import { migrateSqlite, type Migration } from '../../../packages/db/src/migrate.js';
import { WasmArchives } from '../../../packages/db/src/wasm-archive.js';
import type { ArchiveReview, ArchiveReceipt } from '../../../packages/core/src/archive.js';
import { ArchiveError } from '../../../packages/core/src/archive.js';
import { wireError, fromWire } from '../src/errors.js';
import {
  stageClientState,
  readClientState,
  type ClientStatePort,
} from '../../../packages/core/src/archive-client-state.js';

const directory = fileURLToPath(new URL('../../../packages/db/migrations/', import.meta.url));
const migrations: Migration[] = readdirSync(directory)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(directory + '/' + name, 'utf8') }));
let sqlite3: Sqlite3Static;
beforeAll(async () => {
  sqlite3 = await init();
});
const memory = (save?: (image: Uint8Array<ArrayBuffer>) => Promise<void>) =>
  new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3), save);
const feed = {
  sql: 'INSERT INTO feeds(id,title,url) VALUES(1,?,?)',
  params: ['Notes', 'https://example.test/feed'],
};
const article = {
  sql: 'INSERT INTO articles(id,feed_id,guid,url,title,content_html,published_at,hash) VALUES(1,1,?,?,?,?,?,?)',
  params: [
    'one',
    'https://example.test/one',
    'Café typography',
    '<p>Quiet interfaces</p>',
    1000,
    'hash',
  ],
};

test('the actual WASM engine runs every canonical migration and maintains FTS5 through update and cascade', async () => {
  const engine = memory();
  try {
    await engine.migrate(migrations, 'Asia/Dhaka');
    expect(
      (await engine.execute([{ sql: 'SELECT count(*) FROM __brew_migrations' }]))[0]!.rows,
    ).toEqual([[22]]);
    await engine.execute([feed, article]);
    expect(
      (
        await engine.execute([
          { sql: "SELECT rowid FROM articles_fts WHERE articles_fts MATCH 'cafe'" },
        ])
      )[0]!.rows,
    ).toEqual([[1]]);
    await engine.execute([
      { sql: "UPDATE articles SET title='Letterpress',full_text_html='Wood type' WHERE id=1" },
    ]);
    expect(
      (
        await engine.execute([
          { sql: "SELECT rowid FROM articles_fts WHERE articles_fts MATCH 'cafe'" },
        ])
      )[0]!.rows,
    ).toEqual([]);
    expect(
      (
        await engine.execute([
          { sql: "SELECT rowid FROM articles_fts WHERE articles_fts MATCH 'wood'" },
        ])
      )[0]!.rows,
    ).toEqual([[1]]);
    await engine.execute([{ sql: 'DELETE FROM feeds WHERE id=1' }]);
    expect((await engine.execute([{ sql: 'SELECT count(*) FROM articles_fts' }]))[0]!.rows).toEqual(
      [[0]],
    );
  } finally {
    engine.close();
  }
});

test('a rejected native SQL batch rolls back both data and its search index', async () => {
  const engine = memory();
  try {
    await engine.migrate(migrations, 'UTC');
    await expect(engine.execute([feed, article, feed])).rejects.toThrow();
    expect(
      (
        await engine.execute([
          { sql: 'SELECT count(*) FROM feeds' },
          { sql: 'SELECT count(*) FROM articles_fts' },
        ])
      ).map((r) => r.rows),
    ).toEqual([[[0]], [[0]]]);
    await expect(engine.execute([article])).rejects.toThrow(/FOREIGN KEY/);
  } finally {
    engine.close();
  }
});

test('failed snapshot persistence restores the acknowledged image and allows a later real write', async () => {
  let durable!: Uint8Array<ArrayBuffer>;
  let fail = false;
  const engine = memory(async (image) => {
    if (fail) throw new DOMException('Quota exceeded', 'QuotaExceededError');
    durable = image.slice();
  });
  try {
    await engine.migrate(migrations, 'UTC');
    fail = true;
    await expect(engine.execute([feed, article])).rejects.toThrow('Quota exceeded');
    expect((await engine.execute([{ sql: 'SELECT count(*) FROM feeds' }]))[0]!.rows).toEqual([[0]]);
    const persisted = new NativeSqlite(Buffer.from(durable));
    expect(persisted.prepare('SELECT count(*) AS n FROM articles_fts').get()).toEqual({ n: 0 });
    persisted.close();
    fail = false;
    await engine.execute([feed, article]);
    const reopened = new NativeSqlite(Buffer.from(durable));
    expect(
      reopened.prepare("SELECT rowid FROM articles_fts WHERE articles_fts MATCH 'quiet'").all(),
    ).toEqual([{ rowid: 1 }]);
    reopened.close();
  } finally {
    engine.close();
  }
});

test('writes are not acknowledged while their persistent snapshot is still pending', async () => {
  let release: (() => void) | undefined;
  let hold = false;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const engine = memory(async () => {
    if (hold) {
      started();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
  });
  try {
    await engine.migrate(migrations, 'UTC');
    hold = true;
    let acknowledged = false;
    const write = engine.execute([feed]).then(() => {
      acknowledged = true;
    });
    await Promise.race([entered, write]);
    expect(acknowledged).toBe(false);
    release!();
    await write;
    expect(acknowledged).toBe(true);
  } finally {
    release?.();
    engine.close();
  }
});

test('Node and WASM migrate the same legacy SQLite bytes with identical composition data', async () => {
  const node = new NativeSqlite(':memory:');
  let engine: BrowserSqliteEngine | undefined;
  try {
    migrateSqlite(
      {
        exec: (sql) => {
          node.exec(sql);
        },
        all: <T>(sql: string, values: unknown[] = []) => node.prepare(sql).all(...values) as T[],
        run: (sql, values) => {
          node.prepare(sql).run(...values);
        },
        transaction: (work) => {
          node.transaction(work)();
        },
      },
      migrations.slice(0, 5),
      'UTC',
    );
    node
      .prepare('INSERT INTO brew_configs(name,enabled,schedule_cron,sections_json) VALUES(?,?,?,?)')
      .run('Weekend', 1, '0 7 * * 6', '[]');
    engine = new BrowserSqliteEngine(
      sqlite3,
      BrowserSqliteEngine.memory(sqlite3, node.serialize()),
    );
    await engine.migrate(migrations, Intl.DateTimeFormat().resolvedOptions().timeZone);
    migrateDatabase(node);
    const transferred = new NativeSqlite(Buffer.from(engine.image()));
    try {
      expect(transferred.prepare('SELECT * FROM brew_configs').all()).toEqual(
        node.prepare('SELECT * FROM brew_configs').all(),
      );
      expect(transferred.prepare('SELECT name FROM __brew_migrations ORDER BY name').all()).toEqual(
        node.prepare('SELECT name FROM __brew_migrations ORDER BY name').all(),
      );
      expect(transferred.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(transferred.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      transferred.close();
    }
    await engine.migrate(migrations, 'UTC');
    expect(
      (await engine.execute([{ sql: 'SELECT count(*) FROM __brew_migrations' }]))[0]!.rows,
    ).toEqual([[22]]);
  } finally {
    engine?.close();
    node.close();
  }
});

test('failed migration data and DDL roll back without advancing the durable migration ledger', async () => {
  let durable!: Uint8Array<ArrayBuffer>;
  const engine = memory(async (image) => {
    durable = image.slice();
  });
  try {
    await engine.migrate(migrations, 'UTC');
    await expect(
      engine.migrate(
        [
          ...migrations,
          {
            name: '0023_bad.sql',
            sql: 'CREATE TABLE incomplete(x); INSERT INTO missing VALUES(1);',
          },
        ],
        'UTC',
      ),
    ).rejects.toThrow();
    const persisted = new NativeSqlite(Buffer.from(durable));
    try {
      expect(
        persisted.prepare("SELECT name FROM sqlite_master WHERE name='incomplete'").get(),
      ).toBeUndefined();
      expect(
        persisted.prepare("SELECT name FROM __brew_migrations WHERE name='0023_bad.sql'").get(),
      ).toBeUndefined();
    } finally {
      persisted.close();
    }
  } finally {
    engine.close();
  }
});

test('explicit multi-query transactions roll back without exposing a partially updated database', async () => {
  const engine = memory();
  try {
    await engine.migrate(migrations, 'UTC');
    engine.begin();
    await engine.execute([feed]);
    await engine.execute([article]);
    expect(() => engine.image()).toThrow('unfinished transaction');
    engine.rollback();
    expect((await engine.execute([{ sql: 'SELECT count(*) FROM feeds' }]))[0]!.rows).toEqual([[0]]);
  } finally {
    engine.close();
  }
});

test('raw SQL cannot bypass transaction or database ownership and never silently drops extra statements', async () => {
  const engine = memory();
  try {
    await engine.migrate(migrations, 'UTC');
    for (const sql of [
      'COMMIT',
      'END',
      'ROLLBACK',
      'BEGIN',
      'SAVEPOINT stray',
      'RELEASE stray',
      "ATTACH DATABASE ':memory:' AS stray",
      'DETACH DATABASE main',
    ])
      await expect(engine.execute([{ sql }])).rejects.toThrow();
    await expect(
      engine.execute([
        { sql: "INSERT INTO tags(name) VALUES('first'); INSERT INTO tags(name) VALUES('lost')" },
      ]),
    ).rejects.toThrow('one SQL statement');
    await expect(engine.execute([{ sql: 'SELECT 1\0; SELECT 2' }])).rejects.toThrow('NUL');
    expect(
      (await engine.execute([{ sql: "SELECT ';' AS value; -- trailing comment" }]))[0]!.rows,
    ).toEqual([[';']]);
    expect((await engine.execute([{ sql: 'SELECT count(*) FROM tags' }]))[0]!.rows).toEqual([[0]]);
    await engine.execute([feed]);
  } finally {
    engine.close();
  }
});

test('SQLite implicit rollback preserves the original error and requires rollback before reusing an explicit transaction', async () => {
  const engine = memory();
  try {
    await engine.migrate(migrations, 'UTC');
    await engine.execute([feed]);
    await expect(
      engine.execute([
        {
          sql: "INSERT OR ROLLBACK INTO feeds(id,title,url) VALUES(1,'duplicate','https://duplicate.test')",
        },
      ]),
    ).rejects.toThrow(/UNIQUE/);
    engine.begin();
    await expect(
      engine.execute([
        {
          sql: "INSERT OR ROLLBACK INTO feeds(id,title,url) VALUES(1,'duplicate','https://duplicate.test')",
        },
      ]),
    ).rejects.toThrow(/UNIQUE/);
    await expect(engine.execute([{ sql: 'SELECT 1' }])).rejects.toThrow('already rolled back');
    await expect(engine.commit()).rejects.toThrow('already rolled back');
    engine.rollback();
    expect((await engine.execute([{ sql: 'SELECT count(*) FROM feeds' }]))[0]!.rows).toEqual([[1]]);
  } finally {
    engine.close();
  }
});

test('archive replacement persists the complete library and fences the old WASM service scope until reopen', async () => {
  let durable!: Uint8Array<ArrayBuffer>;
  const source = memory();
  const target = memory(async (image) => {
    durable = image.slice();
  });
  let reopened: BrowserSqliteEngine | undefined;
  try {
    await source.migrate(migrations, 'UTC');
    await source.execute([feed, article]);
    await target.migrate(migrations, 'UTC');
    await target.execute([{ sql: "INSERT INTO tags(name,color) VALUES('Old target','#123456')" }]);
    const rows = source.archiveRows();
    await target.replaceArchive(rows);
    await expect(target.execute([{ sql: 'SELECT title FROM articles' }])).rejects.toThrow(/Reopen/);
    await expect(target.execute([{ sql: "UPDATE articles SET title='stale'" }])).rejects.toThrow(
      /Reopen/,
    );
    expect(() => target.image()).toThrow(/Reopen/);
    expect(() => target.archiveRows()).toThrow(/Reopen/);
    reopened = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3, durable));
    await reopened.migrate(migrations, 'UTC');
    expect(reopened.archiveRows()).toEqual(rows);
    expect(
      (
        await reopened.execute([
          { sql: "SELECT rowid FROM articles_fts WHERE articles_fts MATCH 'cafe'" },
        ])
      )[0]!.rows,
    ).toEqual([[1]]);
  } finally {
    source.close();
    target.close();
    reopened?.close();
  }
});

test('failed archive persistence keeps the old acknowledged library and permits a later retry', async () => {
  let durable!: Uint8Array<ArrayBuffer>;
  let fail = false;
  const source = memory();
  const target = memory(async (image) => {
    if (fail) throw new DOMException('Quota exceeded', 'QuotaExceededError');
    durable = image.slice();
  });
  try {
    await source.migrate(migrations, 'UTC');
    await source.execute([feed, article]);
    await target.migrate(migrations, 'UTC');
    await target.execute([{ sql: "INSERT INTO tags(name,color) VALUES('Keep me','#123456')" }]);
    const before = target.archiveRows();
    const image = durable.slice();
    fail = true;
    await expect(target.replaceArchive(source.archiveRows())).rejects.toThrow('Quota exceeded');
    expect(target.archiveRows()).toEqual(before);
    expect(Buffer.compare(durable, image)).toBe(0);
    fail = false;
    await target.execute([{ sql: "UPDATE tags SET name='Still writable'" }]);
    await target.replaceArchive(source.archiveRows());
    await expect(target.execute([{ sql: 'SELECT title FROM articles' }])).rejects.toThrow(/Reopen/);
  } finally {
    source.close();
    target.close();
  }
});

test('a late archive constraint failure rolls back data, search and identity without invalidating current services', async () => {
  const source = memory();
  const target = memory();
  try {
    await source.migrate(migrations, 'UTC');
    await source.execute([feed, article]);
    await target.migrate(migrations, 'UTC');
    await target.execute([feed, article]);
    const before = target.archiveRows();
    const rows = source.archiveRows();
    rows.tables
      .find((table) => table.name === 'settings')!
      .rows.push(['duplicate', 'one'], ['duplicate', 'two']);
    await expect(target.replaceArchive(rows)).rejects.toThrow(/UNIQUE/);
    expect(target.archiveRows()).toEqual(before);
    expect(
      (
        await target.execute([
          { sql: "SELECT rowid FROM articles_fts WHERE articles_fts MATCH 'cafe'" },
        ])
      )[0]!.rows,
    ).toEqual([[1]]);
  } finally {
    source.close();
    target.close();
  }
});

test('replacement rejects control tables and invalid row shapes before touching the library', async () => {
  const engine = memory();
  try {
    await engine.migrate(migrations, 'UTC');
    await engine.execute([feed, article]);
    const before = engine.archiveRows();
    const rows = engine.archiveRows();
    rows.tables.push({
      name: '__brew_library_identity',
      columns: ['id', 'epoch'],
      rows: [[1, '0'.repeat(32)]],
    });
    await expect(engine.replaceArchive(rows)).rejects.toThrow(/schema/);
    const invalid = engine.archiveRows();
    invalid.tables.find((table) => table.name === 'articles')!.rows[0]!.push('extra column');
    await expect(engine.replaceArchive(invalid)).rejects.toThrow(/value/);
    expect(engine.archiveRows()).toEqual(before);
  } finally {
    engine.close();
  }
});

test('WASM inspects the full client-state format but refuses replacement before its complete owner workflow is enabled', async () => {
  const engine = memory();
  try {
    await engine.migrate(migrations, 'UTC');
    await engine.execute([feed, article]);
    const before = engine.archiveRows(),
      codec = new WasmArchives(sqlite3, migrations, 'UTC');
    const clientFile = await codec.create(before, {
      source: 'node',
      createdAt: new Date().toISOString(),
      clientState: { version: 1, entries: [['local', 'brew:saved-searches', '[]']] },
    });
    const inspected = await codec.inspect(clientFile);
    expect(inspected.manifest.clientState?.entries[0]![2]).toBe('[]');
    await expect(
      engine.archiveOperation({
        kind: 'review',
        rows: inspected.rows,
        manifest: inspected.manifest,
      }),
    ).rejects.toMatchObject({ status: 501 });
    expect(engine.archiveRows()).toEqual(before);
  } finally {
    engine.close();
  }
});

test('browser transfer persists its receipt and previous library atomically, survives reopen, and rolls back a failed quota acknowledgement', async () => {
  let durable!: Uint8Array<ArrayBuffer>;
  let fail = false;
  const save = async (image: Uint8Array<ArrayBuffer>) => {
    if (fail) throw new DOMException('Quota exceeded', 'QuotaExceededError');
    durable = image.slice();
  };
  const source = memory(),
    target = memory(save);
  let reopened: BrowserSqliteEngine | undefined;
  try {
    await source.migrate(migrations, 'UTC');
    await source.execute([feed, article]);
    await target.migrate(migrations, 'UTC');
    await target.execute([{ sql: "INSERT INTO tags(name,color) VALUES('Keep me','#123456')" }]);
    const before = target.archiveRows(),
      epoch = target.archiveScope().epoch;
    const codec = new WasmArchives(sqlite3, migrations, 'UTC');
    const incoming = await codec.inspect(
      await codec.create(source.archiveRows(), {
        source: 'node',
        createdAt: new Date().toISOString(),
        preferences: { theme: 'dark' },
      }),
    );
    const review = (await target.archiveOperation({
      kind: 'review',
      rows: incoming.rows,
      manifest: incoming.manifest,
      preferences: { theme: 'light' },
    })) as ArchiveReview;
    expect(target.archiveRows()).toEqual(before);
    const acknowledged = durable.slice();
    fail = true;
    await expect(
      target.archiveOperation({ kind: 'confirm', id: review.id, confirmed: true }),
    ).rejects.toThrow('Quota exceeded');
    expect(target.archiveRows()).toEqual(before);
    expect(target.archiveScope().epoch).toBe(epoch);
    expect(Buffer.compare(durable, acknowledged)).toBe(0);
    expect(await target.archiveOperation({ kind: 'status', id: review.id })).toBeNull();
    fail = false;
    const receipt = (await target.archiveOperation({
      kind: 'confirm',
      id: review.id,
      confirmed: true,
    })) as ArchiveReceipt;
    expect(receipt).toMatchObject({
      status: 'complete',
      canUndo: true,
      preferences: { theme: 'dark' },
    });
    await expect(target.execute([{ sql: 'SELECT title FROM articles' }])).rejects.toThrow(/Reopen/);
    reopened = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3, durable), save);
    await reopened.migrate(migrations, 'UTC');
    expect(await reopened.archiveOperation({ kind: 'recent' })).toEqual(receipt);
    expect(
      await reopened.archiveOperation({ kind: 'confirm', id: review.id, confirmed: true }),
    ).toEqual(receipt);
    const previous = await reopened.archiveOperation({ kind: 'previous', id: review.id });
    expect(previous).toEqual({ rows: before, preferences: { theme: 'light' } });
    fail = true;
    const imported = durable.slice();
    await expect(reopened.archiveOperation({ kind: 'undo', id: review.id })).rejects.toThrow(
      'Quota exceeded',
    );
    expect(Buffer.compare(durable, imported)).toBe(0);
    expect(await reopened.archiveOperation({ kind: 'status', id: review.id })).toEqual(receipt);
    fail = false;
    expect(await reopened.archiveOperation({ kind: 'undo', id: review.id })).toMatchObject({
      status: 'undone',
      preferences: { theme: 'light' },
    });
    await expect(reopened.execute([{ sql: 'SELECT name FROM tags' }])).rejects.toThrow(/Reopen/);
    reopened.archiveScope(true);
    expect(reopened.archiveRows()).toEqual(before);
    expect(
      (await reopened.execute([{ sql: 'SELECT count(*) FROM articles_fts' }]))[0]!.rows,
    ).toEqual([[0]]);
  } finally {
    source.close();
    target.close();
    reopened?.close();
  }
});

test('WASM commits browser-state progress with its image, reopens pending application and conditionally undoes exact state', async () => {
  let durable!: Uint8Array<ArrayBuffer>,
    fail = false;
  let engine = memory(async (image) => {
    if (fail) throw new DOMException('Quota exceeded', 'QuotaExceededError');
    durable = image.slice();
  });
  const port: ClientStatePort = {
    begin: (id, metadata) =>
      engine.clientStateOperation({ kind: 'begin', id, metadata }) as ReturnType<
        ClientStatePort['begin']
      >,
    put: (id, start, pieces) =>
      engine.clientStateOperation({ kind: 'put', id, start, pieces }) as ReturnType<
        ClientStatePort['put']
      >,
    status: (id) =>
      engine.clientStateOperation({ kind: 'status', id }) as ReturnType<ClientStatePort['status']>,
    page: (id, start, limit) =>
      engine.clientStateOperation({ kind: 'page', id, start, limit }) as ReturnType<
        ClientStatePort['page']
      >,
  };
  const nonce = () => crypto.randomUUID().replaceAll('-', '');
  try {
    await engine.migrate(migrations, 'UTC');
    await engine.execute([feed, article]);
    const rows = engine.archiveRows(),
      state = {
        version: 1 as const,
        entries: [['local', 'brew:theme', 'dark']] as ['local', string, string][],
      },
      before = {
        version: 1 as const,
        entries: [
          ['local', 'brew:theme', 'light'],
          ['session', 'brew:saved-search-undo', '{"search":"recover"}'],
        ] as ['local' | 'session', string, string][],
      };
    const incoming = await stageClientState(port, nonce(), state),
      beforeRef = await stageClientState(port, nonce(), before, true),
      codec = new WasmArchives(sqlite3, migrations, 'UTC');
    const inspected = await codec.inspect(
      await codec.create(rows, {
        source: 'node',
        createdAt: new Date().toISOString(),
        clientState: state,
      }),
    );
    const { clientState: omitted, ...descriptor } = inspected.manifest;
    void omitted;
    const review = (await engine.archiveOperation({
      kind: 'review',
      rows,
      manifest: descriptor,
      client: { protocol: 1, incoming },
    })) as ArchiveReview;
    await engine.archiveOperation({
      kind: 'confirm',
      id: review.id,
      confirmed: true,
      client: { before: beforeRef },
    });
    engine.close();
    engine = new BrowserSqliteEngine(
      sqlite3,
      BrowserSqliteEngine.memory(sqlite3, durable),
      async (image) => {
        if (fail) throw new DOMException('Quota exceeded', 'QuotaExceededError');
        durable = image.slice();
      },
    );
    await engine.migrate(migrations, 'UTC');
    expect(
      ((await engine.archiveOperation({ kind: 'recent' })) as ArchiveReceipt).clientState?.pending,
    ).toBe(true);
    const applied = await stageClientState(port, nonce(), state, true),
      checkpoint = durable.slice();
    fail = true;
    await expect(
      engine.archiveOperation({ kind: 'acknowledge', id: review.id, applied }),
    ).rejects.toThrow(/Quota/);
    fail = false;
    expect(Buffer.compare(durable, checkpoint)).toBe(0);
    expect(
      ((await engine.archiveOperation({ kind: 'recent' })) as ArchiveReceipt).clientState?.pending,
    ).toBe(true);
    expect(
      (
        (await engine.archiveOperation({
          kind: 'acknowledge',
          id: review.id,
          applied,
        })) as ArchiveReceipt
      ).clientState?.pending,
    ).toBe(false);
    const changed = await stageClientState(
      port,
      nonce(),
      { version: 1, entries: [['local', 'brew:theme', 'changed']] },
      true,
    );
    await expect(
      engine.archiveOperation({ kind: 'undo', id: review.id, currentClientState: changed }),
    ).rejects.toMatchObject({ status: 409 });
    const undone = (await engine.archiveOperation({
      kind: 'undo',
      id: review.id,
      currentClientState: applied,
    })) as ArchiveReceipt;
    expect(undone.clientState).toMatchObject({ ref: beforeRef, pending: true });
    expect(await readClientState(port, beforeRef, true)).toEqual(before);
    const restored = await stageClientState(port, nonce(), before, true);
    expect(
      (
        (await engine.archiveOperation({
          kind: 'acknowledge',
          id: review.id,
          applied: restored,
        })) as ArchiveReceipt
      ).clientState?.pending,
    ).toBe(false);
  } finally {
    engine.close();
  }
});

test('WASM durably cancels a pre-acknowledgement Undo proof without rolling back newer personal rows', async () => {
  let durable!: Uint8Array<ArrayBuffer>,
    fail = false;
  let engine = memory(async (image) => {
    if (fail) throw new DOMException('Quota exceeded', 'QuotaExceededError');
    durable = image.slice();
  });
  const port: ClientStatePort = {
    begin: (id, metadata) =>
      engine.clientStateOperation({ kind: 'begin', id, metadata }) as ReturnType<
        ClientStatePort['begin']
      >,
    put: (id, start, pieces) =>
      engine.clientStateOperation({ kind: 'put', id, start, pieces }) as ReturnType<
        ClientStatePort['put']
      >,
    status: (id) =>
      engine.clientStateOperation({ kind: 'status', id }) as ReturnType<ClientStatePort['status']>,
    page: (id, start, limit) =>
      engine.clientStateOperation({ kind: 'page', id, start, limit }) as ReturnType<
        ClientStatePort['page']
      >,
  };
  const nonce = () => crypto.randomUUID().replaceAll('-', '');
  const state = {
    version: 1 as const,
    entries: [['local', 'brew:theme', 'dark']] as ['local', string, string][],
  };
  const before = {
    version: 1 as const,
    entries: [
      ['local', 'brew:theme', 'light'],
      ['session', 'brew:saved-search-undo', 'before'],
    ] as ['local' | 'session', string, string][],
  };
  try {
    await engine.migrate(migrations, 'UTC');
    await engine.execute([feed, article]);
    const codec = new WasmArchives(sqlite3, migrations, 'UTC');
    const imported = await codec.inspect(
      await codec.create(engine.archiveRows(), {
        source: 'node',
        createdAt: new Date().toISOString(),
        clientState: state,
      }),
    );
    const { clientState: omitted, ...descriptor } = imported.manifest;
    void omitted;
    const incoming = await stageClientState(port, nonce(), state),
      beforeRef = await stageClientState(port, nonce(), before, true);
    const review = (await engine.archiveOperation({
      kind: 'review',
      rows: imported.rows,
      manifest: descriptor,
      client: { protocol: 1, incoming },
    })) as ArchiveReview;
    await engine.archiveOperation({
      kind: 'confirm',
      id: review.id,
      confirmed: true,
      client: { before: beforeRef },
    });
    await expect(
      engine.execute([{ sql: "UPDATE articles SET title='Newer write' WHERE id=1" }]),
    ).rejects.toThrow(/Reopen/);
    engine.close();
    engine = new BrowserSqliteEngine(
      sqlite3,
      BrowserSqliteEngine.memory(sqlite3, durable),
      async (image) => {
        if (fail) throw new DOMException('Quota exceeded', 'QuotaExceededError');
        durable = image.slice();
      },
    );
    await engine.migrate(migrations, 'UTC');
    const proof = await stageClientState(port, nonce(), before, true);
    await engine.execute([{ sql: "UPDATE articles SET title='Newer write' WHERE id=1" }]);
    await expect(
      engine.archiveOperation({ kind: 'undo', id: review.id, currentClientState: proof }),
    ).rejects.toMatchObject({ status: 409 });
    const checkpoint = durable.slice();
    fail = true;
    await expect(
      engine.archiveOperation({ kind: 'cancel', id: review.id, currentClientState: proof }),
    ).rejects.toThrow(/Quota/);
    fail = false;
    expect(Buffer.compare(durable, checkpoint)).toBe(0);
    expect(await readClientState(port, proof, true)).toEqual(before);
    await engine.archiveOperation({ kind: 'cancel', id: review.id, currentClientState: proof });
    engine.close();
    engine = new BrowserSqliteEngine(
      sqlite3,
      BrowserSqliteEngine.memory(sqlite3, durable),
      async (image) => {
        durable = image.slice();
      },
    );
    await engine.migrate(migrations, 'UTC');
    await expect(stageClientState(port, proof, before, true)).rejects.toMatchObject({
      status: 409,
    });
    expect(
      (
        (await engine.archiveOperation({
          kind: 'confirm',
          id: review.id,
          confirmed: true,
          client: { before: beforeRef },
        })) as ArchiveReceipt
      ).clientState?.pending,
    ).toBe(true);
    const applied = await stageClientState(port, nonce(), state, true);
    expect(
      (
        (await engine.archiveOperation({
          kind: 'acknowledge',
          id: review.id,
          applied,
        })) as ArchiveReceipt
      ).clientState?.pending,
    ).toBe(false);
    expect(
      (await engine.execute([{ sql: 'SELECT title FROM articles WHERE id=1' }]))[0]!.rows,
    ).toEqual([['Newer write']]);
    expect(await readClientState(port, beforeRef, true)).toEqual(before);
  } finally {
    engine.close();
  }
});

test('WASM persists explicit repair and manual recovery atomically, retains nonces across reopen and never replaces current SQL', async () => {
  let durable!: Uint8Array<ArrayBuffer>,
    fail = false;
  const save = async (image: Uint8Array<ArrayBuffer>) => {
    if (fail) throw new DOMException('Quota exceeded', 'QuotaExceededError');
    durable = image.slice();
  };
  let engine = memory(save);
  const nonce = () => crypto.randomUUID().replaceAll('-', '');
  const port: ClientStatePort = {
    begin: (id, metadata) =>
      engine.clientStateOperation({ kind: 'begin', id, metadata }) as ReturnType<
        ClientStatePort['begin']
      >,
    put: (id, start, pieces) =>
      engine.clientStateOperation({ kind: 'put', id, start, pieces }) as ReturnType<
        ClientStatePort['put']
      >,
    status: (id) =>
      engine.clientStateOperation({ kind: 'status', id }) as ReturnType<ClientStatePort['status']>,
    page: (id, start, limit) =>
      engine.clientStateOperation({ kind: 'page', id, start, limit }) as ReturnType<
        ClientStatePort['page']
      >,
  };
  const reopen = async () => {
    engine.close();
    engine = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3, durable), save);
    await engine.migrate(migrations, 'UTC');
  };
  try {
    await engine.migrate(migrations, 'UTC');
    await engine.execute([feed, article]);
    const rows = engine.archiveRows(),
      codec = new WasmArchives(sqlite3, migrations, 'UTC');
    const state = {
      version: 1 as const,
      entries: [['local', 'brew:theme', 'dark']] as ['local', string, string][],
    };
    const before = {
      version: 1 as const,
      entries: [
        ['local', 'brew:theme', 'light'],
        ['session', 'brew:saved-search-undo', 'original'],
      ] as ['local' | 'session', string, string][],
    };
    const incoming = await stageClientState(port, nonce(), state),
      beforeRef = await stageClientState(port, nonce(), before, true);
    const inspected = await codec.inspect(
      await codec.create(rows, {
        source: 'node',
        createdAt: new Date().toISOString(),
        clientState: state,
      }),
    );
    const { clientState: ignored, ...descriptor } = inspected.manifest;
    void ignored;
    const review = async () =>
      engine.archiveOperation({
        kind: 'review',
        rows,
        manifest: descriptor,
        client: { protocol: 1, incoming },
      }) as Promise<ArchiveReview>;
    const old = await review(),
      repair = nonce(),
      epoch = engine.archiveScope(true).epoch,
      checkpoint = durable.slice();
    fail = true;
    await expect(engine.archiveOperation({ kind: 'repair', id: repair, epoch })).rejects.toThrow(
      /Quota/,
    );
    expect(Buffer.compare(durable, checkpoint)).toBe(0);
    fail = false;
    await reopen();
    expect(await engine.archiveOperation({ kind: 'status', id: old.id })).toBeNull();
    await engine.archiveOperation({ kind: 'repair', id: repair, epoch });
    await expect(
      engine.archiveOperation({
        kind: 'confirm',
        id: old.id,
        confirmed: true,
        client: { before: beforeRef },
      }),
    ).rejects.toMatchObject({ status: 404 });
    const fresh = await review();
    await engine.archiveOperation({ kind: 'repair', id: repair, epoch });
    expect(await engine.archiveOperation({ kind: 'status', id: fresh.id })).toBeNull();
    const pending = (await engine.archiveOperation({
      kind: 'confirm',
      id: fresh.id,
      confirmed: true,
      client: { before: beforeRef },
    })) as ArchiveReceipt;
    await reopen();
    const expected = { epoch: pending.clientState!.epoch, status: pending.status };
    const imported = durable.slice();
    fail = true;
    await expect(
      engine.archiveOperation({ kind: 'recover', id: fresh.id, expected }),
    ).rejects.toThrow(/Quota/);
    expect(Buffer.compare(durable, imported)).toBe(0);
    fail = false;
    await reopen();
    expect(
      ((await engine.archiveOperation({ kind: 'status', id: fresh.id })) as ArchiveReceipt)
        .clientState?.recoveryOnly,
    ).toBeUndefined();
    expect(
      await engine.archiveOperation({ kind: 'recover', id: fresh.id, expected }),
    ).toMatchObject({ canUndo: false, clientState: { pending: true, recoveryOnly: true } });
    const applied = await stageClientState(port, nonce(), state, true);
    expect(
      await engine.archiveOperation({ kind: 'acknowledge', id: fresh.id, applied }),
    ).toMatchObject({ canUndo: false, clientState: { pending: false, recoveryOnly: true } });
    await expect(
      engine.archiveOperation({ kind: 'undo', id: fresh.id, currentClientState: applied }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await readClientState(port, beforeRef, true)).toEqual(before);
    expect((await engine.execute([{ sql: 'SELECT title FROM articles' }]))[0]!.rows).toEqual([
      ['Café typography'],
    ]);
    await expect(
      engine.archiveOperation({ kind: 'repair', id: repair, epoch }),
    ).rejects.toMatchObject({ status: 409 });
  } finally {
    engine.close();
  }
});
test('browser transfer errors retain confirmation and conflict status across the worker boundary', () => {
  const error = fromWire(wireError(new ArchiveError(428, 'Review first.')));
  expect(error).toBeInstanceOf(ArchiveError);
  expect(error).toMatchObject({ status: 428, message: 'Review first.' });
});
