import { afterAll, beforeAll, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import { readdir, readFile } from 'node:fs/promises';
import type { D1Database } from '@cloudflare/workers-types';
import { CloudflareStorage } from './src/storage.js';
import { CloudflareFeeds } from './src/feed-service.js';
import { SqlBrewStorage } from '../../packages/db/src/sql-brew-storage.js';
import { CloudflareBrewStorage } from './src/brew-storage.js';
import { CloudflareScheduledBrewJobs } from './src/brew-scheduled-jobs.js';
import { ScheduledBrewProcessor } from '../../packages/core/src/brew-scheduled-processing.js';
import { newBrewSection } from '../../packages/core/src/composition-model.js';
import { nodeRegex } from '../node/src/ports/runtime.js';
const runtime = new Miniflare({
  modules: true,
  script: 'export default {fetch(){return new Response("privacy fixture")}}',
  compatibilityDate: '2026-07-01',
  d1Databases: ['DB'],
});
let storage: CloudflareStorage, service: CloudflareFeeds;
beforeAll(async () => {
  const database = await runtime.getD1Database('DB');
  const directory = new URL('../../packages/db/migrations/', import.meta.url);
  for (const name of (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort()) {
    await database.batch(
      unstable_splitSqlQuery(await readFile(new URL(name, directory), 'utf8')).map((sql) =>
        database.prepare(sql),
      ),
    );
  }
  storage = new CloudflareStorage(database as unknown as D1Database);
  service = new CloudflareFeeds(
    storage,
    async () =>
      new Response(
        '<rss version="2.0"><channel><title>Private feed</title><link>https://mail.example.test/</link><description>Private RSS</description></channel></rss>',
        { headers: { 'content-type': 'application/rss+xml' } },
      ),
  );
}, 30000);
afterAll(async () => runtime.dispose());
it('native D1 rolls back late privacy failures, inherits classification by URL and passes private provenance into the shared composer', async () => {
  await storage.run(
    "INSERT INTO feeds(id,url,title) VALUES(1,'https://mail.example.test/old','Private')",
  );
  await storage.database
    .prepare(
      "CREATE TRIGGER reject_privacy_revision BEFORE INSERT ON settings WHEN NEW.key='library_revision' BEGIN SELECT RAISE(ABORT,'late revision failure'); END",
    )
    .run();
  await expect(service.markPrivateNewsletter(1)).rejects.toThrow();
  expect((await service.listFeeds())[0]!.privateNewsletter).toBeUndefined();
  expect(
    await storage.all("SELECT key FROM settings WHERE key GLOB 'newsletter_privacy:*'"),
  ).toEqual([]);
  await storage.database.prepare('DROP TRIGGER reject_privacy_revision').run();
  expect((await service.markPrivateNewsletter(1))!.privateNewsletter).toBe(true);
  expect((await service.markPrivateNewsletter(1))!.privateNewsletter).toBe(true);
  await service.deleteFeed(1);
  const added = await service.add('https://mail.example.test/old');
  expect(added.id).not.toBe(1);
  expect(added.privateNewsletter).toBe(true);
  const direct = await service.add('https://mail.example.test/new', null, true);
  expect(direct.privateNewsletter).toBe(true);
  await storage.run(
    "INSERT INTO articles(feed_id,guid,url,title,published_at,hash) VALUES(?,'one','https://example.test/private','Private RSS',1000,'private')",
    [added.id],
  );
  const items = await new SqlBrewStorage(storage, 'UTC').compositionItems({
    feedId: added.id,
    onlyUnread: false,
    starred: false,
    featured: false,
    sort: 'newest',
    limit: 20,
  });
  expect(items[0]!.privateNewsletter).toBe(true);
  expect(items[0]!.newsletter).toBeUndefined();
});

it('a scheduled native D1 source snapshot retains newsletter provenance through live source deletion', async () => {
  const now = new Date('2026-11-25T07:00:00Z');
  await storage.run(
    "INSERT INTO feeds(id,url,title) VALUES(11,'https://mail.example.test/scheduled','Scheduled private feed')",
  );
  await service.markPrivateNewsletter(11);
  await storage.run(
    "INSERT INTO articles(feed_id,guid,url,title,published_at,hash) VALUES(11,'scheduled','https://example.test/scheduled','Scheduled private RSS',?,'scheduled')",
    [now.getTime() - 1000],
  );
  const brews = new CloudflareBrewStorage(storage);
  const id = await brews.createComposition({
    name: 'Private schedule',
    enabled: true,
    timezone: 'UTC',
    schedule: { kind: 'daily', time: '07:00' },
    delivery: { web: true, feed: false, publicCopy: false },
    sections: [
      { ...newBrewSection('private'), onlyUnread: false, sources: [{ kind: 'feed', id: 11 }] },
    ],
  });
  const processor = new ScheduledBrewProcessor(
    new CloudflareScheduledBrewJobs(storage),
    brews,
    { now: () => now, monotonic: () => 0 },
    nodeRegex,
  );
  await processor.capture();
  await processor.drain(1);
  const captured = await storage.first<{ snapshot_json: string }>(
    'SELECT snapshot_json FROM brew_schedule_candidates',
  );
  expect(JSON.parse(captured!.snapshot_json).privateNewsletter).toBe(1);
  await service.deleteFeed(11);
  await processor.drain(100);
  const frozen = await storage.first<{ payload_json: string }>(
    'SELECT payload_json FROM brews WHERE brew_config_id=?',
    [id],
  );
  const item = JSON.parse(frozen!.payload_json).sections[0].items[0];
  expect(item.sourceKind).toBe('newsletter');
  expect(item.newsletter).toBeUndefined();
});
