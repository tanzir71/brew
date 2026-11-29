import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from './src/db/database.js';
import { createApp } from './src/app.js';
import { FeedService } from './src/services/feed-service.js';
import { BrewService } from './src/services/brew-service.js';
import { PollerService } from './src/services/poller-service.js';
import { IngestPipeline } from './src/services/ingest-pipeline.js';
import { newBrewSection } from '../../packages/core/src/composition-model.js';
import { exportNodeArchive, inspectNodeArchive, importNodeArchive } from './src/ports/archive.js';
import { createStaticFixture, fixtureOptions, runtime } from '../static/test/fixture.js';
import { publishLibrary } from '../static/src/publish.js';
import { readPublicLibrary } from '../static/src/library.js';

const clock = { now: () => new Date('2026-11-25T02:00:00Z'), monotonic: () => performance.now() };
const url = 'https://example.com/quiet.xml';
const xml =
  '<rss version="2.0"><channel><title>Private letters RSS</title><link>https://example.com/</link><description>Mail feed</description><item><guid>private-rss-one</guid><title>Private letter from RSS</title><link>https://example.com/private-letter</link><description>Private letter body</description><pubDate>Wed, 25 Nov 2026 01:00:00 GMT</pubDate></item></channel></rss>';
const fetcher: typeof fetch = async () =>
  new Response(xml, { headers: { 'content-type': 'application/rss+xml' } });
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (
      path.dirname(root) !== path.resolve(tmpdir()) ||
      !path.basename(root).startsWith('brew-source-privacy-')
    )
      throw new Error('Invalid cleanup path');
    await fs.rm(root, { recursive: true });
  }
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'brew-source-privacy-'));
  roots.push(root);
  return root;
}
async function strings(directory: string): Promise<string> {
  let result = '';
  for (const e of await fs.readdir(directory, { withFileTypes: true }))
    result += e.isDirectory()
      ? await strings(path.join(directory, e.name))
      : (await fs.readFile(path.join(directory, e.name))).toString();
  return result;
}

it('the actual owner API atomically subscribes with privacy, retains normal RSS fetching and freezes private provenance', async () => {
  const database = openDatabase(':memory:');
  const app = await createApp({
    database,
    clock,
    fetcher,
    logger: false,
    smtp: null,
    inbound: null,
  });
  try {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/feeds',
          payload: { url, privateNewsletter: 'true' },
        })
      ).statusCode,
    ).toBe(400);
    database.sqlite.exec(
      "CREATE TRIGGER reject_source_privacy BEFORE INSERT ON settings WHEN NEW.key GLOB 'newsletter_privacy:*' BEGIN SELECT RAISE(ABORT,'late privacy failure'); END;",
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/feeds',
          payload: { url, privateNewsletter: true },
        })
      ).statusCode,
    ).toBe(400);
    expect(database.sqlite.prepare('SELECT id FROM feeds WHERE url=?').get(url)).toBeUndefined();
    database.sqlite.exec('DROP TRIGGER reject_source_privacy');
    const response = await app.inject({
      method: 'POST',
      url: '/api/feeds',
      payload: { url, privateNewsletter: true },
    });
    expect(response.statusCode).toBe(201);
    const feed = response.json();
    expect(feed.privateNewsletter).toBe(true);
    expect(database.sqlite.prepare('SELECT kind FROM feeds WHERE id=?').get(feed.id)).toEqual({
      kind: 'rss',
    });
    const pipeline = new IngestPipeline(database);
    expect(
      await new PollerService(
        database,
        fetcher,
        (f, items) => pipeline.ingest(f, items),
        clock.now,
      ).pollFeedById(feed.id),
    ).toMatchObject({ outcome: 'success', newItems: 1 });
    const brews = new BrewService(database, clock);
    const config = brews.createComposition({
      name: 'Privacy',
      enabled: false,
      timezone: 'UTC',
      schedule: { kind: 'daily', time: '07:00' },
      delivery: { web: true, feed: true, publicCopy: true },
      sections: [
        {
          ...newBrewSection('letters-rss'),
          sources: [{ kind: 'feed', id: feed.id }],
          onlyUnread: false,
        },
      ],
    });
    const saved = await brews.generateComposition(config.id);
    expect(saved.sections[0]!.items[0]).toMatchObject({
      sourceKind: 'newsletter',
      title: 'Private letter from RSS',
    });
    expect(saved.sections[0]!.items[0]!.newsletter).toBeUndefined();
    expect((await app.inject('/api/articles/' + saved.sections[0]!.items[0]!.id)).statusCode).toBe(
      200,
    );
    expect(
      (await app.inject({ method: 'POST', url: `/api/feeds/${feed.id}/private-newsletter` })).json()
        .privateNewsletter,
    ).toBe(true);
    expect(
      (await app.inject({ method: 'POST', url: '/api/feeds/99999/private-newsletter' })).statusCode,
    ).toBe(404);
  } finally {
    await app.close();
  }
});

it('protects unchanged frozen history after deletion, re-subscription and an actual portable library transfer', async () => {
  const root = await fixture(),
    options = fixtureOptions(root);
  createStaticFixture(options.database);
  const database = openDatabase(options.database),
    feeds = new FeedService(database, fetcher);
  const frozen = () =>
    database.sqlite.prepare('SELECT id,payload_json FROM brews ORDER BY id').all();
  try {
    const before = frozen();
    expect(feeds.markPrivateNewsletter(1)?.privateNewsletter).toBe(true);
    expect(feeds.markPrivateNewsletter(1)?.privateNewsletter).toBe(true);
    expect(frozen()).toEqual(before);
    expect(feeds.deleteFeed(1)).toBe(true);
    const replacement = await feeds.add(url);
    expect(replacement.id).not.toBe(1);
    expect(replacement.privateNewsletter).toBe(true);
    const privateFeed = database.sqlite
      .prepare('SELECT kind FROM feeds WHERE id=?')
      .get(replacement.id);
    expect(privateFeed).toEqual({ kind: 'rss' });
    const bytes = await exportNodeArchive(database, { createdAt: clock.now().toISOString() });
    const targetFile = path.join(root, 'received.db');
    const target = openDatabase(targetFile);
    try {
      importNodeArchive(target, await inspectNodeArchive(bytes));
    } finally {
      target.close();
    }
    const received = openDatabase(targetFile);
    try {
      expect(
        new FeedService(received, fetcher).listFeeds().find((f) => f.id === replacement.id)
          ?.privateNewsletter,
      ).toBe(true);
    } finally {
      received.close();
    }
    expect(
      readPublicLibrary(targetFile)[0]!
        .issues.flatMap((value) => value.snapshot.sections.flatMap((s) => s.items))
        .some((item) => item.feedId === 1),
    ).toBe(false);
    await publishLibrary({ ...options, database: targetFile }, runtime);
    const output = await strings(options.output);
    expect(output).not.toMatch(
      /quiet structure behind|Quiet Systems|vaultsaffron|newsletter_privacy/,
    );
    expect(output).toContain('Why the best local-first apps still ship a server');
    expect(frozen()).toEqual(before);
  } finally {
    database.close();
  }
});
