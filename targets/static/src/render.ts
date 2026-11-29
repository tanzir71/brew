import {
  escapeOutputHtml as e,
  outputHtml,
} from '../../../packages/core/src/brew-output-content.js';
import type { BrewIssueDocument } from '../../../packages/core/src/types/outputs.js';
import { briefHtml } from '../../../packages/core/src/brief-output.js';
import type { PublishedBrew, PublishOptions } from './model.js';

export interface SiteView {
  options: PublishOptions;
  base: URL;
  builtAt: string;
  brews: PublishedBrew[];
}
const href = (site: SiteView, file: string) => new URL(file, site.base).pathname;
const icon = (site: SiteView, name: string, size: number) =>
  `<img src="${e(href(site, `assets/${name}.svg`))}" alt="" width="${size}" height="${size}">`;
const wordmark = (site: SiteView) =>
  `<a class="pub-wordmark" href="https://tanzir71.github.io/brew/" aria-label="Brew home">Brew<img src="${e(href(site, 'assets/brand-point.svg'))}" width="5" height="10" alt=""></a>`;
const issuePath = (brew: PublishedBrew, number: number) => `b/${brew.slug}/${number}.html`;
const ownedImage = (site: SiteView, value: string) => {
  try {
    const url = new URL(value);
    return (
      url.origin === site.base.origin && url.pathname.startsWith(site.base.pathname + 'assets/')
    );
  } catch {
    return false;
  }
};
const webBody = (site: SiteView, body: string) =>
  outputHtml(body, {
    images: true,
    local: false,
    imageUrl: (value) => (ownedImage(site, value) ? value : null),
    inlineStyles: false,
  });

function frame(
  site: SiteView,
  title: string,
  current: PublishedBrew | undefined,
  issue: BrewIssueDocument | undefined,
  body: string,
) {
  const siteTitle = site.options.title ?? current?.name ?? 'Brew';
  const currentFile = current && issue ? `b/${current.slug}/${issue.issueNumber}` : 'index';
  const endpoints = [
    ['llms.txt', 'what this site is and where things live'],
    [`${currentFile}.md`, 'this issue as Markdown'],
    [`${currentFile}.json`, 'this issue as JSON'],
    [current ? `b/${current.slug}.atom` : 'feed.atom', 'every issue as a feed'],
  ];
  const atom = current ? `b/${current.slug}.atom` : 'feed.atom';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' https: http:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'self'">
<title>${e(title)} · ${e(siteTitle)}</title><link rel="stylesheet" href="${e(href(site, 'assets/tokens.css'))}"><link rel="stylesheet" href="${e(href(site, 'assets/published.css'))}"><link rel="alternate" type="application/atom+xml" href="${e(href(site, atom))}"><link rel="alternate" type="text/markdown" href="${e(href(site, `${currentFile}.md`))}"><link rel="alternate" type="application/json" href="${e(href(site, `${currentFile}.json`))}"><script src="${e(href(site, 'assets/published.js'))}" type="module"></script></head>
<body data-site-base="${e(site.base.pathname)}"><a class="pub-skip" href="#content">Skip to this Brew</a>
<header class="pub-header"><a class="pub-owner" href="${e(href(site, 'index.html'))}"><span class="pub-avatar pub-owner-avatar" aria-hidden="true">${e([...siteTitle][0] ?? 'B')}</span><span><strong>${e(siteTitle)}</strong><span class="pub-host">${e(site.base.host + site.base.pathname.replace(/\/$/, ''))}</span></span></a><nav aria-label="Published Brew"><a href="${e(href(site, 'archive.html'))}">Archive</a><a href="${e(href(site, `${currentFile}.md`))}">Markdown</a><a href="${e(href(site, `${currentFile}.json`))}">JSON</a><a href="${e(href(site, 'llms.txt'))}">llms.txt</a><a class="pub-follow" href="${e(href(site, atom))}">${icon(site, 'rss', 14)}Follow with a feed reader</a></nav></header>
<aside class="pub-notice" aria-label="Read-only notice"><span class="pub-badge">${icon(site, 'badge-dot', 6)}Read-only</span><p>A static copy${site.options.schedule ? `, rebuilt ${e(site.options.schedule)}` : ''}. Last built <time datetime="${e(site.builtAt)}">${e(new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(site.builtAt)))} UTC</time>.</p><a href="https://tanzir71.github.io/brew/">What is Brew?</a></aside>
<main id="content" class="pub-column" tabindex="-1">${body}</main>
<footer class="pub-footer"><div>${wordmark(site)}<p>This page is plain HTML. What you’ve read is remembered in this browser only.</p><a href="https://github.com/tanzir71/brew">Make your own Brew</a><p id="read-feedback" role="status"></p></div><section aria-label="For agents and feed readers"><h2>For agents and feed readers</h2><dl>${endpoints.map(([file, description]) => `<div><dt><a href="${e(href(site, file!))}">${e('/' + file!)}</a></dt><dd>${e(description!)}</dd></div>`).join('')}</dl></section></footer></body></html>`;
}

export function renderPublicIssue(
  site: SiteView,
  brew: PublishedBrew,
  issue: BrewIssueDocument,
  privateSections: number,
) {
  const date = new Date(issue.generatedAt);
  const sourceIds = new Map(
    brew.issues
      .find((value) => value.snapshot.issueNumber === issue.issueNumber)
      ?.snapshot.sections.flatMap((section) =>
        section.items.map((item) => [item.id, item.feedId] as const),
      ) ?? [],
  );
  const archive = [...brew.issues].sort((a, b) => a.snapshot.issueNumber - b.snapshot.issueNumber);
  const index = archive.findIndex((value) => value.snapshot.issueNumber === issue.issueNumber);
  const start = Math.max(0, Math.min(index - 2, archive.length - 5));
  const visible = archive.slice(start, start + 5);
  const arrow = (direction: -1 | 1) => {
    const target = archive[index + direction];
    return target
      ? `<a class="pub-archive-arrow" aria-label="${direction < 0 ? 'Previous' : 'Next'} issue" href="${e(href(site, issuePath(brew, target.snapshot.issueNumber)))}">${icon(site, direction < 0 ? 'chevron-left' : 'chevron-right', 16)}</a>`
      : `<span class="pub-archive-arrow" aria-hidden="true">${icon(site, direction < 0 ? 'chevron-left' : 'chevron-right', 16)}</span>`;
  };
  const strip = `<nav class="pub-archive" aria-label="Issue archive">${arrow(-1)}${visible
    .map(({ snapshot }) => {
      const d = new Date(snapshot.generatedAt);
      return `<a ${snapshot.issueNumber === issue.issueNumber ? 'aria-current="page" ' : ''}href="${e(href(site, issuePath(brew, snapshot.issueNumber)))}"><span>${e(new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: snapshot.timezone }).format(d))}</span><strong>${e(new Intl.DateTimeFormat('en-GB', { day: 'numeric', timeZone: snapshot.timezone }).format(d))}</strong></a>`;
    })
    .join(
      '',
    )}${arrow(1)}<span class="pub-issue-count">${brew.issues.length} ${brew.issues.length === 1 ? 'issue' : 'issues'}</span></nav>`;
  const privateNotice = privateSections
    ? `<aside class="pub-private" aria-label="Publication privacy">${icon(site, 'lock', 14)}<p>${privateSections === 1 ? 'One private section isn’t' : `${privateSections} private sections aren’t`} published. Newsletters never leave your Brew.</p></aside>`
    : '';
  const sections = issue.sections
    .map((section, sectionIndex) => {
      const sectionHeading = `<div class="pub-section-heading"><h2>${e(section.title)}</h2>${section.kind === 'items' ? `<span>${section.items.length} ${section.items.length === 1 ? 'story' : 'stories'}</span>` : ''}</div>`;
      if (section.kind === 'divider') return `<hr>${sectionHeading}`;
      if (section.kind === 'note')
        return `<section class="pub-section">${sectionHeading}<div class="pub-body">${webBody(site, section.noteHtml ?? '')}</div></section>`;
      const articles = section.items
        .map((item, index) => {
          const key = item.url
            ? `url:${item.url}`
            : `story:${JSON.stringify([item.publishedAt, item.title, item.feedTitle])}`;
          const link = (text: string) =>
            item.url
              ? `<a href="${e(item.url)}" data-read-key="${e(key)}" target="_blank" rel="noopener noreferrer">${text}</a>`
              : text;
          const image = item.imageUrl
            ? ownedImage(site, item.imageUrl)
              ? `<img class="pub-story-image" src="${e(item.imageUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
              : `<button class="pub-load-image pub-story-image" type="button" data-image-url="${e(item.imageUrl)}">Load image from ${e(new URL(item.imageUrl).hostname)}</button>`
            : '';
          const sourceId =
            sourceIds.get(item.id) ??
            [...item.feedTitle].reduce((sum, char) => sum + char.codePointAt(0)!, 0);
          const tone = Number.isSafeInteger(sourceId) ? (Math.abs(sourceId) % 8) + 1 : 2;
          const source = `<div class="pub-source"><span class="pub-avatar" data-tone="${tone}" aria-hidden="true">${e([...item.feedTitle][0] ?? 'B')}</span><span>${e(item.feedTitle)} · ${item.readTimeMinutes} min${section.layout === 'lead' && index === 0 ? ' read' : ''}</span></div>`;
          const body =
            section.depth === 'full' ? (item.contentHtml ?? item.summaryHtml) : item.summaryHtml;
          return `<article class="pub-story${index === 0 ? ' pub-first' : ''}" data-read-item="${e(key)}">${image}<div class="pub-story-content">${section.layout === 'headlines' ? '' : source}<h3>${link(e(item.title))}</h3>${section.layout === 'headlines' ? `<p class="pub-headline-source">${e(item.feedTitle)}</p>` : body ? `<div class="pub-body">${webBody(site, body)}</div>` : ''}</div></article>`;
        })
        .join('');
      return `<section class="pub-section" data-layout="${e(section.layout)}">${sectionHeading}${briefHtml(section)}<div class="pub-stories">${articles || '<p>No public stories in this section.</p>'}</div></section>${sectionIndex === 0 ? privateNotice : ''}`;
    })
    .join('');
  return frame(
    site,
    `${issue.configName} · No. ${issue.issueNumber}`,
    brew,
    issue,
    `<div class="pub-masthead" data-pagefind-ignore><p class="pub-date">${e(new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: issue.timezone }).format(date))} · No. ${issue.issueNumber}</p><h1>${e(issue.configName)}</h1>${site.options.description ? `<p class="pub-lede">${e(site.options.description)}</p>` : ''}${strip}</div><div data-pagefind-body>${sections || privateNotice || '<p>No public sections in this issue.</p>'}</div>`,
  );
}

export function renderPublicArchive(site: SiteView) {
  const body = `<h1>Archive</h1><form class="pub-search" role="search"><label for="pub-query">Search public issues</label><div><input id="pub-query" type="search" name="q" autocomplete="off"><button type="submit">Search</button></div><p role="status" id="search-status"></p><ul id="search-results"></ul></form>${site.brews.map((brew) => `<section><h2>${e(brew.name)}</h2><ol class="pub-archive-list">${brew.issues.map(({ snapshot }) => `<li><a href="${e(href(site, issuePath(brew, snapshot.issueNumber)))}">${e(snapshot.configName)} · No. ${snapshot.issueNumber}</a><time datetime="${e(snapshot.generatedAt)}">${e(new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: snapshot.timezone }).format(new Date(snapshot.generatedAt)))}</time></li>`).join('')}</ol></section>`).join('') || '<p>No Brews have been made public.</p>'}`;
  return frame(site, 'Archive', undefined, undefined, body);
}
export function renderEmptySite(site: SiteView, brew?: PublishedBrew) {
  return frame(
    site,
    brew?.name ?? 'Brew',
    brew,
    undefined,
    `<h1>${e(brew?.name ?? 'Brew')}</h1><p>No public issues yet.</p>`,
  );
}
