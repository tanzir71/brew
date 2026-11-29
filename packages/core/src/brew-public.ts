import type { BrewConfig, BrewSnapshot, BrewSnapshotItem } from './types/brew.js';
import { briefForSection } from './briefs.js';
import { outputHtml } from './brew-output-content.js';

export interface PublicBrewProvenance {
  feeds: ReadonlyMap<number, 'rss' | 'newsletter'>;
  articles: ReadonlyMap<number, { feedId: number; kind: 'rss' | 'newsletter' }>;
}

/** Public links must never expose owner endpoints or credentialed/private hosts. */
export function publicHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === '::1' ||
      host === '::' ||
      host.startsWith('::ffff:') ||
      /^(?:fc|fd|fe[89ab])[\da-f]*:/i.test(host)
    )
      return null;
    const parts = host.split('.').map(Number);
    if (parts.length === 4 && parts.every((part) => Number.isInteger(part))) {
      const [a, b] = parts;
      if (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        a! >= 224 ||
        (a === 100 && b! >= 64 && b! <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b! >= 16 && b! <= 31) ||
        (a === 192 && b === 168)
      )
        return null;
    }
    if (/^\/api(?:\/|$)/i.test(url.pathname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function publicBody(
  value: string | null | undefined,
  images: boolean,
  imageUrl: (url: string) => string | null,
): string | null {
  return outputHtml(value, { local: false, images, imageUrl, linkUrl: publicHttpUrl }) || null;
}

/** Apply privacy once, before HTML, twins, feeds, metadata or Pagefind see content. */
export function publicBrewSnapshot(
  snapshot: BrewSnapshot,
  current: BrewConfig,
  provenance: PublicBrewProvenance,
  privateSections: ReadonlySet<string> = new Set(),
  imageUrl: (url: string) => string | null = publicHttpUrl,
): { snapshot: BrewSnapshot; privateSections: number } | null {
  if (current.delivery.publicCopy !== true) return null;
  const currentIds = new Set(current.sections.map((section) => section.id));
  const privateIds = new Set(
    current.sections
      .filter(
        (section) =>
          section.private ||
          section.sources.some(
            (source) =>
              source.kind === 'newsletters' ||
              (source.kind === 'feed' && provenance.feeds.get(source.id!) === 'newsletter'),
          ),
      )
      .map((section) => section.id),
  );
  let omitted = 0;
  const sections = snapshot.sections.flatMap((section) => {
    const newsletterSource = section.sources.some(
      (source) =>
        source.kind === 'newsletters' ||
        (source.kind === 'feed' && provenance.feeds.get(source.id!) === 'newsletter'),
    );
    if (
      !currentIds.has(section.id) ||
      section.private ||
      privateIds.has(section.id) ||
      privateSections.has(section.id) ||
      newsletterSource
    ) {
      omitted++;
      return [];
    }
    if (
      !['items', 'note', 'divider'].includes(section.kind) ||
      !['lead', 'magazine', 'grid', 'headlines'].includes(section.layout) ||
      !['title', 'excerpt', 'full', 'brief'].includes(section.depth)
    )
      throw new Error('Invalid public section metadata.');
    const items: BrewSnapshotItem[] = section.items.flatMap((item) => {
      const known = provenance.articles.get(item.id);
      const feedKind = item.feedId === undefined ? undefined : provenance.feeds.get(item.feedId);
      if (
        item.newsletter ||
        item.sourceKind === 'newsletter' ||
        known?.kind === 'newsletter' ||
        feedKind === 'newsletter'
      )
        return [];
      // Older snapshots without surviving provenance remain private, rather than
      // guessing that a deleted sender/article was a public RSS story.
      const sourceIsPublic =
        item.sourceKind === 'rss' ||
        feedKind === 'rss' ||
        known?.kind === 'rss' ||
        (section.sources.length === 1 &&
          section.sources[0]?.kind === 'feed' &&
          provenance.feeds.get(section.sources[0].id!) === 'rss');
      if (!sourceIsPublic) return [];
      return [
        {
          id: item.id,
          feedId: item.feedId ?? known?.feedId,
          title: item.title,
          url: publicHttpUrl(item.url) ?? '',
          author: item.author,
          feedTitle: item.feedTitle,
          publishedAt: item.publishedAt,
          readTimeMinutes: item.readTimeMinutes,
          readAt: null,
          imageUrl: section.images && item.imageUrl ? imageUrl(item.imageUrl) : null,
          summaryHtml: publicBody(item.summaryHtml, section.images, imageUrl),
          ...(section.depth === 'full'
            ? { contentHtml: publicBody(item.contentHtml, section.images, imageUrl) }
            : {}),
        },
      ];
    });
    if (section.kind === 'items' && !items.length && section.items.length) {
      omitted++;
      return [];
    }
    const brief = briefForSection({ ...section, items });
    return [
      {
        id: section.id,
        kind: section.kind,
        title: section.title,
        layout: section.layout,
        depth: section.depth === 'brief' && !brief ? 'excerpt' : section.depth,
        ...(brief ? { brief } : {}),
        images: section.images,
        maxItems: section.maxItems,
        onlyUnread: false,
        sort: section.sort,
        sources: [],
        items,
        matchingItems: items.length,
        eligibleItems: items.length,
        ...(section.kind === 'note'
          ? { noteHtml: publicBody(section.noteHtml, section.images, imageUrl) ?? '' }
          : {}),
      },
    ];
  });
  return {
    snapshot: {
      version: 2,
      id: snapshot.id,
      issueNumber: snapshot.issueNumber,
      brewConfigId: snapshot.brewConfigId,
      configName: snapshot.configName,
      generatedAt: snapshot.generatedAt,
      timezone: snapshot.timezone,
      scrollPosition: 0,
      sections,
    },
    privateSections: omitted,
  };
}
