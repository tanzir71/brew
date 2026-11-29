import { expect, it, vi } from 'vitest';
import type { BrewCandidate } from './src/ports.js';
import {
  briefClusters,
  briefInput,
  briefId,
  readBriefResponse,
  makeBrief,
  briefCache,
  restoreBrief,
  briefForSection,
  BRIEF_INSTRUCTIONS,
} from './src/briefs.js';
import { AI_REQUEST_BYTES } from './src/ai-provider.js';

const source = (
  id: number,
  title: string,
  content: string,
  url = `https://source.test/${id}`,
): BrewCandidate => ({
  id,
  title,
  content,
  url,
  feedId: id,
  feed: 'Source ' + id,
  folder: '',
  folderId: null,
  author: '',
  body: content,
  summaryHtml: null,
  imageUrl: null,
  publishedAt: 1000,
  readAt: null,
});
const rows = [
  source(
    11,
    'SQLite adds concurrent database writes',
    'SQLite concurrent database writes arrive in the new release.',
  ),
  source(
    12,
    'Concurrent database writes arrive in SQLite',
    'The new SQLite release adds concurrent database writes.',
  ),
  source(
    13,
    'Cities plant trees to cool streets',
    'Researchers measured lower street temperatures near trees.',
  ),
];
const port = {
  provider: 'byo' as const,
  model: 'test-model',
  cacheIdentity: 'https://models.test/v1/chat/completions',
  generate: vi.fn(),
};

it('groups overlapping reporting while retaining distinct developments and section source numbering', () => {
  expect(briefClusters(rows)).toEqual([[1, 2], [3]]);
  expect(
    briefClusters([
      { ...rows[0]!, url: '' },
      { ...rows[2]!, url: '' },
    ]),
  ).toEqual([[1], [2]]);
  expect(
    briefClusters([
      rows[0]!,
      source(
        14,
        'A different headline',
        'Different words.',
        rows[0]!.url + '?utm_source=reader#story',
      ),
    ]),
  ).toEqual([[1, 2]]);
  const prepared = briefInput('Today', rows);
  expect(JSON.parse(prepared.input).clusters).toEqual([[1, 2], [3]]);
  expect(BRIEF_INSTRUCTIONS).toContain('Combine overlapping reporting');
  expect(briefInput('Today', rows)).toEqual(prepared);
  expect(port.generate).not.toHaveBeenCalled();
});
it('bounds multilingual and heavily escaped source excerpts without silently omitting a source', () => {
  const many = Array.from({ length: 100 }, (_, index) =>
    source(index + 1, '東京の新しい研究 ' + index, '東京の研究 "quoted" \\ details '.repeat(1200)),
  );
  const request = briefInput('World', many);
  expect(new TextEncoder().encode(BRIEF_INSTRUCTIONS + request.input).length).toBeLessThanOrEqual(
    AI_REQUEST_BYTES,
  );
  const supplied = JSON.parse(request.input).sources;
  expect(supplied).toHaveLength(100);
  expect(
    supplied.every(
      (row: { excerpt: string }) => row.excerpt.length > 0 && !row.excerpt.includes('�'),
    ),
  ).toBe(true);
});
it.each([
  { sentences: [{ text: 'A fact.', citations: [] }] },
  { sentences: [{ text: 'A fact.', citations: [4] }] },
  { sentences: [{ text: 'A fact.', citations: [1, 1] }] },
  { sentences: [{ text: 'One fact. Another fact.', citations: [1] }] },
  { sentences: [{ text: 'A fact [99].', citations: [1] }] },
  { sentences: [{ text: 'See https://foreign.test/.', citations: [1] }] },
  { sentences: [{ text: '<script>Bad.</script>', citations: [1] }] },
  { sentences: [{ text: 'A fragment', citations: [1] }] },
  { sentences: [{ text: 'A fact.', citations: [1] }], extra: 'Uncited claim.' },
])('rejects uncited, foreign or ambiguous output before it can become a Brief: %j', (value) => {
  expect(() => readBriefResponse(JSON.stringify(value), rows)).toThrow(/valid source citations/);
});
it('keeps every sentence individually cited and maps only supplied numbers back to real section items', () => {
  const response = JSON.stringify({
    sentences: [
      { text: 'SQLite adds concurrent database writes.', citations: [2, 1] },
      { text: 'Trees reduce street temperatures.', citations: [3] },
    ],
  });
  const completed = readBriefResponse(response, rows);
  const brief = makeBrief('cache', port, rows, completed, '2026-11-29T07:00:00Z');
  expect(brief.sentences.map((sentence) => sentence.citations)).toEqual([[1, 2], [3]]);
  expect(brief.citations.map((citation) => citation.articleId)).toEqual([11, 12, 13]);
  expect(brief.contentMd).toBe(
    'SQLite adds concurrent database writes\\. [1] [2] Trees reduce street temperatures\\. [3]',
  );
  expect(brief.sourceIds).toEqual([11, 12, 13]);
  expect(restoreBrief(briefCache(brief), 'cache', port, rows)).toEqual(brief);
  expect(() =>
    restoreBrief(
      { ...briefCache(brief), contentMd: 'Uncited altered result.' },
      'cache',
      port,
      rows,
    ),
  ).toThrow();
  expect(() =>
    restoreBrief(briefCache(brief), 'cache', port, [rows[0]!, rows[1]!, { ...rows[2]!, id: 999 }]),
  ).toThrow();
});
it('separates cache identities by provider destination, model, supplied IDs and exact deterministic input', async () => {
  const input = briefInput('Today', rows).input;
  const id = await briefId(port, input, [11, 12, 13]);
  expect(await briefId({ ...port }, input, [11, 12, 13])).toBe(id);
  for (const [other, text, ids] of [
    [{ ...port, cacheIdentity: 'https://other.test/v1/chat/completions' }, input, [11, 12, 13]],
    [{ ...port, model: 'another-model' }, input, [11, 12, 13]],
    [port, input + ' ', [11, 12, 13]],
    [port, input, [11, 12, 14]],
  ] as const)
    expect(await briefId(other, text, ids)).not.toBe(id);
});

it('revalidates frozen imported Brief provenance, citations and content before rendering', () => {
  const brief = makeBrief(
    'a'.repeat(64),
    port,
    rows,
    readBriefResponse(
      JSON.stringify({ sentences: [{ text: 'SQLite gains concurrent writes.', citations: [1] }] }),
      rows,
    ),
    '2026-11-29T07:00:00Z',
  );
  const section = { kind: 'items', depth: 'brief', items: rows, brief };
  expect(briefForSection(section)).toEqual(brief);
  for (const altered of [
    { ...section, items: rows.slice(0, 2) },
    { ...section, depth: 'excerpt' },
    { ...section, brief: { ...brief, contentMd: 'Uncited claim.' } },
    { ...section, brief: { ...brief, citations: [{ number: 1, articleId: 999 }] } },
    { ...section, brief: { ...brief, clusters: [[11, 12]] } },
    { ...section, brief: { ...brief, sentences: [{ text: 'Uncited claim.', citations: [] }] } },
  ])
    expect(briefForSection(altered)).toBeUndefined();
});
