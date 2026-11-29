import type { ArticleSummary } from './types/api.js';
import type { BrewConfig, BrewConfigDraft, BrewItem, BrewSnapshot } from './types/legacy-brew.js';
import type { RuleAction, RuleDraft, RuleLogRecord, RuleRecord } from './types/rules.js';
export type { AIPort } from './types/ai.js';

export interface ClockPort {
  now(): Date;
  monotonic(): number;
}
export interface FetchPort {
  fetch: typeof globalThis.fetch;
}
export interface HashPort {
  sha1(value: string): string;
}
export type AsyncHashPort = AsyncPort<HashPort>;
export interface RegexResult {
  matched: boolean;
  timedOut: boolean;
  error?: string;
}
export interface RegexPort {
  test(pattern: string, value: string, timeoutMs?: number): Promise<RegexResult>;
  testMany?(
    pattern: string,
    values: string[],
    timeoutMs?: number,
  ): Promise<{ matches: boolean[]; timedOut: boolean; error?: string }>;
}
export interface NotificationPort {
  notify(article: { id: number; title: string; url: string }): void | Promise<void>;
}

export interface ArticleContext {
  id: number;
  title: string;
  content: string;
  author: string;
  url: string;
  feedId: number;
  feed: string;
  folderId: number | null;
  folder: string;
}
export interface ArticleChanges {
  starredAt?: Date;
  readAt?: Date;
  hidden?: boolean;
  highlightColor?: string;
  featuredInBrew?: boolean;
  excludedFromBrew?: boolean;
  featuredBrewIds?: number[];
  clearBrewFeatures?: boolean;
}
export interface ActionResult {
  type: RuleAction['type'];
  ok: boolean;
  error?: string;
  brewConfigId?: number;
}
export type RuleTagAction = Extract<RuleAction, { type: 'add_tag' | 'remove_tag' }>;
export interface RuleCommit {
  ruleId: number;
  articleId: number;
  changes: ArticleChanges;
  results: ActionResult[];
}
export interface RuleStoragePort {
  hasBrewConfig?(id: number): boolean;
  context(id: number): ArticleContext | null;
  contexts(ids: number[]): RuleCandidate[];
  definitions(): RuleRecord[];
  list(now: Date): RuleRecord[];
  create(draft: RuleDraft & { position: number }): number;
  update(id: number, draft: RuleDraft, now: Date): boolean;
  delete(id: number): boolean;
  addTag(articleId: number, name: string): void;
  removeTag(articleId: number, name: string): void;
  updateArticle(id: number, changes: ArticleChanges): void;
  log(ruleId: number, articleId: number, results: ActionResult[]): void;
  /** Ordered tag group; confirmed SQL failures retain individual action results. */
  applyTagActions?(articleId: number, actions: RuleTagAction[]): ActionResult[];
  /** Atomically persist deferred article changes and their completed rule log. */
  commitRule?(value: RuleCommit): void;
  logs(ruleId: number): RuleLogRecord[];
  logPage(ruleId: number, page: number): import('./types/rules.js').RuleLogPage;
  articleIds(options: { since?: number; visibleOnly?: boolean }): number[];
  publishedAt(articleId: number): Date;
}
export interface RuleCandidate extends ArticleContext {
  publishedAt: Date;
}
export type AsyncRuleStoragePort = AsyncPort<RuleStoragePort>;
export interface BrewStoragePort {
  listConfigs(): BrewConfig[];
  create(draft: BrewConfigDraft): number;
  update(id: number, draft: BrewConfigDraft): boolean;
  delete(id: number): boolean;
  items(query: BrewItemQuery): BrewItemRow[];
  save(
    configId: number,
    payload:
      | Pick<BrewSnapshot, 'configName' | 'sections'>
      | Omit<import('./types/brew.js').BrewSnapshot, 'id' | 'brewConfigId' | 'scrollPosition'>,
  ): number;
  /** Freeze an issue and its schedule receipt in one transaction; null means already claimed. */
  saveScheduled(
    configId: number,
    payload: Parameters<BrewStoragePort['save']>[1],
    receipt: { key: string; value: string },
  ): number | null;
  claimSchedule(key: string, value: string): boolean;
  prune(configId: number, keep: number): void;
  pruneBefore(configId: number, before: number): void;
  claimDelivery(id: number, results: import('./types/delivery.js').BrewDeliveryResults): boolean;
  saveDelivery(id: number, results: import('./types/delivery.js').BrewDeliveryResults): void;
  deliveryResults(id: number): import('./types/delivery.js').BrewDeliveryResults | null;
  historyIds(configId: number): number[];
  snapshot(id: number): import('./types/brew.js').BrewIssue | null;
  composition(id: number): import('./types/brew.js').BrewConfig | null;
  createComposition(draft: import('./types/brew.js').BrewConfigDraft): number;
  updateComposition(id: number, draft: import('./types/brew.js').BrewConfigDraft): boolean;
  usesComposition(id: number): boolean;
  nextIssueNumber(id: number): number;
  savedSourceSearch(id: number): { query: string } | undefined;
  compositionItems(query: BrewItemQuery): BrewCandidate[];
  /** Production adapters batch cache reads; previews never write a cache. */
  briefs?(ids: string[]): import('./types/brief.js').BriefCacheRow[];
  articleStates(ids: number[]): import('./types/legacy-brew.js').BrewArticleState[];
  setting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
}
export type AsyncPort<T> = {
  [K in keyof T]: NonNullable<T[K]> extends (...args: infer A) => infer R
    ? (...args: A) => R | Promise<R>
    : never;
};
export type AsyncBrewStoragePort = AsyncPort<BrewStoragePort>;
export type BrewPreviewStoragePort = Pick<
  AsyncBrewStoragePort,
  'compositionItems' | 'savedSourceSearch' | 'nextIssueNumber'
>;
export interface BrewItemQuery {
  brewConfigId?: number;
  onlyUnread: boolean;
  searchQuery?: string;
  newsletters?: { senderIds?: number[]; tagIds?: number[] };
  folderId?: number;
  feedId?: number;
  tagId?: number;
  starred: boolean;
  featured: boolean;
  publishedSince?: number;
  sort: 'newest' | 'oldest' | 'longest';
  limit?: number;
}
export interface BrewCandidate extends ArticleContext {
  privateNewsletter?: boolean;
  newsletter?: { cleaning: import('./types/newsletters.js').NewsletterCleaning | null };
  summaryHtml: string | null;
  imageUrl: string | null;
  body: string | null;
  publishedAt: number;
  readAt: number | null;
}
export type BrewItemRow = Omit<BrewItem, 'publishedAt' | 'readAt' | 'readTimeMinutes'> & {
  publishedAt: number;
  readAt: number | null;
  body: string | null;
};
export interface StoredArticle {
  feedId: number;
  guid: string;
  url: string;
  title: string;
  author: string | null;
  summaryHtml: string | null;
  contentHtml: string | null;
  imageUrl: string | null;
  enclosureUrl: string | null;
  enclosureType: string | null;
  publishedAt: Date;
  hash: string;
}
export interface IngestCandidate {
  feedId: number;
  guid: string;
  hash: string;
  prepare(): StoredArticle;
}
export interface IngestStoragePort {
  insertBatch(items: IngestCandidate[]): number[] | Promise<number[]>;
  /** Null means disabled; both lists are read from one consistent snapshot. */
  duplicateTitles(
    ids: number[],
    since: number,
  ): DuplicateTitles | null | Promise<DuplicateTitles | null>;
  hideMany(ids: number[]): void | Promise<void>;
  prune(feedId: number, before: number): void | Promise<void>;
}
export interface DuplicateTitles {
  subjects: Array<{ id: number; title: string }>;
  recent: Array<{ id: number; title: string }>;
}
export interface IngestRulesPort {
  evaluateArticle(id: number): Promise<number>;
  evaluateArticles?(ids: number[]): Promise<number>;
}
export type SearchScope = 'all' | 'folder' | 'starred';
export interface SearchOptions {
  includeTotal?: boolean;
  unread?: boolean;
  sort?: 'newest' | 'oldest';
  folderId?: number;
  limit?: number;
  offset?: number;
}
export type SearchRow = Omit<ArticleSummary, 'publishedAt' | 'readAt' | 'starredAt'> & {
  publishedAt: number;
  readAt: number | null;
  starredAt: number | null;
};
export interface SearchPort {
  count(query: string, scope: SearchScope, options: SearchOptions): number;
  search(
    query: string,
    scope: SearchScope,
    options: SearchOptions & { limit: number; offset: number },
  ): SearchRow[];
}
