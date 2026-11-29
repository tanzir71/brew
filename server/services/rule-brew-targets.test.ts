import { afterEach, expect, it, vi } from 'vitest';
import { NodeRuleStorage } from '../../targets/node/src/ports/rule-storage.js';
import { openDatabase, type BrewDatabase } from '../db/database.js';
import { RulesService } from './rules-service.js';
import { BrewService } from './brew-service.js';
import { ArticleService } from './article-service.js';
import { ReaderService } from './reader-service.js';
import { SearchService } from './search-service.js';
import {
  renderArticleJson,
  renderArticleMarkdown,
} from '../../packages/core/src/article-outputs.js';
import type { RuleAction, RuleDraft } from '../../packages/core/src/types/rules.js';
import type { BrewConfigDraft } from '../../packages/core/src/types/legacy-brew.js';

const opened: BrewDatabase[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const database of opened.splice(0)) database.close();
});
it('recovers a destination deleted after admission without replaying notifications or clearing exclusion', async () => {
  const f = fixture(),
    notify = vi.fn();
  const rules = new RulesService(f.database, globalThis.fetch, notify, clock);
  f.database.sqlite.prepare('UPDATE articles SET excluded_from_brew=1 WHERE id=1').run();
  const saved = rules.create(
    f.rule([
      { type: 'highlight', color: '#6e9278' },
      { type: 'feature_in_brew', brewConfigId: f.morning.id },
      { type: 'notify' },
    ]),
  );
  const original = NodeRuleStorage.prototype.hasBrewConfig;
  vi.spyOn(NodeRuleStorage.prototype, 'hasBrewConfig').mockImplementationOnce(function (id) {
    const found = original.call(this, id);
    f.brews.delete(id);
    return found;
  });
  await rules.evaluateArticle(1);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(f.targets()).toEqual([]);
  expect(
    f.database.sqlite.prepare('SELECT excluded_from_brew FROM articles WHERE id=1').get(),
  ).toEqual({ excluded_from_brew: 1 });
  expect(rules.logs(saved.id)[0]!.actions).toEqual([
    { type: 'highlight', ok: true },
    {
      type: 'feature_in_brew',
      brewConfigId: f.morning.id,
      ok: false,
      error: expect.stringContaining('no longer available'),
    },
    { type: 'notify', ok: true },
  ]);
  expect(f.article.get(1)!.highlightedBy).toMatchObject({
    name: 'Figma mentions',
    featuredBrews: [],
  });
});
const now = Date.parse('2026-11-29T07:00:00Z');
const clock = { now: () => new Date(now), monotonic: () => 0 };
function fixture() {
  const database = openDatabase(':memory:');
  opened.push(database);
  database.sqlite
    .prepare("INSERT INTO feeds(id,url,title) VALUES(1,'https://example.test/rss','Design')")
    .run();
  database.sqlite
    .prepare(
      "INSERT INTO articles(id,feed_id,guid,url,title,hash,published_at) VALUES(1,1,'one','https://example.test/one','Figma story','one',?)",
    )
    .run(now - 60_000);
  const brews = new BrewService(database, clock);
  const draft: BrewConfigDraft = {
    name: 'Morning',
    enabled: true,
    scheduleCron: '0 7 * * *',
    sections: [
      {
        id: 'featured',
        title: 'Featured',
        source: 'featured',
        maxItems: 20,
        layout: 'list',
        sort: 'newest',
        onlyUnread: false,
      },
    ],
  };
  const morning = brews.create(draft),
    weekend = brews.create({ ...draft, name: 'Weekend' });
  const rules = new RulesService(database, globalThis.fetch, () => {}, clock);
  const rule = (actions: RuleAction[], name = 'Figma mentions'): RuleDraft => ({
    name,
    enabled: true,
    scope: {},
    matchType: 'all',
    conditions: [],
    actions,
    stopProcessing: false,
  });
  const targets = () =>
    database.sqlite
      .prepare(
        'SELECT brew_config_id AS id FROM article_brew_features WHERE article_id=1 ORDER BY brew_config_id',
      )
      .all();
  return {
    database,
    brews,
    morning,
    weekend,
    rules,
    rule,
    targets,
    article: new ArticleService(database),
  };
}
it('isolates targeted features in real legacy issues and v2 previews, retaining frozen issues', async () => {
  const f = fixture();
  f.rules.create(
    f.rule([
      { type: 'highlight', color: '#6e9278' },
      { type: 'feature_in_brew', brewConfigId: f.morning.id },
    ]),
  );
  await f.rules.evaluateArticle(1);
  expect(f.targets()).toEqual([{ id: f.morning.id }]);
  expect(
    f.database.sqlite.prepare('SELECT featured_in_brew AS global FROM articles WHERE id=1').get(),
  ).toEqual({ global: 0 });
  const frozen = f.brews.generate(f.morning.id);
  expect(frozen.sections[0]!.items.map((i) => i.id)).toEqual([1]);
  expect(f.brews.generate(f.weekend.id).sections[0]!.items).toEqual([]);
  expect(
    (await f.brews.previewBrew(
      f.morning.id,
      new Date(now).toISOString(),
    ))!.snapshot.sections[0]!.items.map((i) => i.id),
  ).toEqual([1]);
  expect(
    (await f.brews.previewBrew(f.weekend.id, new Date(now).toISOString()))!.snapshot.sections[0]!
      .items,
  ).toEqual([]);
  f.rules.create(f.rule([{ type: 'exclude_from_brew' }], 'Exclude'));
  await f.rules.evaluateArticle(1);
  expect(f.targets()).toEqual([]);
  expect(f.brews.snapshot(frozen.id)!.sections).toEqual(frozen.sections);
});
it('supports multiple destinations and ordered exclusion followed by a single new target', async () => {
  const f = fixture();
  const saved = f.rules.create(
    f.rule([
      { type: 'feature_in_brew', brewConfigId: f.morning.id },
      { type: 'feature_in_brew', brewConfigId: f.weekend.id },
    ]),
  );
  await f.rules.evaluateArticle(1);
  await f.rules.evaluateArticle(1);
  expect(f.targets()).toEqual([{ id: f.morning.id }, { id: f.weekend.id }]);
  f.rules.update(
    saved.id,
    f.rule([
      { type: 'exclude_from_brew' },
      { type: 'feature_in_brew', brewConfigId: f.weekend.id },
    ]),
  );
  await f.rules.evaluateArticle(1);
  expect(f.targets()).toEqual([{ id: f.weekend.id }]);
  expect(f.brews.generate(f.morning.id).sections[0]!.items).toEqual([]);
  expect(f.brews.generate(f.weekend.id).sections[0]!.items.map((i) => i.id)).toEqual([1]);
});
it('preserves the all-Brews meaning of existing feature actions', async () => {
  const f = fixture();
  f.rules.create(f.rule([{ type: 'highlight', color: '#6e9278' }, { type: 'feature_in_brew' }]));
  await f.rules.evaluateArticle(1);
  for (const config of [f.morning, f.weekend])
    expect(f.brews.generate(config.id).sections[0]!.items.map((i) => i.id)).toEqual([1]);
  expect(f.targets()).toEqual([]);
  expect(f.article.get(1)!.highlightedBy).toMatchObject({
    name: 'Figma mentions',
    featuredBrews: [],
    featuredInAllBrews: true,
  });
});
it('records an unavailable target as a failed action while completing other actions', async () => {
  const f = fixture();
  f.rules.create(
    f.rule([{ type: 'star' }, { type: 'feature_in_brew', brewConfigId: f.morning.id }]),
  );
  f.brews.delete(f.morning.id);
  await f.rules.evaluateArticle(1);
  expect(f.article.get(1)!.starredAt).not.toBeNull();
  expect(f.targets()).toEqual([]);
  const log = f.database.sqlite
    .prepare('SELECT actions_taken_json AS actions FROM rule_logs')
    .get() as { actions: string };
  expect(JSON.parse(log.actions)).toEqual([
    { type: 'star', ok: true },
    { type: 'feature_in_brew', ok: false, error: expect.stringContaining('no longer available') },
  ]);
  for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    expect(() => f.rules.create(f.rule([{ type: 'feature_in_brew', brewConfigId: id }]))).toThrow(
      'destination Brew',
    );
});
it('attributes actual successful execution after a definition changes, without attributing another rule’s features', async () => {
  const f = fixture();
  const saved = f.rules.create(
    f.rule([
      { type: 'highlight', color: '#6e9278' },
      { type: 'feature_in_brew', brewConfigId: f.morning.id },
    ]),
  );
  await f.rules.evaluateArticle(1);
  f.rules.update(saved.id, f.rule([{ type: 'star' }], 'Renamed rule'));
  for (const invalid of ['not-json', '[null,"not an action"]', '{"type":"highlight","ok":true}'])
    f.database.sqlite
      .prepare('INSERT INTO rule_logs(rule_id,article_id,actions_taken_json) VALUES(?,1,?)')
      .run(saved.id, invalid);
  expect(f.article.get(1)!.highlightedBy).toEqual({
    id: saved.id,
    name: 'Renamed rule',
    featuredBrews: [{ id: f.morning.id, name: 'Morning' }],
  });
  const twins = renderArticleJson(f.article.get(1)!) + renderArticleMarkdown(f.article.get(1)!);
  expect(new ReaderService(f.database).articles({ view: 'all' }).items[0]!.highlightedBy).toEqual({
    id: saved.id,
    name: 'Renamed rule',
  });
  expect(new SearchService(f.database).search('Figma', 'all').items[0]!.highlightedBy).toEqual({
    id: saved.id,
    name: 'Renamed rule',
  });
  expect(twins).not.toContain('Renamed rule');
  expect(twins).not.toContain('Morning');
  const later = f.rules.create(
    f.rule([{ type: 'highlight', color: '#c98a1c' }], 'Later highlight'),
  );
  await f.rules.evaluateArticle(1);
  expect(f.article.get(1)!.highlightedBy).toEqual({
    id: later.id,
    name: 'Later highlight',
    featuredBrews: [],
  });
  f.rules.delete(later.id);
  f.rules.delete(saved.id);
  expect(f.article.get(1)!.highlightedBy).toBeUndefined();
  expect(f.targets()).toEqual([{ id: f.morning.id }]);
  f.brews.delete(f.morning.id);
  expect(f.targets()).toEqual([]);
});
it('rolls back destination state and article fields when the atomic rule receipt fails', async () => {
  const f = fixture();
  f.rules.create(
    f.rule([
      { type: 'highlight', color: '#6e9278' },
      { type: 'feature_in_brew', brewConfigId: f.morning.id },
    ]),
  );
  f.database.sqlite.exec(
    "CREATE TRIGGER fail_rule_log BEFORE INSERT ON rule_logs BEGIN SELECT RAISE(ABORT,'receipt failed'); END",
  );
  await expect(f.rules.evaluateArticle(1)).rejects.toThrow('receipt failed');
  expect(f.targets()).toEqual([]);
  expect(f.article.get(1)!.highlightColor).toBeNull();
  expect(f.database.sqlite.prepare('SELECT count(*) AS n FROM rule_logs').get()).toEqual({ n: 0 });
});
it.each(['legacy', 'composition'] as const)(
  'scopes actual durable %s scheduled issues to their destination Brew',
  async (kind) => {
    const f = fixture();
    for (const config of [f.morning, f.weekend])
      f.brews.update(config.id, {
        ...config,
        scheduleCron: `${clock.now().getMinutes()} ${clock.now().getHours()} * * *`,
      });
    if (kind === 'composition')
      f.brews.updateComposition(f.morning.id, {
        ...f.brews.composition(f.morning.id)!,
        timezone: 'UTC',
        schedule: { kind: 'daily', time: '07:00' },
      });
    f.rules.create(f.rule([{ type: 'feature_in_brew', brewConfigId: f.morning.id }]));
    await f.rules.evaluateArticle(1);
    await f.brews.runPendingScheduled();
    expect(f.brews.history(f.morning.id)[0]!.sections[0]!.items.map((i) => i.id)).toEqual([1]);
    expect(f.brews.history(f.weekend.id)[0]!.sections[0]!.items).toEqual([]);
  },
);
