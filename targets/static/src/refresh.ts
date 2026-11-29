import fs from 'node:fs';
import { configureAI, type AIEnvironment } from '../../../packages/core/src/ai-config.js';
import path from 'node:path';
import Database from 'better-sqlite3';
import { pathToFileURL } from 'node:url';
import { openDatabase } from '../../node/src/db/database.js';
import { IngestPipeline } from '../../node/src/services/ingest-pipeline.js';
import { PollerService } from '../../node/src/services/poller-service.js';
import { BrewService } from '../../node/src/services/brew-service.js';
import {
  newBrewSection,
  validateComposition,
} from '../../../packages/core/src/composition-model.js';
import { publicHttpUrl } from '../../../packages/core/src/brew-public.js';
import { sampleFeed } from '../../../packages/core/src/sample-library.js';
import type { BrewConfigDraft, BrewSection } from '../../../packages/core/src/types/brew.js';

interface PublicSourceSection {
  id: string;
  title: string;
  feeds: string[];
  layout?: BrewSection['layout'];
  depth?: BrewSection['depth'];
  maxItems?: number;
  private?: boolean;
}
export interface PublicSourceConfig {
  version: 1;
  name: string;
  timezone: string;
  sections: PublicSourceSection[];
}
const ownerKey = 'static_public_source_v1';
const sampleBase = 'https://tanzir71.github.io/brew/browser/';
function sourceUrl(value: string) {
  if (/^sample:(design|reading|engineering)$/.test(value))
    return new URL(`samples/${value.slice(7)}.json`, sampleBase).href;
  const url = publicHttpUrl(value);
  if (!url) throw new Error('Public sources must be uncredentialed public HTTP(S) feeds.');
  return url;
}

/** Actions owns a separate RSS-only cache. A private owner library is never opened for writes. */
export async function refreshPublicLibrary(
  filename: string,
  input: PublicSourceConfig,
  at = new Date(),
  fetcher = globalThis.fetch,
  aiEnvironment: AIEnvironment = process.env,
) {
  const ai = configureAI(aiEnvironment, ['byo'], fetcher);
  if (
    input?.version !== 1 ||
    !Array.isArray(input.sections) ||
    !input.sections.length ||
    input.sections.length > 50
  )
    throw new Error('Choose a version 1 public source configuration with 1–50 sections.');
  const urls = new Map<string, number>();
  for (const section of input.sections) {
    if (section.depth === 'brief' && !ai.status.configured)
      throw new Error(
        'Public Brief builds need an explicitly enabled BYO model. Set its Actions variables and API-key secret, or choose title, excerpt or full.',
      );
    if (!Array.isArray(section.feeds) || !section.feeds.length || section.feeds.length > 100)
      throw new Error('Each public section needs 1–100 RSS feeds.');
    for (const feed of section.feeds) urls.set(sourceUrl(feed), 0);
  }
  if (!Number.isFinite(at.getTime())) throw new Error('Invalid public build time.');
  const draft: BrewConfigDraft = {
    name: input.name,
    timezone: input.timezone,
    enabled: false,
    schedule: { kind: 'daily', time: '00:00' },
    delivery: { web: true, feed: true, publicCopy: true },
    sections: input.sections.map((section) => ({
      ...newBrewSection(section.id),
      title: section.title,
      sources: section.feeds.map(() => ({ kind: 'feed' as const, id: 1 })),
      onlyUnread: false,
      layout: section.layout ?? 'lead',
      depth: section.depth ?? 'excerpt',
      maxItems: section.maxItems ?? 5,
      private: section.private ?? false,
    })),
  };
  validateComposition(draft);
  if (fs.existsSync(filename)) {
    const existing = new Database(filename, { readonly: true, fileMustExist: true });
    try {
      if (
        (
          existing.prepare('SELECT value FROM settings WHERE key=?').get(ownerKey) as
            { value: string } | undefined
        )?.value !== '1' ||
        existing.prepare("SELECT 1 FROM feeds WHERE kind!='rss' LIMIT 1").get()
      )
        throw new Error('Use a separate public-source cache, never your private Brew library.');
    } finally {
      existing.close();
    }
  }
  const db = openDatabase(filename);
  try {
    db.sqlite.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(ownerKey, '1');
    db.sqlite.transaction(() => {
      for (const url of urls.keys()) {
        db.sqlite
          .prepare('INSERT INTO feeds(url,title,kind) VALUES(?,?,?) ON CONFLICT(url) DO NOTHING')
          .run(url, new URL(url).hostname, 'rss');
        urls.set(
          url,
          Number(
            (db.sqlite.prepare('SELECT id FROM feeds WHERE url=?').get(url) as { id: number }).id,
          ),
        );
      }
    })();
    const pipeline = new IngestPipeline(db);
    const localSamples = new Map(
      input.sections.flatMap((section) =>
        section.feeds
          .filter((feed) => feed.startsWith('sample:'))
          .map((feed) => [sourceUrl(feed), feed.slice(7)]),
      ),
    );
    const poller = new PollerService(
      db,
      async (url, init) => {
        const group = localSamples.get(String(url));
        return group
          ? new Response(JSON.stringify(sampleFeed(group, sampleBase, at)), {
              headers: { 'content-type': 'application/feed+json' },
            })
          : fetcher(url, init);
      },
      (feed, items) => pipeline.ingest(feed, items),
      () => at,
    );
    for (const id of urls.values()) {
      const result = await poller.pollFeedById(id);
      if (!result || result.outcome === 'error')
        throw new Error(
          'A public RSS source could not refresh. The previous published site is unchanged.',
        );
    }
    draft.sections.forEach((section, index) => {
      section.sources = input.sections[index]!.feeds.map((feed) => ({
        kind: 'feed',
        id: urls.get(sourceUrl(feed))!,
      }));
    });
    const service = new BrewService(
      db,
      { now: () => at, monotonic: () => performance.now() },
      { ai },
    );
    const existing = db.sqlite.prepare('SELECT id FROM brew_configs ORDER BY id LIMIT 1').get() as
      { id: number } | undefined;
    const config = existing
      ? service.updateComposition(existing.id, draft)!
      : service.createComposition(draft);
    const issue = await service.generateComposition(config.id);
    return { brewId: config.id, issueNumber: issue.issueNumber };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [configFile, cacheFile] = process.argv.slice(2);
    if (!configFile || !cacheFile)
      throw new Error('Use refresh.js public.json data/static-public/library.db');
    await refreshPublicLibrary(
      path.resolve(cacheFile),
      JSON.parse(fs.readFileSync(configFile, 'utf8')),
    );
    process.stdout.write(
      'Public RSS cache refreshed using the shared ingestion and composition services.\n',
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Public refresh failed.'}\n`);
    process.exitCode = 1;
  }
}
