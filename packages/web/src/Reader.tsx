import { ReadingMarkup } from './components/ReadingMarkup';
import { readingLink } from './readingLink';
import { useWebMcpSurface } from './webmcp/useWebMcpSurface';
import { withClientStateWrite } from './archive/intent';
import { subscribeReaderEvents } from './readerEvents';
import { agentPageHref } from './agentLocation';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { readerPageHref, readerPageSize, type ReaderPageState } from '@brew/core/reader-pages';
import { navigateReader, readerState } from './readerLocation';
import { ReaderPageFooter } from './components/ReaderPageFooter';
import { SaveSearchDialog } from './components/SavedSearches';
import { useSavedSearches } from './hooks/useSavedSearches';
import { useTextAlternates } from './hooks/useTextAlternates';
import { usePageAlternates } from './hooks/usePageAlternates';
import { readerWelcomeCopy } from '@brew/core/app-pages';
import { AppSidebar } from './components/AppSidebar';
import { Icon } from './components/Icon';
import { ExportedIcon } from './components/ExportedIcon';
import { Button, SegmentedControl } from './components/controls';
import { Select } from './components/patterns';
import { articleRouteId } from './articleRoute';
import { articleDom } from './articleDom';
import { ArticleReader } from './ArticleReader';
import { useAgentMode } from './hooks/useAgentMode';
import { useArticleFocusReturn } from './hooks/useArticleFocusReturn';
import { useCapabilities } from './hooks/useCapabilities';
import { useBrowserPreferences } from './hooks/useBrowserPreferences';
import { BrowserPreferencesDialog, PreferenceFeedback } from './settings/BrowserPreferences';
import { updateArticleState } from './articleState';
import { useBulkRead } from './hooks/useBulkRead';
import { BulkReadUi } from './components/BulkReadUi';
import { ReaderEmptyPage, ReaderReadFeedback } from './components/ReaderReadFeedback';
import type {
  ArticlePage,
  ArticleSummary,
  ReaderNavigation,
  SearchPage,
} from '@brew/core/types/api';

type Selection = {
  kind: 'brew' | 'all' | 'today' | 'starred' | 'feed' | 'folder';
  id?: number;
  title: string;
};
const articleDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const articleTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const groupDateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const emptyNavigation: ReaderNavigation = {
  counts: { all: 0, today: 0, starred: 0 },
  folders: [],
  unfiled: [],
};

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error('Could not load your library');
  return response.json() as Promise<T>;
}
const isEditableTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.matches('input, textarea, select') ||
    target.isContentEditable ||
    Boolean(target.closest('dialog[open]')));
const imageSource = (value: string, direct: boolean) =>
  direct && value.startsWith('/api/img?src=')
    ? decodeURIComponent(value.slice(13))
    : direct
      ? value
      : value.startsWith('/api/img?')
        ? value
        : `/api/img?src=${encodeURIComponent(value)}`;

function selectionHref(value: Selection): string {
  if (value.kind === 'brew') return agentPageHref('/?view=reader&scope=brew');
  const density = localStorage.getItem(`brew:density:${value.kind}:${value.id ?? 'root'}`);
  return readerPageHref({
    ...readerState(),
    kind: value.kind,
    id: value.id,
    q: '',
    scope: 'all',
    page: 1,
    unread: false,
    sort: 'newest',
    density: density === 'title' || density === 'cards' ? density : 'magazine',
  });
}
function selectionFromUrl(): Selection {
  if (articleRouteId(location.pathname) !== null) return { kind: 'all', title: 'All articles' };
  if (location.pathname === '/reader') return { kind: 'brew', title: 'The Brew' };
  const params = new URLSearchParams(location.search);
  if (
    location.pathname === '/' &&
    (!params.get('scope') || params.get('scope') === 'brew') &&
    !params.has('feed') &&
    !params.has('folder') &&
    !params.get('q')?.trim()
  )
    return { kind: 'brew', title: 'The Brew' };
  const state = readerState();
  const kind =
    state.kind === 'search'
      ? state.folderId
        ? 'folder'
        : state.contextFeedId
          ? 'feed'
          : 'all'
      : state.kind;
  return {
    kind,
    id: state.kind === 'search' ? (state.folderId ?? state.contextFeedId) : state.id,
    title:
      kind === 'today'
        ? 'Today'
        : kind === 'starred'
          ? 'Starred'
          : kind === 'feed'
            ? 'Feed'
            : kind === 'folder'
              ? 'Folder'
              : 'All articles',
  };
}

export function Reader({
  searchQuery,
  onClearSearch,
}: {
  searchQuery: string;
  onClearSearch: () => void;
}) {
  const queryClient = useQueryClient();
  const navigationQuery = useQuery({
    queryKey: ['reader-navigation'],
    staleTime: 0,
    queryFn: ({ signal }) => getJson<ReaderNavigation>('/api/reader/navigation', signal),
  });
  const navigation = navigationQuery.data ?? emptyNavigation;
  const navigationRef = useRef<HTMLElement>(null);
  const [selection, setSelection] = useState<Selection>(selectionFromUrl);
  const pendingGo = useRef(false);
  const pendingGoTimer = useRef<number | null>(null);
  const savedSearches = useSavedSearches();
  const [saveSearchOpen, setSaveSearchOpen] = useState(false);
  useEffect(() => {
    const refresh = () => {
      void queryClient.invalidateQueries(
        { queryKey: ['reader-navigation'] },
        { cancelRefetch: false },
      );
    };
    const stopEvents = subscribeReaderEvents({
      'article:new': () => {
        void queryClient.invalidateQueries({ queryKey: ['reader-navigation'] });
        void queryClient.invalidateQueries({ queryKey: ['articles'] });
        void queryClient.invalidateQueries({ queryKey: ['search'] });
      },
      notification: (event) => {
        if (!('Notification' in window) || Notification.permission !== 'granted') return;
        try {
          const article = JSON.parse((event as MessageEvent<string>).data) as {
            title: string;
            url: string;
          };
          const notification = new Notification(article.title, { body: 'Matched a Brew rule' });
          notification.onclick = () => {
            const url = readingLink(article.url);
            if (url) window.open(url, '_blank', 'noopener,noreferrer');
          };
        } catch {
          // Ignore malformed events without interrupting the live reader connection.
        }
      },
    });
    window.addEventListener('brew:navigation-refresh', refresh);
    return () => {
      stopEvents();
      window.removeEventListener('brew:navigation-refresh', refresh);
    };
  }, [queryClient]);
  const choose = useCallback((next: Selection) => {
    navigateReader(selectionHref(next));
    setSelection(next);
  }, []);
  useEffect(() => {
    const show = () => {
      pendingGo.current = false;
      if (pendingGoTimer.current !== null) window.clearTimeout(pendingGoTimer.current);
      pendingGoTimer.current = null;
    };
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        isEditableTarget(event.target)
      )
        return;
      if (event.key === '?') {
        event.preventDefault();
        window.dispatchEvent(new Event('brew:show-shortcuts'));
        return;
      }
      if (event.key === '/') {
        event.preventDefault();
        document.querySelector<HTMLInputElement>('#global-search')?.focus();
        return;
      }
      if (event.key.toLowerCase() === 'g') {
        event.stopImmediatePropagation();
        pendingGo.current = true;
        if (pendingGoTimer.current !== null) window.clearTimeout(pendingGoTimer.current);
        pendingGoTimer.current = window.setTimeout(() => {
          pendingGo.current = false;
          pendingGoTimer.current = null;
        }, 1_000);
        return;
      }
      if (pendingGo.current) {
        event.preventDefault();
        event.stopImmediatePropagation();
        pendingGo.current = false;
        if (pendingGoTimer.current !== null) window.clearTimeout(pendingGoTimer.current);
        pendingGoTimer.current = null;
        const key = event.key.toLowerCase();
        if (key === 'b') choose({ kind: 'brew', title: 'The Brew' });
        if (key === 't') choose({ kind: 'today', title: 'Today' });
        if (key === 'a') choose({ kind: 'all', title: 'All articles' });
        return;
      }
      if (event.key.toLowerCase() === 'r') {
        event.preventDefault();
        void queryClient.invalidateQueries({ queryKey: ['articles'] });
        void queryClient.invalidateQueries({ queryKey: ['search'] });
        void queryClient.invalidateQueries({ queryKey: ['reader-navigation'] });
        window.dispatchEvent(new Event('brew:navigation-refresh'));
      }
    };
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('brew:show-shortcuts', show);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('brew:show-shortcuts', show);
      if (pendingGoTimer.current !== null) window.clearTimeout(pendingGoTimer.current);
    };
  }, [choose, queryClient]);
  useEffect(() => {
    const restore = () => setSelection(selectionFromUrl());
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  return (
    <>
      <main className="runs-app reader-app">
        <AppSidebar
          activeHref={location.pathname + location.search}
          label="Reader navigation"
          detailedLibrary
          savedSearches={savedSearches}
          navigationRef={navigationRef}
        />
        <section className="reader-main">
          <ReaderReadFeedback
            query={navigationQuery}
            subject="library information"
            retryLabel="Retry library"
            announcement="Library information loaded."
            compact
            focusRef={navigationRef}
          />

          {searchQuery || location.pathname === '/search' ? (
            <SearchView
              key={location.pathname + location.search}
              query={searchQuery}
              currentFolderId={
                selection.kind === 'folder'
                  ? selection.id
                  : selection.kind === 'feed'
                    ? navigation.folders.find((folder) =>
                        folder.feeds.some((feed) => feed.id === selection.id),
                      )?.id
                    : undefined
              }
              onClear={onClearSearch}
              onSave={() => {
                savedSearches.clearError();
                setSaveSearchOpen(true);
              }}
            />
          ) : selection.kind === 'brew' ? (
            <>
              <header className="border-b border-line px-10 py-7">
                <p className="text-xs font-semibold uppercase tracking-[.18em] text-soft">Reader</p>
                <h1 tabIndex={-1} className="mt-1 text-2xl font-semibold tracking-tight">
                  {selection.title}
                </h1>
              </header>
              <BrewWelcome />
            </>
          ) : (
            <ArticleList
              key={`${selection.kind}:${selection.id ?? 'root'}:${location.search}`}
              selection={{
                ...selection,
                title:
                  selection.kind === 'folder'
                    ? (navigation.folders.find((folder) => folder.id === selection.id)?.title ??
                      selection.title)
                    : selection.kind === 'feed'
                      ? ([
                          ...navigation.folders.flatMap((folder) => folder.feeds),
                          ...navigation.unfiled,
                        ].find((feed) => feed.id === selection.id)?.title ?? selection.title)
                      : selection.title,
              }}
            />
          )}
        </section>
      </main>
      {saveSearchOpen && (
        <SaveSearchDialog
          action={savedSearches}
          query={searchQuery}
          onClose={() => setSaveSearchOpen(false)}
        />
      )}
    </>
  );
}

function BrewWelcome() {
  usePageAlternates('/reader', 'Reader welcome');
  return (
    <div className="mx-auto max-w-2xl px-10 py-20 text-center">
      <p className="text-xs font-semibold uppercase tracking-[.24em] text-soft">
        Your morning paper
      </p>
      <h2 className="mt-3 text-4xl font-semibold tracking-tight">{readerWelcomeCopy.heading}</h2>
      <p className="mx-auto mt-4 max-w-md text-soft">{readerWelcomeCopy.description}</p>
    </div>
  );
}

type Density = 'title' | 'magazine' | 'cards';
type VirtualRow = { kind: 'article'; article: ArticleSummary } | { kind: 'header'; title: string };

function PagedReaderRows({
  rows,
  density,
  directImages,
  focusedId,
  onOpen,
  className,
}: {
  rows: readonly VirtualRow[];
  density: Density;
  directImages: boolean;
  focusedId?: number;
  onOpen: (id: number) => void;
  className: string;
}) {
  const rowHeadingLevel = rows.some((row) => row.kind === 'header') ? 3 : 2;
  return (
    <div className={className}>
      {rows.map((row) =>
        row.kind === 'header' ? (
          <h2
            key={`folder:${row.title}`}
            className="border-b border-line py-3 text-xs font-semibold uppercase tracking-wider text-muted"
          >
            {row.title}
          </h2>
        ) : (
          <div key={row.article.id} className="py-1">
            <ArticleRow
              headingLevel={rowHeadingLevel}
              article={row.article}
              density={density}
              directImages={directImages}
              focused={row.article.id === focusedId}
              onOpen={() => onOpen(row.article.id)}
            />
          </div>
        ),
      )}
    </div>
  );
}

function SearchView({
  query,
  currentFolderId,
  onClear,
  onSave,
}: {
  query: string;
  currentFolderId?: number;
  onClear: () => void;
  onSave: () => void;
}) {
  const preferences = useBrowserPreferences();
  const agent = useAgentMode();
  const state = { ...readerState(), kind: 'search' as const, q: query };
  const scope = state.scope;
  const folderId = state.folderId ?? currentFolderId;
  const setScope = (scope: ReaderPageState['scope']) =>
    navigateReader(readerPageHref({ ...state, scope, folderId, page: 1 }));
  const caps = useCapabilities();
  useTextAlternates(
    caps.data?.outputs?.twins ? readerPageHref({ ...state, agent: agent || state.agent }) : null,
  );
  const [selectedArticle, setSelectedArticle] = useState<number | null>(() =>
    articleRouteId(location.pathname),
  );
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const results = useInfiniteQuery({
    queryKey: [
      'search',
      query,
      scope,
      folderId,
      state.page,
      state.unread,
      state.sort,
      ...(agent ? ['agent'] : []),
    ],
    initialPageParam: (state.page - 1) * readerPageSize,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({
        q: query,
        scope,
        limit: '50',
        offset: String(pageParam),
        includeTotal: 'true',
        unread: String(state.unread),
        sort: state.sort,
      });
      if (scope === 'folder' && folderId !== undefined) params.set('folderId', String(folderId));
      return getJson<SearchPage>(`/api/search?${params}`, signal);
    },
    getNextPageParam: (page) => (agent ? undefined : (page.nextOffset ?? undefined)),
    enabled: scope !== 'folder' || folderId !== undefined,
  });
  const items = useMemo(
    () => results.data?.pages.flatMap((page) => page.items) ?? [],
    [results.data],
  );
  const parent = useRef<HTMLDivElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const { prepareArticle, articleReturnTarget } = useArticleFocusReturn(parent, items, listHeading);
  const openArticle = useCallback(
    (id: number) => {
      prepareArticle(id);
      setSelectedArticle(id);
    },
    [prepareArticle],
  );
  // eslint-disable-next-line react-hooks/incompatible-library -- Search results use the same mandated virtual list engine as the Reader.
  const virtualizer = useVirtualizer({
    enabled: !agent,
    count: agent ? 0 : items.length + (results.hasNextPage && !results.isError ? 1 : 0),
    getScrollElement: () => parent.current,
    estimateSize: () => (state.density === 'title' ? 72 : state.density === 'cards' ? 270 : 126),
    overscan: 8,
  });
  const virtualItems = virtualizer.getVirtualItems();
  useEffect(() => {
    const last = virtualItems.at(-1);
    if (
      !agent &&
      last &&
      last.index >= items.length - 4 &&
      results.hasNextPage &&
      !results.isError &&
      !results.isFetchingNextPage
    )
      void results.fetchNextPage();
  }, [agent, items.length, results, virtualItems]);
  useLayoutEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target) || !items.length) return;
      if (
        ['Enter', ' '].includes(event.key) &&
        (event.target as HTMLElement | null)?.closest('button,a[href]')
      )
        return;
      const key = event.key.toLowerCase();
      if (key === 'j' || key === 'k') {
        event.preventDefault();
        const next =
          key === 'j'
            ? Math.min(items.length - 1, focusedIndex + 1)
            : Math.max(0, Math.min(items.length - 1, focusedIndex < 0 ? 0 : focusedIndex - 1));
        setFocusedIndex(next);
        if (agent)
          parent.current
            ?.querySelector<HTMLElement>(`article[data-brew-id="${items[next]!.id}"]`)
            ?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
        else virtualizer.scrollToIndex(next, { align: 'auto' });
      }
      if (key === 'o' || event.key === 'Enter') {
        event.preventDefault();
        openArticle(items[Math.max(0, focusedIndex)]!.id);
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [agent, focusedIndex, items, openArticle, virtualizer]);
  return (
    <div className="reader-workspace flex h-[calc(100vh-4rem)] min-w-0">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-line px-8 py-5">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[.18em] text-soft">Search</p>
            <h1
              ref={listHeading}
              tabIndex={-1}
              className="mt-1 text-2xl font-semibold tracking-tight"
            >
              “{query}”
            </h1>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => window.dispatchEvent(new Event('brew:show-shortcuts'))}
            >
              Keyboard shortcuts
            </Button>
            <button
              onClick={onSave}
              className="rounded-lg border border-line-strong px-3 py-2 text-xs"
            >
              Save search
            </button>
            <div className="flex rounded-lg bg-subtle p-1" aria-label="Search scope">
              <button
                onClick={() => setScope('all')}
                aria-pressed={scope === 'all'}
                className={`rounded-md px-3 py-1.5 text-xs font-medium ${scope === 'all' ? 'bg-surface shadow-raised' : 'text-soft'}`}
              >
                All
              </button>
              <button
                disabled={folderId === undefined}
                onClick={() => setScope('folder')}
                aria-pressed={scope === 'folder'}
                className={`rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${scope === 'folder' ? 'bg-surface shadow-raised' : 'text-soft'}`}
              >
                Current folder
              </button>
              <button
                onClick={() => setScope('starred')}
                aria-pressed={scope === 'starred'}
                className={`rounded-md px-3 py-1.5 text-xs font-medium ${scope === 'starred' ? 'bg-surface shadow-raised' : 'text-soft'}`}
              >
                Starred
              </button>
            </div>
            <button
              onClick={onClear}
              className="rounded-lg border border-line-strong px-3 py-2 text-xs font-semibold"
            >
              Close search
            </button>
          </div>
        </header>
        <div
          aria-label="Search summary"
          aria-live="polite"
          aria-atomic="true"
          className="border-b border-line px-8 py-2 text-xs text-soft"
        >
          {results.data ? (
            <>
              {items.length} result{items.length === 1 ? '' : 's'}
              {` · ${results.data.pages.at(-1)!.durationMs.toFixed(1)} ms`}
              {results.isError ? ' · Last loaded' : ''}
            </>
          ) : results.isPending ? (
            'Searching…'
          ) : (
            'Results unavailable'
          )}
        </div>
        <ReaderReadFeedback
          query={results}
          subject="search results"
          retryLabel="Retry search"
          moreLabel="Retry more results"
          focusRef={listHeading}
        />
        <div
          ref={parent}
          data-testid={agent ? 'paged-search-results' : 'virtual-search-results'}
          role={agent ? 'region' : undefined}
          aria-label={agent ? 'Search results' : undefined}
          tabIndex={agent ? 0 : undefined}
          className="min-h-0 flex-1 overflow-auto"
        >
          {agent ? (
            <PagedReaderRows
              rows={items.map((article) => ({ kind: 'article', article }))}
              className="mx-auto max-w-4xl px-8"
              density={state.density}
              directImages={preferences.values.images === 'direct'}
              focusedId={items[focusedIndex]?.id}
              onOpen={(id) => {
                setFocusedIndex(items.findIndex((article) => article.id === id));
                openArticle(id);
              }}
            />
          ) : (
            <div
              className="relative mx-auto max-w-4xl"
              style={{ height: virtualizer.getTotalSize() }}
            >
              {virtualItems.map((virtual) => {
                const article = items[virtual.index];
                return (
                  <div
                    key={virtual.key}
                    ref={virtualizer.measureElement}
                    data-index={virtual.index}
                    className="absolute left-8 right-8 top-0"
                    style={{ transform: `translateY(${virtual.start}px)` }}
                  >
                    {article ? (
                      <ArticleRow
                        article={article}
                        directImages={preferences.values.images === 'direct'}
                        density={state.density}
                        focused={items[focusedIndex]?.id === article.id}
                        onOpen={() => {
                          setFocusedIndex(virtual.index);
                          openArticle(article.id);
                        }}
                      />
                    ) : (
                      <p className="py-6 text-center text-xs text-muted">Searching more…</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {results.isSuccess && !items.length && (
            <ReaderEmptyPage state={state}>
              No matching articles. Try fewer or broader words.
            </ReaderEmptyPage>
          )}
        </div>
        {results.data?.pages[0]?.total !== undefined && (
          <ReaderPageFooter
            state={state}
            total={results.data.pages[0].total}
            shown={items.length}
            numbered={agent}
            stale={results.isError}
            twins={Boolean(caps.data?.outputs?.twins)}
          />
        )}
      </div>
      {selectedArticle !== null && (
        <ArticleReader
          id={selectedArticle}
          mode={preferences.values.openMode}
          onClose={() => setSelectedArticle(null)}
          returnFocus={articleReturnTarget}
        />
      )}
    </div>
  );
}

function ArticleList({ selection }: { selection: Selection }) {
  const client = useQueryClient();
  const agent = useAgentMode();
  const state: ReaderPageState = {
    ...readerState(),
    kind: selection.kind === 'brew' ? 'all' : selection.kind,
    id: selection.id,
  };
  const unreadOnly = state.unread;
  const sort = state.sort;
  const updateFilters = (patch: Partial<ReaderPageState>) =>
    navigateReader(readerPageHref({ ...state, density, ...patch, page: 1 }));
  const setUnreadOnly = (unread: boolean) => updateFilters({ unread });
  const setSort = (sort: ReaderPageState['sort']) => updateFilters({ sort });
  const caps = useCapabilities();

  const [selectedArticle, setSelectedArticle] = useState<number | null>(() =>
    articleRouteId(location.pathname),
  );
  const [openTags, setOpenTags] = useState(false);
  const [generalOpen, setGeneralOpen] = useState(false);
  const preferences = useBrowserPreferences();
  const openMode = preferences.values.openMode;
  const markOnScroll = !agent && preferences.values.readOnScroll === 'true';
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const scrolledIds = useRef(new Set<number>());
  const scope = `${selection.kind}:${selection.id ?? 'root'}`;
  const storedDensity =
    typeof localStorage === 'undefined' ? null : localStorage.getItem(`brew:density:${scope}`);
  const density =
    (new URLSearchParams(location.search).get('density') as Density | null) ??
    (storedDensity === 'title' || storedDensity === 'magazine' || storedDensity === 'cards'
      ? storedDensity
      : 'magazine');
  const outputState = { ...state, density };
  const bulk = useBulkRead(readerPageHref(outputState));
  const askBulk = bulk.ask;
  const bulkTrigger = useRef<HTMLButtonElement>(null);
  const requestBulk = useCallback(() => {
    void askBulk(
      {
        kind: 'reader',
        view: selection.kind === 'today' || selection.kind === 'starred' ? selection.kind : 'all',
        ...(selection.kind === 'feed' && selection.id ? { feedId: selection.id } : {}),
        ...(selection.kind === 'folder' && selection.id ? { folderId: selection.id } : {}),
      },
      'Mark all articles read?',
      bulkTrigger.current,
    );
  }, [askBulk, selection.kind, selection.id]);
  useTextAlternates(
    caps.data?.outputs?.twins
      ? readerPageHref({ ...outputState, agent: agent || outputState.agent })
      : null,
  );
  const query = useInfiniteQuery({
    queryKey: [
      'articles',
      selection.kind,
      selection.id,
      unreadOnly,
      sort,
      state.page,
      ...(agent ? ['agent'] : []),
    ],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({
        view: ['today', 'starred'].includes(selection.kind) ? selection.kind : 'all',
        unread: String(unreadOnly),
        sort,
        limit: '50',
        includeTotal: 'true',
        offset: String((state.page - 1) * readerPageSize),
      });
      if (selection.kind === 'feed' && selection.id) params.set('feedId', String(selection.id));
      if (selection.kind === 'folder' && selection.id) params.set('folderId', String(selection.id));
      if (pageParam) params.set('cursor', pageParam);
      return getJson<ArticlePage>(`/api/articles?${params}`, signal);
    },
    getNextPageParam: (page) => (agent ? undefined : (page.nextCursor ?? undefined)),
  });
  const articles = useMemo(
    () => query.data?.pages.flatMap((page) => page.items) ?? [],
    [query.data],
  );
  const rows = useMemo<VirtualRow[]>(() => {
    if (selection.kind !== 'today' && density !== 'title')
      return articles.map((article) => ({ kind: 'article', article }));
    const groups = articles.reduce<Map<string, ArticleSummary[]>>((result, article) => {
      const date = new Date(article.publishedAt);
      const today = new Date();
      const yesterday = new Date(today);
      yesterday.setDate(today.getDate() - 1);
      const name =
        selection.kind === 'today'
          ? (article.folderTitle ?? 'Unfiled')
          : date.toDateString() === today.toDateString()
            ? 'Today'
            : date.toDateString() === yesterday.toDateString()
              ? 'Yesterday'
              : groupDateFormatter.format(date);
      result.set(name, [...(result.get(name) ?? []), article]);
      return result;
    }, new Map());
    return [...groups].flatMap(([title, items]) => [
      { kind: 'header' as const, title },
      ...items.map((article) => ({ kind: 'article' as const, article })),
    ]);
  }, [articles, selection.kind, density]);
  const parent = useRef<HTMLDivElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const webView =
    selection.kind === 'today' || selection.kind === 'starred' ? selection.kind : 'all';
  useWebMcpSurface(
    listHeading,
    {
      names: ['list_unread'],
      fixed: {
        view: webView,
        ...(selection.kind === 'feed' ? { feed_id: selection.id } : {}),
        ...(selection.kind === 'folder' ? { folder_id: selection.id } : {}),
      },
    },
    Boolean(query.data && !query.isError),
  );
  useWebMcpSurface(
    bulkTrigger,
    {
      names: ['mark_read'],
      fixed: {
        target: {
          kind: 'reader',
          view: webView,
          ...(selection.kind === 'feed' ? { feedId: selection.id } : {}),
          ...(selection.kind === 'folder' ? { folderId: selection.id } : {}),
        },
      },
    },
    Boolean(query.data && !query.isError && caps.data?.actions?.undo),
  );
  const { prepareArticle, articleReturnTarget } = useArticleFocusReturn(
    parent,
    articles,
    listHeading,
  );
  const openArticle = useCallback(
    (id: number, tags = false) => {
      document.querySelector<HTMLDetailsElement>('.reader-more')?.removeAttribute('open');
      prepareArticle(id);
      setOpenTags(tags);
      setSelectedArticle(id);
    },
    [prepareArticle],
  );
  const lanes = density === 'cards' && selection.kind !== 'today' ? 2 : 1;
  const rowHeadingLevel = rows.some((row) => row.kind === 'header') ? 3 : 2;
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual is the mandated list engine and intentionally manages mutable measurements.
  const virtualizer = useVirtualizer({
    enabled: !agent,
    count: agent ? 0 : rows.length + (query.hasNextPage && !query.isError ? 1 : 0),
    getScrollElement: () => parent.current,
    estimateSize: (index) =>
      rows[index]?.kind === 'header'
        ? 40
        : density === 'title'
          ? 72
          : density === 'cards'
            ? 270
            : 126,
    overscan: 8,
    lanes,
    gap: density === 'cards' ? 12 : 0,
  });
  const virtualItems = virtualizer.getVirtualItems();
  useEffect(() => {
    const last = virtualItems.at(-1);
    if (
      !agent &&
      last &&
      last.index >= rows.length - 4 &&
      query.hasNextPage &&
      !query.isError &&
      !query.isFetchingNextPage
    )
      void query.fetchNextPage();
  }, [agent, virtualItems, rows.length, query]);
  const [failedScroll, setFailedScroll] = useState<number[]>([]);
  const [readError, setReadError] = useState('');
  const markScrolled = useCallback(
    async (ids: number[]) => {
      const results = await Promise.allSettled(
        ids.map((id) => updateArticleState(client, id, { read: true })),
      );
      const failed = ids.filter((_, index) => results[index]!.status === 'rejected');
      setFailedScroll((previous) => [
        ...new Set([...previous.filter((id) => !ids.includes(id)), ...failed]),
      ]);
    },
    [client],
  );
  useEffect(() => {
    if (!markOnScroll) return;
    const offset = virtualizer.scrollOffset ?? 0;
    const passed = virtualItems
      .map((item) => ({ item, row: rows[item.index] }))
      .filter(
        ({ item, row }) =>
          item.end < offset &&
          row?.kind === 'article' &&
          !row.article.readAt &&
          !scrolledIds.current.has(row.article.id),
      )
      .map(({ row }) => (row as { kind: 'article'; article: ArticleSummary }).article.id);
    if (!passed.length) return;
    for (const id of passed) scrolledIds.current.add(id);
    void markScrolled(passed);
  }, [markOnScroll, markScrolled, rows, virtualItems, virtualizer.scrollOffset]);
  const chooseDensity = useCallback(
    async (next: Density) => {
      try {
        await withClientStateWrite(() => localStorage.setItem(`brew:density:${scope}`, next));
        navigateReader(readerPageHref({ ...readerState(), density: next, page: 1 }));
      } catch (error) {
        setReadError(error instanceof Error ? error.message : 'Could not save the Reader layout.');
      }
    },
    [scope],
  );
  const updateFocused = useCallback(
    async (article: ArticleSummary, values: { read?: boolean; starred?: boolean }) => {
      setReadError('');
      try {
        await updateArticleState(client, article.id, values);
      } catch (error) {
        setReadError((error as Error).message);
      }
    },
    [client],
  );
  useLayoutEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const key = event.key.toLowerCase();
      if ((event.target as HTMLElement | null)?.closest('dialog')) return;
      if (
        ['Enter', ' '].includes(event.key) &&
        (event.target as HTMLElement | null)?.closest('button,a[href]')
      )
        return;
      if (event.shiftKey && key === 'a') {
        event.preventDefault();
        requestBulk();
        return;
      }
      if (key === '1' || key === '2' || key === '3') {
        event.preventDefault();
        chooseDensity(key === '1' ? 'title' : key === '2' ? 'magazine' : 'cards');
        return;
      }
      if (!articles.length) return;
      if (key === 'j' || key === 'k') {
        event.preventDefault();
        const next =
          key === 'j'
            ? Math.min(articles.length - 1, focusedIndex + 1)
            : Math.max(0, Math.min(articles.length - 1, focusedIndex < 0 ? 0 : focusedIndex - 1));
        setFocusedIndex(next);
        const rowIndex = rows.findIndex(
          (row) => row.kind === 'article' && row.article.id === articles[next]?.id,
        );
        if (agent)
          parent.current
            ?.querySelector<HTMLElement>(`article[data-brew-id="${articles[next]!.id}"]`)
            ?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
        else if (rowIndex >= 0) virtualizer.scrollToIndex(rowIndex, { align: 'auto' });
        return;
      }
      const article = articles[Math.max(0, focusedIndex)];
      if (!article) return;
      if (key === 'o' || event.key === 'Enter') {
        event.preventDefault();
        openArticle(article.id);
      }
      if (key === 'm') {
        event.preventDefault();
        void updateFocused(article, { read: !article.readAt });
      }
      if (key === 's') {
        event.preventDefault();
        void updateFocused(article, { starred: !article.starredAt });
      }
      if (key === 't') {
        event.preventDefault();
        openArticle(article.id, true);
      }
      if (key === 'v') {
        event.preventDefault();
        const url = readingLink(article.url);
        if (url) window.open(url, '_blank', 'noopener,noreferrer');
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [
    agent,
    articles,
    chooseDensity,
    focusedIndex,
    requestBulk,
    rows,
    openArticle,
    updateFocused,
    virtualizer,
  ]);

  return (
    <div
      data-reader-density={density}
      className={`reader-workspace reader-results ${selectedArticle !== null && openMode === 'pane' ? 'reader-results--pane' : ''}`}
    >
      <header className="reader-topbar">
        <div className="reader-topbar-title">
          <Icon
            name={
              selection.kind === 'folder'
                ? 'folder'
                : selection.kind === 'today'
                  ? 'calendar'
                  : 'layers'
            }
            size={16}
          />
          <h1 ref={listHeading} tabIndex={-1}>
            {selection.title}
          </h1>
          <span>{articles.filter((item) => !item.readAt).length} unread</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            label="Article filter"
            value={unreadOnly ? 'unread' : 'all'}
            options={[
              { value: 'unread', label: 'Unread' },
              { value: 'all', label: 'All' },
            ]}
            onValueChange={(value) => setUnreadOnly(value === 'unread')}
          />
          <Button
            size="sm"
            variant="ghost"
            data-brew-action="mark-all-read"
            buttonRef={bulkTrigger}
            onClick={requestBulk}
            disabled={bulk.busy || !bulk.capable}
            icon={<Icon name="check" size={14} />}
          >
            Mark all read
          </Button>

          <Select
            label="Sort articles"
            hideLabel
            value={sort}
            onChange={(event) => setSort(event.target.value as 'newest' | 'oldest')}
            className="reader-sort"
          >
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
          </Select>
          <SegmentedControl
            label="View density"
            value={density}
            options={[
              { value: 'title', label: 'Titles' },
              { value: 'magazine', label: 'Magazine' },
              { value: 'cards', label: 'Cards' },
            ]}
            onValueChange={(value) => chooseDensity(value as Density)}
          />
        </div>
        <details
          className="reader-more"
          onBlur={(event) => {
            const target = event.relatedTarget;
            if (
              !event.currentTarget.contains(target as Node | null) &&
              !(target instanceof Element && target.closest('dialog:modal'))
            )
              event.currentTarget.open = false;
          }}
        >
          <summary aria-label="Reader options">
            <Icon name="more" size={16} />
          </summary>
          <div>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => window.dispatchEvent(new Event('brew:show-shortcuts'))}
            >
              Keyboard shortcuts
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setGeneralOpen(true)}>
              General settings
            </Button>{' '}
            <label className="flex items-center gap-2 rounded-lg border border-line-strong bg-surface px-3 py-2 text-xs">
              <input
                type="checkbox"
                checked={!agent && preferences.inputValues.readOnScroll === 'true'}
                disabled={agent}
                aria-describedby={agent ? 'agent-scroll-note' : undefined}
                data-brew-action="set-read-on-scroll"
                onChange={async (event) => {
                  if (
                    await preferences.save(
                      'readOnScroll',
                      String(event.target.checked),
                      'Read on scroll',
                    )
                  ) {
                    scrolledIds.current.clear();
                    setFailedScroll([]);
                  }
                }}
              />{' '}
              Read on scroll
            </label>
            <select
              aria-label="Open articles"
              data-brew-action="set-open-mode"
              value={openMode}
              onChange={(event) => {
                preferences.save('openMode', event.target.value, 'Article opening mode');
              }}
              className="rounded-lg border border-line-strong bg-surface px-3 py-2 text-xs"
            >
              <option value="overlay">Open in overlay</option>
              <option value="pane">Open in pane</option>
            </select>
          </div>
        </details>
      </header>
      <div className="reader-list-body">
        <PreferenceFeedback preferences={preferences} name="Reader preferences result" />
        {agent && (
          <p id="agent-scroll-note" className="px-8 py-2 text-xs text-soft">
            Agent-friendly mode keeps scroll marking off. Your saved reading preference is
            unchanged.
          </p>
        )}
        {readError && (
          <p role="alert" className="px-8 py-2 text-sm text-danger">
            {readError}
          </p>
        )}
        {failedScroll.length > 0 && (
          <p role="alert" className="px-8 py-2 text-sm text-danger">
            Could not save {failedScroll.length} read updates.{' '}
            <button
              type="button"
              className="underline"
              onClick={() => void markScrolled(failedScroll)}
            >
              Retry read updates
            </button>
          </p>
        )}
        <ReaderReadFeedback
          query={query}
          subject="articles"
          retryLabel="Retry articles"
          moreLabel="Retry more articles"
          focusRef={listHeading}
          announcement={
            query.data?.pages[0]?.total === undefined ? `${articles.length} articles loaded.` : ''
          }
        />
        <div
          ref={parent}
          data-reader-scroll
          data-testid={agent ? 'paged-article-list' : 'virtual-article-list'}
          role={agent ? 'region' : undefined}
          aria-label={agent ? 'Article results' : undefined}
          tabIndex={agent ? 0 : undefined}
          className="min-h-0 flex-1 overflow-auto"
        >
          {agent ? (
            <PagedReaderRows
              rows={rows}
              className={`mx-auto max-w-5xl px-8 ${lanes === 2 ? 'grid grid-cols-2 gap-3' : ''}`}
              density={density}
              directImages={preferences.values.images === 'direct'}
              focusedId={articles[focusedIndex]?.id}
              onOpen={(id) => {
                setFocusedIndex(articles.findIndex((article) => article.id === id));
                openArticle(id);
              }}
            />
          ) : (
            <div
              className="relative mx-auto max-w-5xl px-8"
              style={{ height: virtualizer.getTotalSize() }}
            >
              {virtualItems.map((item) => {
                const row = rows[item.index];
                const laneWidth = 100 / lanes;
                return (
                  <div
                    key={item.key}
                    ref={virtualizer.measureElement}
                    data-index={item.index}
                    className="absolute top-0 py-1"
                    style={{
                      transform: `translateY(${item.start}px)`,
                      left: lanes > 1 ? `calc(${item.lane * laneWidth}% + 1rem)` : '2rem',
                      width: lanes > 1 ? `calc(${laneWidth}% - 1.5rem)` : 'calc(100% - 4rem)',
                    }}
                  >
                    {row ? (
                      row.kind === 'header' ? (
                        <h2 className="border-b border-line py-3 text-xs font-semibold uppercase tracking-wider text-muted">
                          {row.title}
                        </h2>
                      ) : (
                        <ArticleRow
                          headingLevel={rowHeadingLevel}
                          article={row.article}
                          directImages={preferences.values.images === 'direct'}
                          density={density}
                          focused={articles[focusedIndex]?.id === row.article.id}
                          onOpen={() => {
                            setFocusedIndex(
                              articles.findIndex((article) => article.id === row.article.id),
                            );
                            openArticle(row.article.id);
                          }}
                        />
                      )
                    ) : (
                      <p className="py-6 text-center text-xs text-muted">Loading more…</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {query.isSuccess && rows.length === 0 && (
            <ReaderEmptyPage state={state}>
              Nothing here yet. A quiet inbox is a good inbox.
            </ReaderEmptyPage>
          )}
        </div>
        <BulkReadUi action={bulk} />
        {query.data?.pages[0]?.total !== undefined && (
          <ReaderPageFooter
            state={outputState}
            total={query.data.pages[0].total}
            shown={articles.length}
            numbered={agent}
            stale={query.isError}
            twins={Boolean(caps.data?.outputs?.twins)}
          />
        )}
      </div>
      {selectedArticle !== null && (
        <ArticleReader
          id={selectedArticle}
          initialTags={openTags}
          mode={openMode}
          onClose={() => setSelectedArticle(null)}
          returnFocus={articleReturnTarget}
        />
      )}
      {generalOpen && (
        <BrowserPreferencesDialog topic="general" close={() => setGeneralOpen(false)} />
      )}
    </div>
  );
}

function ArticleRow({
  article,
  directImages,
  density,
  focused,
  onOpen,
  headingLevel = 2,
}: {
  article: ArticleSummary;
  directImages: boolean;
  density: Density;
  focused: boolean;
  onOpen: () => void;
  headingLevel?: 2 | 3;
}) {
  const openControl = useRef<HTMLButtonElement>(null);
  const rowClient = useQueryClient();
  const [rowError, setRowError] = useState('');
  const saveRow = async (patch: { read?: boolean; starred?: boolean }) => {
    setRowError('');
    try {
      await updateArticleState(rowClient, article.id, patch);
    } catch (error) {
      setRowError((error as Error).message);
    }
  };
  useWebMcpSurface(openControl, { names: ['get_item'], ids: [article.id] });
  const Heading = headingLevel === 3 ? 'h3' : 'h2';
  const highlightStyle = article.highlightColor
    ? { borderLeftColor: article.highlightColor, borderLeftWidth: 4 }
    : undefined;
  const meta = (
    <div className="flex items-center gap-2 text-xs text-soft">
      <span>{article.feedTitle}</span>
      <span>·</span>
      <time>{articleDateFormatter.format(new Date(article.publishedAt))}</time>
      {article.starredAt && (
        <span aria-label="Starred" className="text-ink">
          ★
        </span>
      )}
    </div>
  );
  const openButton = (
    <button
      ref={openControl}
      type="button"
      className="reader-article-open"
      aria-label={`Open article · ${article.title}`}
      data-brew-action="open"
      onClick={onOpen}
    >
      {article.title}
    </button>
  );
  if (density === 'title')
    return (
      <article
        style={highlightStyle}
        aria-label={article.title}
        {...articleDom(article)}
        data-brew-density={density}
        data-focused={focused}
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest('a,button,input,select,textarea')) onOpen();
        }}
        className="reader-title-row"
      >
        <div className="reader-title-line">
          <span
            className={article.readAt ? 'reader-read-dot' : 'reader-unread-dot'}
            aria-hidden="true"
          >
            {!article.readAt && <ExportedIcon name="unread" />}
          </span>
          <Heading aria-label={article.title}>{openButton}</Heading>
          <time dateTime={article.publishedAt}>
            {articleTimeFormatter.format(new Date(article.publishedAt))}
          </time>
        </div>
        <div className="reader-title-meta">
          <span>{article.feedTitle}</span>
          {article.highlightColor && (
            <span className="reader-rule-chip">
              <Icon name="rules" size={14} />
              {article.highlightedBy?.name ?? 'Rule highlight'}
            </span>
          )}
          <div className="reader-title-actions">
            <button
              type="button"
              aria-label={article.starredAt ? 'Unstar article' : 'Star article'}
              aria-pressed={Boolean(article.starredAt)}
              data-brew-action="star"
              onClick={() => void saveRow({ starred: !article.starredAt })}
            >
              <Icon name="star" size={16} />
            </button>
            <button
              type="button"
              aria-label={article.readAt ? 'Mark unread' : 'Mark read'}
              data-brew-action="mark-read"
              onClick={() => void saveRow({ read: !article.readAt })}
            >
              <Icon name="check" size={16} />
            </button>
            <a
              data-brew-action="open-original"
              href={readingLink(article.url)}
              aria-disabled={!readingLink(article.url)}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open original"
            >
              <Icon name="external" size={16} />
            </a>
          </div>
        </div>
        {rowError && <p role="alert">{rowError}</p>}
      </article>
    );
  if (density === 'cards')
    return (
      <article
        style={highlightStyle}
        aria-label={article.title}
        {...articleDom(article)}
        data-brew-density={density}
        data-focused={focused}
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest('a,button,input,select,textarea')) onOpen();
        }}
        className={`h-[258px] cursor-pointer overflow-hidden rounded-2xl border border-line bg-surface shadow-raised outline-none focus-visible:ring-2 focus-visible:ring-ink ${focused ? 'ring-2 ring-ink' : ''} ${article.readAt ? 'opacity-55' : ''}`}
      >
        {article.imageUrl ? (
          <img
            src={imageSource(article.imageUrl, directImages)}
            alt=""
            loading="lazy"
            className="h-28 w-full object-cover"
          />
        ) : (
          <div className="h-28 bg-gradient-to-br from-art-1 to-art-3" />
        )}
        <div className="p-4">
          {meta}
          <Heading
            aria-label={article.title}
            className="mt-2 line-clamp-2 text-lg font-semibold leading-snug tracking-tight"
          >
            {openButton}
          </Heading>
          {article.summaryHtml && (
            <ReadingMarkup
              className="mt-2 line-clamp-2 text-sm text-soft"
              html={article.summaryHtml}
            />
          )}
        </div>
      </article>
    );
  return (
    <article
      style={highlightStyle}
      aria-label={article.title}
      {...articleDom(article)}
      data-brew-density={density}
      data-focused={focused}
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest('a,button,input,select,textarea')) onOpen();
      }}
      className={`flex min-h-[116px] cursor-pointer gap-5 border-b border-line bg-surface py-4 outline-none focus-visible:ring-2 focus-visible:ring-ink ${focused ? 'ring-2 ring-inset ring-ink' : ''} ${article.readAt ? 'opacity-55' : ''}`}
    >
      <div className="min-w-0 flex-1">
        {meta}
        <Heading aria-label={article.title} className="mt-1 text-lg font-semibold tracking-tight">
          {openButton}
        </Heading>
        {article.summaryHtml && (
          <ReadingMarkup
            className="mt-1 line-clamp-2 text-sm text-soft"
            html={article.summaryHtml}
          />
        )}
      </div>
      {article.imageUrl && (
        <img
          src={imageSource(article.imageUrl, directImages)}
          alt=""
          loading="lazy"
          className="h-20 w-28 shrink-0 rounded-lg object-cover"
        />
      )}
    </article>
  );
}
