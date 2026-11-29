import { expect, it } from 'vitest';
import { publicBrewSnapshot, publicHttpUrl } from './src/brew-public.js';
import { renderBrewOutputs, renderBrewAtom } from './src/brew-outputs.js';
import { makeBrief } from './src/briefs.js';
import type {
  BrewConfig,
  BrewSnapshot,
  BrewSnapshotItem,
  BrewSnapshotSection,
} from './src/types/brew.js';

const article = (id: number, extra: Partial<BrewSnapshotItem> = {}): BrewSnapshotItem => ({
  id,
  feedId: 1,
  sourceKind: 'rss',
  title: `Public article ${id}`,
  url: `https://example.com/story/${id}`,
  author: null,
  feedTitle: 'Public source',
  readTimeMinutes: 2,
  readAt: null,
  summaryHtml: '<p>A public summary.</p>',
  imageUrl: null,
  publishedAt: '2026-11-25T01:00:00.000Z',
  ...extra,
});
const section = (
  id: string,
  items: BrewSnapshotItem[],
  extra: Partial<BrewSnapshotSection> = {},
): BrewSnapshotSection => ({
  id,
  title: id,
  kind: 'items',
  sources: [{ kind: 'today' }],
  layout: 'lead',
  depth: 'excerpt',
  images: true,
  maxItems: 20,
  onlyUnread: false,
  sort: 'newest',
  matchingItems: items.length,
  eligibleItems: items.length,
  items,
  ...extra,
});
const issue = (sections: BrewSnapshotSection[]): BrewSnapshot => ({
  version: 2,
  id: 214,
  issueNumber: 214,
  brewConfigId: 1,
  configName: 'Morning',
  generatedAt: '2026-11-25T01:00:00.000Z',
  timezone: 'UTC',
  scrollPosition: 555,
  sections,
});
const config = (sections: BrewSnapshotSection[], publicCopy = true): BrewConfig => ({
  id: 1,
  name: 'Morning',
  enabled: true,
  createdAt: '2026-11-19T01:00:00.000Z',
  scheduleCron: '0 7 * * 1-5',
  timezone: 'UTC',
  schedule: { kind: 'weekdays', time: '07:00' },
  delivery: {
    web: true,
    feed: true,
    publicCopy,
    email: { to: 'private-recipient@example.test' },
    webhook: { url: 'https://private-hook.example.test/token' },
  },
  sections,
});
const provenance = {
  feeds: new Map<number, 'rss' | 'newsletter'>([
    [1, 'rss'],
    [2, 'newsletter'],
  ]),
  articles: new Map([
    [1, { feedId: 1, kind: 'rss' as const }],
    [2, { feedId: 2, kind: 'newsletter' as const }],
  ]),
};

it('removes a whole derived Brief when any supplied source becomes private, including an uncited source', () => {
  const items = [article(1), article(2, { feedId: 2 })];
  const rows = items.map((item) => ({
    ...item,
    feedId: item.feedId!,
    author: '',
    feed: item.feedTitle,
    folder: '',
    folderId: null,
    body: 'Source content.',
    content: 'Source content.',
    publishedAt: new Date(item.publishedAt).getTime(),
    readAt: null,
  }));
  const brief = makeBrief(
    'a'.repeat(64),
    { provider: 'byo', model: 'test-model' },
    rows,
    [{ text: 'Vaultbriefsaffron stays private.', citations: [1] }],
    '2026-11-29T07:00:00Z',
  );
  const sections = [section('mixed', items, { depth: 'brief', brief })];
  const original = issue(sections);
  const projected = publicBrewSnapshot(original, config(sections), provenance)!;
  expect(projected.snapshot.sections[0]?.brief).toBeUndefined();
  expect(projected.snapshot.sections[0]?.depth).toBe('excerpt');
  for (const output of Object.values(renderBrewOutputs(projected.snapshot)))
    expect(output).not.toContain('Vaultbriefsaffron');
  const publicSources = {
    feeds: new Map([
      [1, 'rss' as const],
      [2, 'rss' as const],
    ]),
    articles: new Map([
      [1, { feedId: 1, kind: 'rss' as const }],
      [2, { feedId: 2, kind: 'rss' as const }],
    ]),
  };
  const allowed = publicBrewSnapshot(original, config(sections), publicSources)!;
  expect(allowed.snapshot.sections[0]?.brief).toEqual(brief);
  expect(renderBrewOutputs(allowed.snapshot).web).toContain('Vaultbriefsaffron');
  expect(original.sections[0]?.brief).toEqual(brief);
});

it('requires explicit publication and never mutates the private snapshot', () => {
  const sections = [section('public', [article(1)])],
    snapshot = issue(sections),
    before = JSON.stringify(snapshot);
  expect(publicBrewSnapshot(snapshot, config(sections, false), provenance)).toBeNull();
  const projected = publicBrewSnapshot(snapshot, config(sections), provenance)!;
  expect(JSON.stringify(snapshot)).toBe(before);
  expect(projected.snapshot.scrollPosition).toBe(0);
  expect(projected.snapshot.sections[0]!.sources).toEqual([]);
});
it('excludes private sections and every newsletter provenance before all shared output formats', () => {
  const sections = [
    section('public', [
      article(1),
      article(2, { newsletter: { cleaning: null }, title: 'vaultsaffron letter' }),
    ]),
    section('vaultsaffron hidden note', [], {
      kind: 'note',
      private: true,
      noteHtml: '<p>vaultsaffron note</p>',
    }),
    section('vaultsaffron letters', [article(3, { feedId: 2, title: 'vaultsaffron sender' })], {
      sources: [{ kind: 'feed', id: 2 }],
    }),
  ];
  const projected = publicBrewSnapshot(issue(sections), config(sections), provenance)!;
  expect(projected.privateSections).toBe(2);
  expect(projected.snapshot.sections[0]!.items.map((item) => item.id)).toEqual([1]);
  for (const value of Object.values(renderBrewOutputs(projected.snapshot))) {
    expect(value).toContain('Public article 1');
    expect(value).not.toMatch(
      /vaultsaffron|private-recipient|private-hook|scrollPosition|sourceKind/,
    );
  }
});
it('applies current privacy to historical snapshots and preserves proven frozen RSS content after deletion', () => {
  const sections = [section('kept', [article(1)]), section('now-private', [article(4)])];
  const current = config([sections[0]!, { ...sections[1]!, private: true }]);
  const projected = publicBrewSnapshot(issue(sections), current, {
    feeds: new Map(),
    articles: new Map(),
  })!;
  expect(projected.snapshot.sections.map((s) => s.id)).toEqual(['kept']);
  expect(projected.snapshot.sections[0]!.items[0]!.title).toBe('Public article 1');
});
it('does not guess the privacy of unproven older stories or reinterpret a frozen newsletter as RSS', () => {
  const sections = [
    section('mixed', [
      article(1, { sourceKind: undefined, feedId: undefined }),
      article(2, { sourceKind: 'newsletter' }),
      article(3, { sourceKind: 'rss' }),
    ]),
  ];
  const result = publicBrewSnapshot(issue(sections), config(sections), {
    feeds: new Map(),
    articles: new Map(),
  })!;
  expect(result.snapshot.sections[0]!.items.map((item) => item.id)).toEqual([3]);
});
it('does not republish a revoked historical section after it is removed from the current composition', () => {
  const sections = [section('kept', [article(1)]), section('removed', [article(4)])];
  const result = publicBrewSnapshot(issue(sections), config([sections[0]!]), provenance)!;
  expect(result.privateSections).toBe(1);
  expect(result.snapshot.sections.map((value) => value.id)).toEqual(['kept']);
});
it('uses target-owned canonical URLs and safe public images without private proxy links', () => {
  const sections = [
    section('public', [
      article(1, {
        imageUrl: 'https://images.example.com/lead.png',
        summaryHtml:
          '<p><em>Public</em><a href="http://localhost/api/private">link</a><img src="http://127.0.0.1/private.png"></p>',
      }),
    ]),
  ];
  const projected = publicBrewSnapshot(issue(sections), config(sections), provenance)!;
  const outputs = renderBrewOutputs(projected.snapshot, {
    baseUrl: 'https://reader.example.com',
    imageUrl: publicHttpUrl,
    urls: {
      brew: () => 'https://reader.example.com/project/b/morning/index.html',
      issue: () => 'https://reader.example.com/project/b/morning/214.html',
      feed: (_id, format) => `https://reader.example.com/project/b/morning.${format}`,
    },
  });
  expect(outputs.feed).toContain('https://reader.example.com/project/b/morning/214.html');
  expect(outputs.jsonFeed).toContain('https://reader.example.com/project/b/morning.json');
  expect(outputs.markdown).toContain('https://images.example.com/lead.png');
  expect(outputs.json).not.toMatch(/localhost|127\.0\.0\.1|\/api\/img/);
  expect(
    renderBrewAtom({ id: 1, name: 'Morning', updatedAt: projected.snapshot.generatedAt }, [
      projected.snapshot,
    ]),
  ).toContain('Public article 1');
});
it('rejects mapped loopback, local and credentialed URLs in public links', () => {
  for (const url of [
    'http://[::ffff:127.0.0.1]/x',
    'http://[::ffff:7f00:1]/x',
    'http://100.64.0.1/x',
    'http://10.0.0.1/x',
    'https://user:secret@example.com/x',
    'https://example.com/api/private',
  ])
    expect(publicHttpUrl(url)).toBeNull();
  expect(publicHttpUrl('https://example.com/public')).toBe('https://example.com/public');
});
