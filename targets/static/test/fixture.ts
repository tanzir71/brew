import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDatabase } from '../../node/src/db/database.js';
import { NodeBrewStorage } from '../../node/src/ports/brew-storage.js';
import { FeedService } from '../../node/src/services/feed-service.js';
import type {
  BrewSnapshotItem,
  BrewSnapshotSection,
} from '../../../packages/core/src/types/brew.js';
import type { PublishRuntime } from '../src/publish.js';

export const runtime: PublishRuntime = {
  assetsDirectory: fileURLToPath(new URL('../assets/', import.meta.url)),
  fontsDirectory: fileURLToPath(new URL('../../../packages/web/public/fonts/', import.meta.url)),
  tokensFile: fileURLToPath(
    new URL('../../../packages/web/src/styles/tokens.css', import.meta.url),
  ),
};
export const lede =
  'What I’m reading on weekdays: design, engineering and the occasional long read.';
const story = (
  id: number,
  feedId: number,
  title: string,
  feedTitle: string,
  imageUrl: string | null = null,
): BrewSnapshotItem => ({
  id,
  feedId,
  sourceKind: feedId === 9 ? 'newsletter' : 'rss',
  title,
  feedTitle,
  url: `https://example.com/stories/${id}`,
  author: null,
  publishedAt: '2026-11-25T01:00:00.000Z',
  readTimeMinutes: id === 1 ? 6 : 5,
  readAt: null,
  imageUrl,
  summaryHtml:
    id === 1
      ? '<p>Good products rarely announce their structure. They make the next move obvious, and that takes more editing than invention.</p>'
      : '<p>A public story summary.</p>',
  ...(feedId === 9
    ? { newsletter: { cleaning: null }, summaryHtml: '<p>vaultsaffron private original</p>' }
    : {}),
});
const section = (
  id: string,
  title: string,
  items: BrewSnapshotItem[],
  layout: 'lead' | 'headlines' | 'grid' = 'lead',
): BrewSnapshotSection => ({
  id,
  title,
  kind: 'items',
  sources: [{ kind: id === 'letters' ? 'newsletters' : 'today' }],
  layout,
  depth: layout === 'headlines' ? 'title' : 'excerpt',
  images: true,
  maxItems: 20,
  onlyUnread: false,
  sort: 'newest',
  matchingItems: items.length,
  eligibleItems: items.length,
  items,
});
export function createStaticFixture(
  filename: string,
  remoteImage = false,
  privateEmailFeed = false,
) {
  const database = openDatabase(filename),
    storage = new NodeBrewStorage(database);
  try {
    database.sqlite.exec(`INSERT INTO feeds(id,url,title,kind) VALUES
      (1,'https://example.com/quiet.xml','Quiet Systems','rss'),
      (2,'https://example.com/tools.xml','Small Tools Journal','rss'),
      (4,'https://example.com/letters.xml','Interface Letters','rss'),
      (9,'mailto:private@example.test','vaultsaffron private sender','newsletter');
      INSERT INTO settings(key,value) VALUES('private-publish-fixture','credential-vaultsaffron');`);
    const publicStories = [
      story(
        1,
        1,
        'The quiet structure behind interfaces that feel inevitable',
        'Quiet Systems',
        remoteImage ? 'https://images.example.com/public.svg' : 'asset:lead.svg',
      ),
      story(
        2,
        2,
        'Why the best local-first apps still ship a server',
        'Small Tools Journal',
        'asset:tools.png',
      ),
      story(
        3,
        4,
        'Figma’s variables panel, a month in',
        'Interface Letters',
        'asset:variables.png',
      ),
    ];
    const engineering = [
      story(4, 1, 'SQLite in the browser is finally boring', 'Northwind Dispatch'),
      story(5, 2, 'Cron, queues and the 10 ms budget', 'The Platform Desk'),
      story(6, 2, 'Shipping one codebase to five runtimes', 'Small Tools Journal'),
    ];
    const letter = story(
      9,
      9,
      'vaultsaffron confidential newsletter',
      'vaultsaffron private sender',
    );
    for (const item of [...publicStories, ...engineering, letter])
      database.sqlite
        .prepare(
          'INSERT INTO articles(id,feed_id,guid,url,title,content_html,summary_html,raw_html,published_at,hash) VALUES(?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          item.id,
          item.feedId,
          String(item.id),
          item.url,
          item.title,
          item.summaryHtml,
          item.summaryHtml,
          item.id === 9 ? 'vaultsaffron raw secret' : null,
          Date.parse(item.publishedAt),
          String(item.id),
        );
    const sections = [
      section('design', 'Design & craft', publicStories),
      section('letters', 'vaultsaffron private section', [letter], 'grid'),
      section('engineering', 'Engineering', engineering, 'headlines'),
    ];
    if (privateEmailFeed) {
      database.sqlite
        .prepare(
          "INSERT INTO feeds(id,url,title,kind) VALUES(10,'https://example.test/private-email.xml','vaultsaffron email feed','rss')",
        )
        .run();
      sections[0]!.items.push(
        story(10, 10, 'vaultsaffron secret RSS newsletter', 'vaultsaffron email feed'),
      );
    }
    const configId = storage.createComposition({
      name: 'Morning',
      enabled: true,
      timezone: 'Asia/Dhaka',
      schedule: { kind: 'weekdays', time: '07:00' },
      delivery: { web: true, feed: true, publicCopy: true },
      sections,
    });
    database.sqlite
      .prepare('UPDATE brew_configs SET created_at=? WHERE id=?')
      .run(Date.parse('2026-11-18T01:00:00.000Z'), configId);
    const dates = ['19', '20', '23', '24', '25'];
    for (let index = 0; index < dates.length; index++) {
      const generatedAt = `2026-11-${dates[index]}T01:00:00.000Z`,
        number = 210 + index;
      database.sqlite
        .prepare(
          'INSERT INTO brews(brew_config_id,generated_at,payload_json,issue_number) VALUES(?,?,?,?)',
        )
        .run(
          configId,
          Date.parse(generatedAt),
          JSON.stringify({
            version: 2,
            issueNumber: number,
            configName: 'Morning',
            generatedAt,
            timezone: 'Asia/Dhaka',
            sections,
          }),
          number,
        );
    }
    const privateId = storage.createComposition({
      name: 'vaultsaffron private Brew',
      enabled: true,
      timezone: 'UTC',
      schedule: { kind: 'daily', time: '07:00' },
      delivery: { web: true, feed: false, publicCopy: false },
      sections: [section('private', 'vaultsaffron private title', [letter])],
    });
    database.sqlite
      .prepare(
        'INSERT INTO brews(brew_config_id,generated_at,payload_json,issue_number) VALUES(?,?,?,1)',
      )
      .run(
        privateId,
        Date.parse('2026-11-25T01:00:00.000Z'),
        JSON.stringify({
          version: 2,
          issueNumber: 1,
          configName: 'vaultsaffron private Brew',
          generatedAt: '2026-11-25T01:00:00.000Z',
          timezone: 'UTC',
          sections: [section('private', 'vaultsaffron private title', [letter])],
        }),
      );
    if (privateEmailFeed) {
      const feeds = new FeedService(database);
      feeds.markPrivateNewsletter(10);
      feeds.deleteFeed(10);
    }
    return { configId, privateId };
  } finally {
    database.close();
  }
}
export const fixtureOptions = (directory: string) => ({
  database: path.join(directory, 'private.db'),
  output: path.join(directory, 'site'),
  baseUrl: 'https://tanzir71.github.io/brew/',
  title: 'Tanzir’s Brew',
  description: lede,
  schedule: 'each weekday at 07:00 by GitHub Actions',
  builtAt: '2026-11-25T07:04:00.000Z',
});

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const options = fixtureOptions(path.resolve(process.argv[2]!));
  createStaticFixture(
    options.database,
    process.argv.includes('--remote-images'),
    process.argv.includes('--private-email-feed'),
  );
  process.stdout.write(JSON.stringify(options));
}
