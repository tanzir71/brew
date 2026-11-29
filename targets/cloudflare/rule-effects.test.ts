import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { D1Database } from '@cloudflare/workers-types';
import { CloudflareStorage } from './src/storage.js';
import { CloudflareQueryBudget } from './src/query-budget.js';
import { NodeIngestJobs } from '../node/src/ports/ingest-jobs.js';
import { CloudflareRuleStorage } from './src/rule-storage.js';
import { NodeRuleStorage } from '../node/src/ports/rule-storage.js';
import { openDatabase } from '../node/src/db/database.js';
import { nodeRegex } from '../node/src/ports/runtime.js';
import { AsyncRulesService } from '../../packages/core/src/async-rules-service.js';
import type { AsyncRuleStoragePort } from '../../packages/core/src/ports.js';
import type { RuleAction } from '../../packages/core/src/types/rules.js';
import {
  IngestProcessingService,
  IngestLeaseLost,
} from '../../packages/core/src/ingest-processing.js';
import { CloudflareIngestJobs } from './src/ingest-jobs.js';
import { CloudflareIngestStorage } from './src/ingest-storage.js';
import { CloudflareNewsletterStorage } from './src/newsletter-storage.js';
import { NodeIngestStorage } from '../node/src/ports/ingest-storage.js';
import { NodeNewsletterStorage } from '../node/src/ports/newsletter-storage.js';
import type { IngestCandidate } from '../../packages/core/src/ports.js';
import { randomUUID } from 'node:crypto';

const runtime = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("rule effects fixture"); } };',
  compatibilityDate: '2026-07-01',
  d1Databases: ['DB'],
});
let database: D1Database;
let storage: CloudflareStorage;
let node: ReturnType<typeof openDatabase>;
const now = Date.parse('2026-11-27T12:00:00Z');
const clock = { now: () => new Date(now), monotonic: () => 0 };
const unavailableNetwork = {
  fetch: (() => {
    throw new Error('Unexpected network');
  }) as typeof fetch,
};
const unavailableNotifications = {
  notify: () => {
    throw new Error('Unexpected notification');
  },
};

beforeAll(async () => {
  database = (await runtime.getD1Database('DB')) as unknown as D1Database;
  const directory = new URL('../../packages/db/migrations/', import.meta.url);
  for (const name of (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort()) {
    await database.batch(
      unstable_splitSqlQuery(await readFile(new URL(name, directory), 'utf8')).map((sql) =>
        database.prepare(sql),
      ),
    );
  }
}, 30_000);
beforeEach(async () => {
  storage = new CloudflareStorage(database);
  await storage.batch(
    [
      'DROP TRIGGER IF EXISTS tag_failure',
      'DROP TRIGGER IF EXISTS remove_failure',
      'DROP TRIGGER IF EXISTS log_failure',
      'DROP TRIGGER IF EXISTS field_failure',
      'DROP TRIGGER IF EXISTS job_failure',
      'DELETE FROM feeds',
      'DELETE FROM rules',
      'DELETE FROM tags',
      'DELETE FROM settings',
      'DELETE FROM brew_configs WHERE id IN (10,20)',
      "DELETE FROM sqlite_sequence WHERE name IN ('articles','tags','rules','ingest_jobs')",
    ].map((sql) => storage.statement(sql)),
  );
  node = openDatabase(':memory:');
  await both("INSERT INTO feeds(id,url,title) VALUES(1,'https://feed.test/rss','Feed')");
  await both(
    `INSERT INTO articles(id,feed_id,guid,hash,url,title,published_at)
    VALUES(1,1,'one','one','https://feed.test/one','Story',?)`,
    [now],
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  node.close();
});
afterAll(() => runtime.dispose());
async function both(sql: string, values: (string | number)[] = []) {
  node.sqlite.prepare(sql).run(...values);
  await storage.run(sql, values);
}
async function rule(actions: RuleAction[]) {
  await both(
    `INSERT INTO rules(id,name,position,enabled,match_type,scope_json,conditions_json,actions_json,stop_processing)
    VALUES(1,'Effects',0,1,'all','{}','[]',?,0)`,
    [JSON.stringify(actions)],
  );
}
function engine(adapter: AsyncRuleStoragePort) {
  return new AsyncRulesService(
    adapter,
    nodeRegex,
    unavailableNetwork,
    unavailableNotifications,
    clock,
  );
}
const tagsSql =
  'SELECT t.name FROM article_tags at JOIN tags t ON t.id=at.tag_id WHERE at.article_id=1 ORDER BY t.name';
const fieldsSql =
  'SELECT starred_at,read_at,hidden,highlight_color,featured_in_brew,excluded_from_brew FROM articles WHERE id=1';
const logsSql = 'SELECT rule_id,article_id,actions_taken_json FROM rule_logs ORDER BY id';
async function parity() {
  for (const sql of [
    tagsSql,
    fieldsSql,
    logsSql,
    'SELECT article_id,brew_config_id FROM article_brew_features ORDER BY article_id,brew_config_id',
  ])
    expect(await storage.all(sql)).toEqual(node.sqlite.prepare(sql).all());
}
it('persists ordered per-Brew features and captured destinations identically on Node and native D1', async () => {
  await both("INSERT INTO brew_configs(id,name) VALUES(10,'Morning'),(20,'Weekend')");
  await rule([
    { type: 'highlight', color: '#6e9278' },
    { type: 'feature_in_brew', brewConfigId: 10 },
    { type: 'feature_in_brew', brewConfigId: 20 },
    { type: 'exclude_from_brew' },
    { type: 'feature_in_brew', brewConfigId: 20 },
  ]);
  await engine(new NodeRuleStorage(node)).evaluateArticle(1);
  await engine(new CloudflareRuleStorage(storage)).evaluateArticle(1);
  await parity();
  expect(await storage.all('SELECT brew_config_id AS id FROM article_brew_features')).toEqual([
    { id: 20 },
  ]);
  const { SqlBrewStorage } = await import('../../packages/db/src/sql-brew-storage.js');
  const brews = new SqlBrewStorage(storage);
  const query = { onlyUnread: false, starred: false, featured: true, sort: 'newest' as const };
  expect(await brews.compositionItems({ ...query, brewConfigId: 10 })).toEqual([]);
  expect(
    (await brews.compositionItems({ ...query, brewConfigId: 20 })).map((item) => item.id),
  ).toEqual([1]);
  const { SqlArticles } = await import('../../packages/db/src/sql-article-service.js');
  const article = await new SqlArticles(storage).get(1);
  const { SqlReader } = await import('../../packages/db/src/sql-reader-service.js');
  expect((await new SqlReader(storage).articles({ view: 'all' })).items[0]!.highlightedBy).toEqual({
    id: 1,
    name: 'Effects',
  });
  expect(article?.highlightedBy).toEqual({
    id: 1,
    name: 'Effects',
    featuredBrews: [{ id: 20, name: 'Weekend' }],
  });
});
it('leaves missing destinations visible as failures and rolls back target rows with a rejected receipt on D1', async () => {
  await both("INSERT INTO brew_configs(id,name) VALUES(10,'Morning')");
  await rule([{ type: 'star' }, { type: 'feature_in_brew', brewConfigId: 20 }]);
  await engine(new NodeRuleStorage(node)).evaluateArticle(1);
  await engine(new CloudflareRuleStorage(storage)).evaluateArticle(1);
  await parity();
  expect(
    JSON.parse(
      (await storage.first<{ actions: string }>(
        'SELECT actions_taken_json AS actions FROM rule_logs',
      ))!.actions,
    ),
  ).toMatchObject([
    { ok: true },
    { ok: false, error: expect.stringContaining('no longer available') },
  ]);
  await both(
    'UPDATE rules SET actions_json=\'[{"type":"highlight","color":"#6e9278"},{"type":"feature_in_brew","brewConfigId":10}]\' WHERE id=1',
  );
  await both(
    "CREATE TRIGGER log_failure BEFORE INSERT ON rule_logs BEGIN SELECT RAISE(ABORT,'receipt failed'); END",
  );
  await expect(engine(new NodeRuleStorage(node)).evaluateArticle(1)).rejects.toThrow(
    'receipt failed',
  );
  await expect(engine(new CloudflareRuleStorage(storage)).evaluateArticle(1)).rejects.toThrow();
  await parity();
  expect(await storage.all('SELECT * FROM article_brew_features')).toEqual([]);
  expect(
    (await storage.first<{ color: string | null }>(
      'SELECT highlight_color AS color FROM articles WHERE id=1',
    ))!.color,
  ).toBeNull();
});
function legacy(adapter: NodeRuleStorage): AsyncRuleStoragePort {
  return new Proxy(adapter, {
    get(target, key) {
      if (key === 'applyTagActions' || key === 'commitRule') return undefined;
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

it('uses one ordered tag batch and one field/log batch, matching the individual Node path', async () => {
  const actions: RuleAction[] = Array.from({ length: 24 }, (_, index) => ({
    type: 'add_tag',
    tag: `Tag ${index}`,
  }));
  actions.push(
    { type: 'add_tag', tag: 'Tag 0' },
    { type: 'remove_tag', tag: 'Tag 0' },
    { type: 'add_tag', tag: 'Tag 0' },
    { type: 'remove_tag', tag: 'Tag 1' },
    { type: 'remove_tag', tag: 'Absent' },
    { type: 'star' },
    { type: 'mark_read' },
    { type: 'hide' },
    { type: 'highlight', color: '#123456' },
    { type: 'feature_in_brew' },
    { type: 'exclude_from_brew' },
  );
  await rule(actions);
  expect(await engine(legacy(new NodeRuleStorage(node))).evaluateArticle(1)).toBe(1);
  const calls = vi.spyOn(storage, 'batch');
  expect(await engine(new CloudflareRuleStorage(storage)).evaluateArticles([1])).toBe(1);
  expect(calls).toHaveBeenCalledTimes(2);
  calls.mockRestore();
  await parity();
  expect(await storage.first(fieldsSql)).toEqual({
    starred_at: now,
    read_at: now,
    hidden: 1,
    highlight_color: '#123456',
    featured_in_brew: 0,
    excluded_from_brew: 1,
  });
  expect(await storage.first("SELECT value FROM settings WHERE key='library_revision'")).toEqual({
    value: '2',
  });
});

it('flushes tags before real HTTP and notification effects while preserving deferred fields and actual failures', async () => {
  let readState: () => Promise<unknown>;
  const observations: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    observations.push({
      payload: JSON.parse(Buffer.concat(chunks).toString()),
      state: await readState(),
    });
    response.writeHead(request.url === '/fail' ? 503 : 204);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected local HTTP port');
    await rule([
      { type: 'star' },
      { type: 'add_tag', tag: 'Before' },
      { type: 'webhook', url: `http://127.0.0.1:${address.port}/ok` },
      { type: 'remove_tag', tag: 'Before' },
      { type: 'add_tag', tag: 'During' },
      { type: 'notify' },
      { type: 'webhook', url: `http://127.0.0.1:${address.port}/fail` },
      { type: 'remove_tag', tag: 'During' },
      { type: 'add_tag', tag: 'After' },
      { type: 'mark_read' },
    ]);
    for (const kind of ['node', 'cloud'] as const) {
      observations.length = 0;
      readState = async () =>
        kind === 'node'
          ? {
              tags: node.sqlite.prepare(tagsSql).all(),
              fields: node.sqlite.prepare(fieldsSql).get(),
            }
          : { tags: await storage.all(tagsSql), fields: await storage.first(fieldsSql) };
      const service = new AsyncRulesService(
        kind === 'node' ? legacy(new NodeRuleStorage(node)) : new CloudflareRuleStorage(storage),
        nodeRegex,
        { fetch },
        {
          notify: async () => {
            observations.push({ notification: await readState() });
            throw new Error('Notification refused');
          },
        },
        clock,
      );
      expect(await service.evaluateArticle(1)).toBe(1);
      expect(observations).toHaveLength(4);
      const before = {
        tags: [{ name: 'Before' }],
        fields: {
          starred_at: null,
          read_at: null,
          hidden: 0,
          highlight_color: null,
          featured_in_brew: 0,
          excluded_from_brew: 0,
        },
      };
      expect(observations[0]).toEqual({
        payload: {
          article: { id: 1, title: 'Story', url: 'https://feed.test/one' },
          rule: { id: 1, name: 'Effects' },
        },
        state: before,
      });
      const during = { ...before, tags: [{ name: 'During' }] };
      expect(observations[1]).toEqual({ notification: during });
      expect(observations[2]).toMatchObject({ state: during });
      expect(observations[3]).toEqual(observations[2]);
    }
    await parity();
    const results = JSON.parse(
      (await storage.first<{ actions_taken_json: string }>(logsSql))!.actions_taken_json,
    );
    expect(results[2]).toEqual({ type: 'webhook', ok: true });
    expect(results[5]).toEqual({ type: 'notify', ok: false, error: 'Notification refused' });
    expect(results[6]).toEqual({ type: 'webhook', ok: false, error: 'HTTP 503' });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('falls back only after confirmed SQL constraint rollback and logs each real local result', async () => {
  await both("INSERT INTO tags(id,name,color) VALUES(1,'Keep','#123456')");
  await both('INSERT INTO article_tags(article_id,tag_id) VALUES(1,1)');
  await both(`CREATE TRIGGER tag_failure BEFORE INSERT ON tags WHEN NEW.name='Refused'
    BEGIN SELECT RAISE(ABORT,'tag fixture refusal'); END`);
  await both(`CREATE TRIGGER remove_failure BEFORE DELETE ON article_tags WHEN OLD.tag_id=1
    BEGIN SELECT RAISE(ABORT,'remove fixture refusal'); END`);
  await rule([
    { type: 'add_tag', tag: 'First' },
    { type: 'add_tag', tag: 'Refused' },
    { type: 'remove_tag', tag: 'Keep' },
    { type: 'add_tag', tag: 'Last' },
    { type: 'star' },
  ]);
  for (const adapter of [new NodeRuleStorage(node), new CloudflareRuleStorage(storage)]) {
    expect(await engine(adapter).evaluateArticle(1)).toBe(1);
    const results = (await adapter.logs(1))[0]!.actions;
    expect(results.map(({ type, ok }) => ({ type, ok }))).toEqual([
      { type: 'add_tag', ok: true },
      { type: 'add_tag', ok: false },
      { type: 'remove_tag', ok: false },
      { type: 'add_tag', ok: true },
      { type: 'star', ok: true },
    ]);
    expect(results[1]!.error).toContain('tag fixture refusal');
    expect(results[2]!.error).toContain('remove fixture refusal');
  }
  expect(await storage.all(tagsSql)).toEqual([
    { name: 'First' },
    { name: 'Keep' },
    { name: 'Last' },
  ]);
  expect(node.sqlite.prepare(tagsSql).all()).toEqual(await storage.all(tagsSql));
  expect(await storage.first("SELECT count(*) AS n FROM tags WHERE name='Refused'")).toEqual({
    n: 0,
  });
});

it('records malformed tag failures without dropping the other saved actions', async () => {
  await rule([
    { type: 'add_tag', tag: 'First' },
    { type: 'add_tag', tag: null },
    { type: 'add_tag', tag: 'Last' },
    { type: 'mark_read' },
  ] as unknown as RuleAction[]);
  for (const adapter of [new NodeRuleStorage(node), new CloudflareRuleStorage(storage)]) {
    expect(await engine(adapter).evaluateArticle(1)).toBe(1);
    expect((await adapter.logs(1))[0]!.actions[1]).toEqual({
      type: 'add_tag',
      ok: false,
      error: 'A tag name must be a string',
    });
  }
  await parity();
});

it.each(['log', 'field'] as const)(
  'rolls back the final fields and log together on %s failure, then permits an explicit retry',
  async (failure) => {
    const value = {
      ruleId: 1,
      articleId: 1,
      changes: { starredAt: new Date(now), hidden: true },
      results: [
        { type: 'star' as const, ok: true },
        { type: 'hide' as const, ok: true },
      ],
    };
    await rule([]);
    await both(
      failure === 'log'
        ? "CREATE TRIGGER log_failure BEFORE INSERT ON rule_logs BEGIN SELECT RAISE(ABORT,'log fixture refusal'); END"
        : "CREATE TRIGGER field_failure BEFORE UPDATE OF hidden ON articles BEGIN SELECT RAISE(ABORT,'field fixture refusal'); END",
    );
    const nodeAdapter = new NodeRuleStorage(node),
      cloudAdapter = new CloudflareRuleStorage(storage);
    expect(() => nodeAdapter.commitRule(value)).toThrow(`${failure} fixture refusal`);
    await expect(cloudAdapter.commitRule(value)).rejects.toThrow(`${failure} fixture refusal`);
    expect(await storage.first('SELECT starred_at,hidden FROM articles WHERE id=1')).toEqual({
      starred_at: null,
      hidden: 0,
    });
    expect(node.sqlite.prepare('SELECT starred_at,hidden FROM articles WHERE id=1').get()).toEqual({
      starred_at: null,
      hidden: 0,
    });
    expect(await storage.all(logsSql)).toEqual([]);
    expect(
      await storage.first("SELECT value FROM settings WHERE key='library_revision'"),
    ).toBeNull();
    await both(`DROP TRIGGER ${failure}_failure`);
    nodeAdapter.commitRule(value);
    await cloudAdapter.commitRule(value);
    await parity();
    expect(await storage.all(logsSql)).toHaveLength(1);
  },
);

it('does not replay an uncertain tag write or report it as a provider failure', async () => {
  await rule([{ type: 'add_tag', tag: 'Once' }, { type: 'notify' }]);
  const original = storage.batch.bind(storage);
  const calls = vi.spyOn(storage, 'batch').mockImplementation(async (statements) => {
    await original(statements);
    throw new Error('D1_ERROR: Network connection lost.');
  });
  const adapter = new CloudflareRuleStorage(storage),
    single = vi.spyOn(adapter, 'addTag');
  await expect(engine(adapter).evaluateArticle(1)).rejects.toThrow('Network connection lost');
  expect(calls).toHaveBeenCalledTimes(1);
  expect(single).not.toHaveBeenCalled();
  calls.mockRestore();
  expect(await storage.all(tagsSql)).toEqual([{ name: 'Once' }]);
  expect(await storage.all(logsSql)).toEqual([]);
});

it('does not retry an uncertain final commit or duplicate a durable log', async () => {
  await rule([{ type: 'star' }]);
  const original = storage.batch.bind(storage);
  const calls = vi.spyOn(storage, 'batch').mockImplementation(async (statements) => {
    await original(statements);
    throw new Error('D1_ERROR: Network connection lost.');
  });
  await expect(engine(new CloudflareRuleStorage(storage)).evaluateArticles([1])).rejects.toThrow(
    'Network connection lost',
  );
  expect(calls).toHaveBeenCalledTimes(1);
  calls.mockRestore();
  expect(await storage.first('SELECT starred_at FROM articles WHERE id=1')).toEqual({
    starred_at: now,
  });
  expect(await storage.all(logsSql)).toHaveLength(1);
});

it('uses the same commit path for manual apply and records empty action lists once', async () => {
  await rule([]);
  const calls = vi.spyOn(storage, 'batch');
  expect(await engine(new NodeRuleStorage(node)).applyToExisting(1, 30)).toBe(1);
  expect(await engine(new CloudflareRuleStorage(storage)).applyToExisting(1, 30)).toBe(1);
  expect(calls).toHaveBeenCalledTimes(1);
  calls.mockRestore();
  await parity();
  expect(await storage.first(logsSql)).toMatchObject({ actions_taken_json: '[]' });
});

function pendingCandidate(guid = 'pending'): IngestCandidate {
  return {
    feedId: 1,
    guid,
    hash: guid,
    prepare: () => ({
      feedId: 1,
      guid,
      hash: guid,
      url: `https://feed.test/${guid}`,
      title: 'Pending story',
      author: null,
      summaryHtml: null,
      contentHtml: '<p>Pending.</p>',
      imageUrl: null,
      enclosureUrl: null,
      enclosureType: null,
      publishedAt: new Date(now),
    }),
  };
}
function pendingProcessor(source = storage, network = unavailableNetwork) {
  return new IngestProcessingService(
    new CloudflareIngestJobs(source),
    new CloudflareIngestStorage(source),
    new CloudflareRuleStorage(source),
    nodeRegex,
    network,
    unavailableNotifications,
    clock,
    randomUUID,
  );
}
async function pendingFixture(actions: RuleAction[]) {
  await rule(actions);
  expect(new NodeIngestStorage(node, true).insertBatch([pendingCandidate()])).toEqual([2]);
  expect(
    await new CloudflareIngestStorage(storage, undefined, true).insertBatch([pendingCandidate()]),
  ).toEqual([2]);
}
it.each([false, true])(
  'resumes durable ingestion and handles destination deletion=%s without losing its other effects',
  async (deleted) => {
    await both("INSERT INTO brew_configs(id,name) VALUES(10,'Morning')");
    await pendingFixture([
      { type: 'highlight', color: '#6e9278' },
      { type: 'feature_in_brew', brewConfigId: 10 },
    ]);
    await both('UPDATE articles SET excluded_from_brew=1 WHERE id=2');
    const localProcessor = () =>
      new IngestProcessingService(
        new NodeIngestJobs(node),
        new NodeIngestStorage(node),
        new NodeRuleStorage(node),
        nodeRegex,
        unavailableNetwork,
        unavailableNotifications,
        clock,
        randomUUID,
      );
    await localProcessor().drain(undefined, 5);
    await pendingProcessor().drain(undefined, 5);
    expect(
      (await storage.first<{ state: string }>('SELECT state_json AS state FROM ingest_jobs'))!
        .state,
    ).toContain('"featuredBrewIds":[10]');
    if (deleted) await both('DELETE FROM brew_configs WHERE id=10');
    const counter = new CloudflareQueryBudget();
    await pendingProcessor(new CloudflareStorage(database, counter)).drain(undefined, 1);
    expect(counter.used).toBe(deleted ? 6 : 4);
    await pendingProcessor(new CloudflareStorage(database)).drain();
    await localProcessor().drain();
    for (const sql of [
      'SELECT article_id,brew_config_id FROM article_brew_features',
      'SELECT highlight_color,excluded_from_brew FROM articles WHERE id=2',
      'SELECT actions_taken_json FROM rule_logs WHERE article_id=2',
    ])
      expect(await storage.all(sql)).toEqual(node.sqlite.prepare(sql).all());
    expect(await storage.first('SELECT excluded_from_brew FROM articles WHERE id=2')).toEqual({
      excluded_from_brew: deleted ? 1 : 0,
    });
    expect((await new CloudflareRuleStorage(storage).logs(1))[0]!.actions[1]).toMatchObject({
      type: 'feature_in_brew',
      brewConfigId: 10,
      ok: !deleted,
    });
    expect(
      await storage.all('SELECT article_id,brew_config_id FROM article_brew_features'),
    ).toEqual(deleted ? [] : [{ article_id: 2, brew_config_id: 10 }]);
    expect(await storage.all('SELECT * FROM ingest_jobs')).toEqual([]);
    const { SqlArticles } = await import('../../packages/db/src/sql-article-service.js');
    expect((await new SqlArticles(storage).get(2))!.highlightedBy).toEqual({
      id: 1,
      name: 'Effects',
      featuredBrews: deleted ? [] : [{ id: 10, name: 'Morning' }],
    });
  },
);

it('atomically queues only new feed articles, including deduplication and insertion rollback in Node and native D1', async () => {
  const nodeStorage = new NodeIngestStorage(node, true),
    cloudStorage = new CloudflareIngestStorage(storage, undefined, true);
  const items = [
    pendingCandidate('queued-one'),
    pendingCandidate('queued-one'),
    pendingCandidate('queued-two'),
  ];
  expect(nodeStorage.insertBatch(items)).toEqual([2, 3]);
  expect(await cloudStorage.insertBatch(items)).toEqual([2, 3]);
  expect(nodeStorage.insertBatch(items)).toEqual([]);
  expect(await cloudStorage.insertBatch(items)).toEqual([]);
  for (const sql of [
    'SELECT count(*) AS n FROM ingest_jobs',
    'SELECT article_id FROM ingest_job_items ORDER BY article_id',
  ])
    expect(await storage.all(sql)).toEqual(node.sqlite.prepare(sql).all());
  await both(
    "CREATE TRIGGER job_failure BEFORE INSERT ON ingest_job_items BEGIN SELECT RAISE(ABORT,'queue fixture refusal'); END",
  );
  expect(() => nodeStorage.insertBatch([pendingCandidate('rejected')])).toThrow(
    'queue fixture refusal',
  );
  await expect(cloudStorage.insertBatch([pendingCandidate('rejected')])).rejects.toThrow(
    'queue fixture refusal',
  );
  expect(await storage.first('SELECT count(*) AS n FROM articles')).toEqual({ n: 3 });
  expect(await storage.first('SELECT count(*) AS n FROM ingest_jobs')).toEqual({ n: 1 });
});

it('queues newsletter insertions in the same native transaction and does not enqueue blocked or repeated letters', async () => {
  const nodeStorage = new NodeNewsletterStorage(node, true),
    cloudStorage = new CloudflareNewsletterStorage(storage, undefined, true);
  const sender = { address: 'queued@example.test', name: 'Queued' };
  const local = await nodeStorage.ensureSender(sender),
    cloud = await cloudStorage.ensureSender(sender);
  expect(local.id).toBe(cloud.id);
  const item = {
    ...pendingCandidate().prepare(),
    feedId: local.id,
    url: '',
    rawHtml: '<p>Original</p>',
    cleaningJson: '{}',
  };
  expect(nodeStorage.insertLetter(item)).toEqual({ id: 2, inserted: true });
  expect(await cloudStorage.insertLetter(item)).toEqual({ id: 2, inserted: true });
  expect(nodeStorage.insertLetter(item)).toEqual({ id: 2, inserted: false });
  expect(await cloudStorage.insertLetter(item)).toEqual({ id: 2, inserted: false });
  expect(await storage.first('SELECT url FROM articles WHERE id=2')).toEqual({ url: '/a/2' });
  await both('UPDATE feeds SET settings_json=\'{"blocked":true}\' WHERE id=?', [local.id]);
  expect(nodeStorage.insertLetter({ ...item, guid: 'blocked', hash: 'blocked' })).toMatchObject({
    blocked: true,
  });
  expect(
    await cloudStorage.insertLetter({ ...item, guid: 'blocked', hash: 'blocked' }),
  ).toMatchObject({ blocked: true });
  expect(await storage.first('SELECT count(*) AS n FROM ingest_jobs')).toEqual({ n: 1 });
  expect(await storage.all('SELECT article_id FROM ingest_job_items')).toEqual([{ article_id: 2 }]);
});

it('keeps an accepted article pending after its insertion response is lost, without enqueuing it twice on retry', async () => {
  const adapter = new CloudflareIngestStorage(storage, undefined, true),
    original = storage.batch.bind(storage);
  vi.spyOn(storage, 'batch').mockImplementationOnce(async (statements) => {
    await original(statements);
    throw new Error('D1_ERROR: Network connection lost.');
  });
  await expect(adapter.insertBatch([pendingCandidate()])).rejects.toThrow(
    'Network connection lost',
  );
  expect(
    await new CloudflareIngestStorage(new CloudflareStorage(database), undefined, true).insertBatch(
      [pendingCandidate()],
    ),
  ).toEqual([]);
  expect(await storage.first('SELECT count(*) AS n FROM ingest_jobs')).toEqual({ n: 1 });
  await pendingProcessor(new CloudflareStorage(database)).drain();
  expect(await storage.first('SELECT count(*) AS n FROM articles')).toEqual({ n: 2 });
  expect(await storage.all('SELECT * FROM ingest_jobs')).toEqual([]);
});

it.each(['tag', 'commit'] as const)(
  'resumes native D1 after a lost %s checkpoint response without duplicate effects or logs',
  async (kind) => {
    await pendingFixture([{ type: 'add_tag', tag: 'Durable' }, { type: 'star' }]);
    await pendingProcessor().drain(undefined, kind === 'tag' ? 3 : 5);
    const original = storage.batch.bind(storage);
    let calls = 0;
    vi.spyOn(storage, 'batch').mockImplementation(async (statements) => {
      const result = await original(statements);
      if (++calls === 2) throw new Error('D1_ERROR: Network connection lost.');
      return result;
    });
    await expect(pendingProcessor().drain()).rejects.toThrow('Network connection lost');
    vi.restoreAllMocks();
    await pendingProcessor(new CloudflareStorage(database)).drain();
    expect(await storage.first('SELECT starred_at FROM articles WHERE id=2')).toEqual({
      starred_at: now,
    });
    expect(await storage.first('SELECT count(*) AS n FROM rule_logs WHERE article_id=2')).toEqual({
      n: 1,
    });
    expect(
      await storage.all(
        'SELECT t.name FROM article_tags a JOIN tags t ON t.id=a.tag_id WHERE a.article_id=2',
      ),
    ).toEqual([{ name: 'Durable' }]);
    expect(await storage.all('SELECT * FROM ingest_jobs')).toEqual([]);
    expect(await storage.all('SELECT * FROM ingest_job_guard')).toEqual([]);
  },
);

it('fences an expired native runner and preserves the replacement lease', async () => {
  await pendingFixture([]);
  const jobs = new CloudflareIngestJobs(storage),
    old = (await jobs.claim('old', now, now + 10))!;
  expect(await jobs.claim('too-early', now + 9, now + 20)).toBeNull();
  const replacement = (await jobs.claim('replacement', now + 10, now + 30))!;
  await expect(
    jobs.checkpoint(old, { phase: 'retention' }, { hidden: [2] }, now + 11, now + 50),
  ).rejects.toBeInstanceOf(IngestLeaseLost);
  await jobs.release(old.id, 'old');
  expect(await storage.first('SELECT runner FROM ingest_jobs')).toEqual({ runner: 'replacement' });
  await jobs.checkpoint(replacement, { phase: 'retention' }, {}, now + 11, now + 50);
  expect(await storage.first('SELECT hidden FROM articles WHERE id=2')).toEqual({ hidden: 0 });
  expect(await storage.all('SELECT * FROM ingest_job_guard')).toEqual([]);
});

it('records a native local constraint failure and continues through other actions with an atomic final log', async () => {
  await pendingFixture([
    { type: 'add_tag', tag: 'Refused' },
    { type: 'add_tag', tag: 'Kept' },
    { type: 'mark_read' },
  ]);
  await storage.run(
    "CREATE TRIGGER tag_failure BEFORE INSERT ON tags WHEN NEW.name='Refused' BEGIN SELECT RAISE(ABORT,'pending tag refusal'); END",
  );
  await pendingProcessor().drain();
  expect((await new CloudflareRuleStorage(storage).logs(1))[0]!.actions).toEqual([
    { type: 'add_tag', ok: false, error: expect.stringContaining('pending tag refusal') },
    { type: 'add_tag', ok: true },
    { type: 'mark_read', ok: true },
  ]);
  expect(await storage.first('SELECT read_at FROM articles WHERE id=2')).toEqual({ read_at: now });
  expect(await storage.all('SELECT * FROM ingest_job_guard')).toEqual([]);
});

it('resumes an unacknowledged real HTTP delivery as unknown and never sends it again', async () => {
  let requests = 0;
  const server = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    requests++;
    response.writeHead(204);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected HTTP port');
    await pendingFixture([
      { type: 'webhook', url: `http://127.0.0.1:${address.port}/hook` },
      { type: 'star' },
    ]);
    await pendingProcessor().drain(undefined, 3);
    const original = storage.batch.bind(storage);
    let calls = 0;
    vi.spyOn(storage, 'batch').mockImplementation(async (statements) => {
      if (++calls === 3) throw new Error('D1_ERROR: Network connection lost.');
      return original(statements);
    });
    await expect(pendingProcessor(storage, { fetch }).drain()).rejects.toThrow(
      'Network connection lost',
    );
    vi.restoreAllMocks();
    expect(requests).toBe(1);
    await pendingProcessor(new CloudflareStorage(database), { fetch }).drain();
    expect(requests).toBe(1);
    expect((await new CloudflareRuleStorage(storage).logs(1))[0]!.actions).toEqual([
      { type: 'webhook', ok: false, error: expect.stringContaining('outcome is unknown') },
      { type: 'star', ok: true },
    ]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
