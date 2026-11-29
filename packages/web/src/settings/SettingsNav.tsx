import { runAssets } from '../components/figmaAssets';
import { agentPageHref } from '../agentLocation';
import type { MouseEvent } from 'react';
import { settingsHref, type SettingsSection } from '@brew/core/settings-pages';
import { navigateSettings } from './settingsNavigation';
export function SettingsNav({
  current = 'runs',
  preferenceTopic,
}: {
  current?: SettingsSection;
  preferenceTopic?: 'general' | 'reading';
}) {
  const link = (section: SettingsSection) => ({
    href: agentPageHref(settingsHref(section)),
    onClick(event: MouseEvent<HTMLAnchorElement>) {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
        return;
      event.preventDefault();
      navigateSettings(settingsHref(section));
    },
  });
  return (
    <nav aria-label="Settings" className="runs-settings-nav">
      <h2>Settings</h2>
      <a
        {...link('general')}
        aria-current={current === 'general' || preferenceTopic === 'general' ? 'page' : undefined}
      >
        <img src={runAssets.general} alt="" />
        General
      </a>
      <a
        {...link('reading')}
        aria-current={current === 'reading' || preferenceTopic === 'reading' ? 'page' : undefined}
      >
        <img src={runAssets.reading} alt="" />
        Reading
      </a>
      <a
        {...link('runs')}
        aria-current={!preferenceTopic && current === 'runs' ? 'page' : undefined}
      >
        <img src={current === 'agents' ? '/figma/agents/342e1.svg' : runAssets.runs} alt="" />
        Where Brew runs
      </a>
      <a {...link('newsletters')} aria-current={current === 'newsletters' ? 'page' : undefined}>
        <img src={runAssets.inbox} alt="" />
        Newsletters
      </a>
      <a {...link('agents')} aria-current={current === 'agents' ? 'page' : undefined}>
        <img src={current === 'agents' ? '/figma/agents/1d102.svg' : runAssets.agent} alt="" />
        Agent access
      </a>
      <a {...link('apps')} aria-current={current === 'apps' ? 'page' : undefined}>
        <img src={runAssets.apps} alt="" />
        Apps &amp; sync
      </a>
      <a {...link('data')} aria-current={current === 'data' ? 'page' : undefined}>
        <img src={runAssets.backup} alt="" />
        Data &amp; backup
      </a>
    </nav>
  );
}
