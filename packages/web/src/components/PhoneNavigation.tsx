import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { agentPageHref } from '../agentLocation';
import { navigateReader, searchHref } from '../readerLocation';
import { initialBrowserPreferences } from '../hooks/useBrowserPreferences';
import { AppSidebar } from './AppSidebar';
import { Button } from './controls';
import { ExportedIcon } from './ExportedIcon';
import { ModalSheet } from './Sheet';

function PhoneSearch({
  children,
  className,
  label,
  current,
  keyboardShortcut = false,
}: {
  children: ReactNode;
  className: string;
  label: string;
  current?: boolean;
  keyboardShortcut?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const queryId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!keyboardShortcut) return;
    const keydown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        event.key !== '/' ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        target?.isContentEditable ||
        target?.closest('input,textarea,select') ||
        !trigger.current?.getClientRects().length ||
        document.querySelector('dialog:modal')
      )
        return;
      event.preventDefault();
      setDraft(new URLSearchParams(location.search).get('q') ?? '');
      setOpen(true);
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [keyboardShortcut]);
  return (
    <>
      <Button
        variant="ghost"
        className={className}
        aria-label={label}
        buttonRef={trigger}
        aria-haspopup="dialog"
        aria-current={current ? 'page' : undefined}
        onClick={() => {
          setDraft(new URLSearchParams(location.search).get('q') ?? '');
          setOpen(true);
        }}
      >
        {children}
      </Button>
      <ModalSheet
        open={open}
        onClose={() => setOpen(false)}
        title="Search library"
        initialFocusRef={input}
      >
        <form
          className="brew-phone-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            if (!draft.trim()) return;
            const href = searchHref(draft.trim());
            setOpen(false);
            navigateReader(href);
          }}
        >
          <label htmlFor={queryId}>Search library</label>
          <input
            ref={input}
            id={queryId}
            type="search"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Titles, sources and full text"
          />
          <Button type="submit" disabled={!draft.trim()}>
            Search
          </Button>
        </form>
      </ModalSheet>
    </>
  );
}

export function PhoneBrewHeader({
  brews,
  brewId,
  onBrewChange,
  onMore,
}: {
  brews: readonly { id: string; name: string }[];
  brewId: string;
  onBrewChange(id: string): void;
  onMore(): void;
}) {
  return (
    <header className="brew-phone-header" aria-label="Brew controls">
      <ExportedIcon name="phoneBrewSmall" />
      <label className="brew-phone-switcher">
        <span className="sr-only">Brew</span>
        <span className="brew-phone-brew-name" aria-hidden="true">
          {brews.find((brew) => brew.id === brewId)?.name ?? 'Your Brews'}
        </span>
        <select value={brewId} onChange={(event) => onBrewChange(event.target.value)}>
          {brews.map((brew) => (
            <option key={brew.id} value={brew.id}>
              {brew.name}
            </option>
          ))}
        </select>
        <ExportedIcon name="phoneChevron" />
      </label>
      <span className="brew-spacer" />
      <PhoneSearch className="brew-phone-header-action" label="Search library">
        <ExportedIcon name="phoneHeaderSearch" />
      </PhoneSearch>
      <Button
        variant="ghost"
        className="brew-phone-header-action"
        aria-label="More actions"
        aria-haspopup="dialog"
        onClick={onMore}
      >
        <ExportedIcon name="phoneMore" />
      </Button>
    </header>
  );
}

export function PhoneNavigation() {
  const [route, setRoute] = useState(() => location.pathname + location.search);
  const [library, setLibrary] = useState(false);
  useEffect(() => {
    const changed = () => setRoute(location.pathname + location.search);
    window.addEventListener('popstate', changed);
    return () => window.removeEventListener('popstate', changed);
  }, []);
  const [path, query] = route.split('?');
  const params = new URLSearchParams(query);
  const view = params.get('view') ?? initialBrowserPreferences().landing;
  const active =
    path === '/letters' || path?.startsWith('/letters/')
      ? 'letters'
      : path === '/search' || params.has('q')
        ? 'search'
        : path === '/today' || params.get('scope') === 'today'
          ? 'today'
          : path?.startsWith('/b/') || (path === '/' && view === 'brew')
            ? 'brews'
            : 'library';
  return (
    <>
      <nav className="brew-phone-navigation" aria-label="Library">
        <a
          href={agentPageHref('/?view=brew')}
          aria-current={active === 'brews' ? 'page' : undefined}
        >
          <ExportedIcon name="phoneBrew" />
          <span>Brews</span>
        </a>
        <a
          href={agentPageHref('/letters')}
          aria-current={active === 'letters' ? 'page' : undefined}
        >
          <ExportedIcon name="phoneLetters" />
          <span>Letters</span>
        </a>
        <a href={agentPageHref('/today')} aria-current={active === 'today' ? 'page' : undefined}>
          <ExportedIcon name="phoneToday" />
          <span>Today</span>
        </a>
        <Button
          variant="ghost"
          className="brew-phone-tab"
          aria-haspopup="dialog"
          aria-expanded={library}
          aria-current={active === 'library' ? 'page' : undefined}
          onClick={() => setLibrary(true)}
        >
          <ExportedIcon name="phoneLibrary" />
          <span>Library</span>
        </Button>
        <PhoneSearch
          className="brew-phone-tab"
          label="Search"
          current={active === 'search'}
          keyboardShortcut
        >
          <ExportedIcon name="phoneSearch" />
          <span>Search</span>
        </PhoneSearch>
      </nav>
      <ModalSheet
        open={library}
        onClose={() => setLibrary(false)}
        title="Library"
        className="brew-phone-library"
      >
        <div
          onClick={(event) => {
            if (
              (event.target as HTMLElement).closest('a[href]') &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.shiftKey
            )
              setLibrary(false);
          }}
        >
          <AppSidebar
            activeHref={route}
            label="Phone library"
            detailedLibrary
            collapsible={false}
          />
        </div>
      </ModalSheet>
    </>
  );
}
