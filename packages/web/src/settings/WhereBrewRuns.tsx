import { SettingsNav } from './SettingsNav';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { AppSidebar } from '../components/AppSidebar';
import { Badge } from '../components/Badge';
import { CapabilityRow } from '../components/patterns';
import { runAssets } from '../components/figmaAssets';
import { runtimeNames } from '../components/runtimeNames';
import { useCapabilities } from '../hooks/useCapabilities';
import { usePageAlternates } from '../hooks/usePageAlternates';
import {
  capabilityRows,
  fetchingDescription,
  inboundDescription,
  type SetupTopic,
} from './capabilityRows';
import { SetupDialog } from './SetupDialog';
import { BrowserPreferencesDialog } from './BrowserPreferences';
import { ArchiveTransfer } from './ArchiveTransfer';
import { settingsSection, settingsHref, settingsTitles } from '@brew/core/settings-pages';
import { agentPageHref } from '../agentLocation';
import {
  dismissSettings,
  subscribeSettingsLocation,
  settingsLocationSnapshot,
} from './settingsNavigation';

const topics: SetupTopic[] = [
  'newsletters',
  'delivery',
  'apps',
  'agents',
  'briefs',
  'data',
  'fetch',
  'outputs',
];
export function WhereBrewRuns() {
  const query = useCapabilities();
  const capabilities = query.data;
  const current = new URL(
    useSyncExternalStore(subscribeSettingsLocation, settingsLocationSnapshot),
    location.origin,
  );
  const section = settingsSection(current.pathname) ?? 'runs';
  const hash = section === 'runs' ? current.hash : '';
  const topic =
    section === 'newsletters' || section === 'data'
      ? section
      : hash === '#setup-ai'
        ? 'briefs'
        : hash.startsWith('#setup-')
          ? topics.find((item) => item === hash.slice(7))
          : undefined;
  const preferenceTopic =
    section === 'general' || section === 'reading'
      ? section
      : hash === '#preferences-general'
        ? 'general'
        : hash === '#preferences-reading'
          ? 'reading'
          : undefined;
  const [result, setResult] = useState('');
  const closePreferences = dismissSettings;
  const name = capabilities ? runtimeNames[capabilities.mode] : undefined;
  const alternateSection =
    preferenceTopic ?? (topic === 'newsletters' || topic === 'data' ? topic : section);
  usePageAlternates(
    agentPageHref(
      settingsHref(alternateSection) +
        (alternateSection === 'runs' && topic ? `?setup=${topic}` : ''),
    ),
    alternateSection === 'runs'
      ? 'Current instance capabilities'
      : settingsTitles[alternateSection],
  );
  const rows = capabilityRows(capabilities, query.isError);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const minutesSinceCheck = Math.max(0, Math.floor((now - query.dataUpdatedAt) / 60_000));
  const checked =
    minutesSinceCheck < 1 ? 'Checked just now' : `Checked ${minutesSinceCheck} min ago`;
  return (
    <div className="runs-app">
      <AppSidebar />
      <div className="runs-panel">
        <SettingsNav current={section} preferenceTopic={preferenceTopic} />
        <main className="runs-content" id="main-content" aria-label="Instance settings">
          <header className="runs-intro">
            <h1 tabIndex={-1}>Where Brew runs</h1>
            <p>
              {name
                ? `This copy of Brew runs on ${name.short}. What you can do depends on what this place supports, and every limit below has a way around it.`
                : 'Check where this copy runs and what it supports.'}
            </p>
          </header>
          {query.isError && (
            <div role="alert" className="runs-error">
              <p>
                Could not check where Brew runs. Feature controls stay unavailable until the
                connection is restored.
              </p>
              <button type="button" className="runs-button" onClick={() => void query.refetch()}>
                Try again
              </button>
            </div>
          )}
          <section className="runs-current" aria-label="Current mode" aria-busy={query.isPending}>
            <div className="runs-current-heading">
              <span className="runs-mode-icon">
                <img src={runAssets.currentMode} alt="" />
              </span>
              <div className="runs-instance-name">
                <h2>{name?.full ?? (query.isError ? 'Unavailable' : 'Checking…')}</h2>
                <p>{location.host}</p>
              </div>
              <Badge tone={capabilities ? 'positive' : 'neutral'}>
                {capabilities ? 'Healthy' : query.isError ? 'Unavailable' : 'Checking'}
              </Badge>
            </div>
            <dl className="runs-details">
              <div>
                <dt>Read state</dt>
                <dd>
                  {capabilities
                    ? capabilities.readState === 'server'
                      ? 'Stored on this server'
                      : 'Stored in this browser'
                    : 'Checking…'}
                </dd>
              </div>
              <div>
                <dt>Fetching</dt>
                <dd>{capabilities ? fetchingDescription(capabilities) : 'Checking…'}</dd>
              </div>
              <div>
                <dt>Inbound mail</dt>
                <dd>{capabilities ? inboundDescription(capabilities) : 'Checking…'}</dd>
              </div>
              <div>
                <dt>Limits</dt>
                <dd>
                  {capabilities
                    ? capabilities.limits?.maxFetchesPerRun
                      ? `Up to ${capabilities.limits.maxFetchesPerRun} fetches per run`
                      : 'Managed by your host'
                    : 'Checking…'}
                </dd>
              </div>
            </dl>
          </section>
          <div className="runs-table-heading">
            <h2>What works here</h2>
            <button
              type="button"
              className="runs-check"
              disabled={query.isFetching}
              aria-label="Refresh capabilities"
              data-brew-action="refresh-capabilities"
              onClick={() => {
                setResult('');
                void query.refetch().then((response) => {
                  if (!response.isError) setResult('Capabilities checked.');
                });
              }}
            >
              {query.isFetching ? 'Checking…' : query.isError ? 'Check again' : checked}
            </button>
          </div>
          <p role="status" aria-label="Capabilities result" className="sr-only">
            {result}
          </p>
          <section
            className="runs-capabilities"
            aria-label="Capabilities"
            aria-busy={query.isPending}
          >
            {rows.map((row) => (
              <CapabilityRow
                key={row.id}
                id={row.id}
                appearance="table"
                title={row.title}
                description={row.description}
                badge={{ tone: row.tone, label: row.label }}
                setup={row.setup ? { label: row.setup, href: `#setup-${row.id}` } : undefined}
              />
            ))}
          </section>
          <section className="runs-move" aria-labelledby="move-title">
            <h2 id="move-title">Move Brew somewhere else</h2>
            <p>
              Export one .brew file with your database, rules, Brews and settings, then import it
              anywhere. Nothing is lost moving between modes; features simply switch on or off.
            </p>
          </section>
          <ArchiveTransfer capabilities={capabilities} />
        </main>
      </div>
      {topic && <SetupDialog topic={topic} capabilities={capabilities} />}
      {preferenceTopic && (
        <BrowserPreferencesDialog
          key={preferenceTopic}
          topic={preferenceTopic}
          close={closePreferences}
        />
      )}
    </div>
  );
}
