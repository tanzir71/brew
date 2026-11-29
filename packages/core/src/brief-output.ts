import { briefForSection } from './briefs.js';
import { escapeOutputHtml, escapeMarkdown } from './brew-output-content.js';
import type { BrewIssueDocument } from './types/outputs.js';

type Section = BrewIssueDocument['sections'][number];
export function briefHtml(section: Section): string {
  const brief = briefForSection(section);
  if (!brief) return '';
  const items = new Map(section.items.map((item) => [item.id, item]));
  const reference = (number: number) => {
    const citation = brief.citations.find((value) => value.number === number)!;
    const item = items.get(citation.articleId)!;
    return item.url
      ? `<a href="${escapeOutputHtml(item.url)}" aria-label="Source ${number}: ${escapeOutputHtml(item.title)}">[${number}]</a>`
      : `<span>[${number}]</span>`;
  };
  const paragraph = brief.sentences
    .map(
      (sentence) =>
        `${escapeOutputHtml(sentence.text)} ${sentence.citations.map(reference).join(' ')}`,
    )
    .join(' ');
  const sources = brief.citations
    .map((citation) => {
      const item = items.get(citation.articleId)!;
      const label = `${citation.number} · ${escapeOutputHtml(item.feedTitle)} — ${escapeOutputHtml(item.title)}`;
      return `<li>${item.url ? `<a href="${escapeOutputHtml(item.url)}">${label}</a>` : label}</li>`;
    })
    .join('');
  return `<aside class="brew-brief-output" aria-label="Brief"><h3>Brief</h3><p>${paragraph}</p><ul aria-label="Brief sources">${sources}</ul></aside>`;
}
export function briefText(section: Section, markdown: boolean): string {
  const brief = briefForSection(section);
  if (!brief) return '';
  const items = new Map(section.items.map((item) => [item.id, item]));
  const paragraph = brief.sentences
    .map(
      (sentence) =>
        `${markdown ? escapeMarkdown(sentence.text) : sentence.text} ${sentence.citations
          .map((number) => {
            const item = items.get(
              brief.citations.find((citation) => citation.number === number)!.articleId,
            )!;
            return markdown && item.url ? `[${number}](<${item.url}>)` : `[${number}]`;
          })
          .join(' ')}`,
    )
    .join(' ');
  const sources = brief.citations
    .map((citation) => {
      const item = items.get(citation.articleId)!;
      const label = `${citation.number} · ${item.feedTitle} — ${item.title}`;
      return markdown
        ? `${escapeMarkdown(label)}${item.url ? ` · [Source](<${item.url}>)` : ''}`
        : `${label}${item.url ? `\n${item.url}` : ''}`;
    })
    .join('\n');
  return `${markdown ? '### ' : ''}Brief\n\n${paragraph}\n\n${sources}`;
}
