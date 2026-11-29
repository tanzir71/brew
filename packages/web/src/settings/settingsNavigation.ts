import { settingsSection } from '@brew/core/settings-pages';
import { agentPageHref } from '../agentLocation';

export function navigateSettings(href: string, replace = false) {
  const before = location.href;
  history[replace ? 'replaceState' : 'pushState'](null, '', agentPageHref(href));
  window.dispatchEvent(new PopStateEvent('popstate'));
  if (new URL(before).hash !== location.hash)
    window.dispatchEvent(
      new HashChangeEvent('hashchange', { oldURL: before, newURL: location.href }),
    );
}
export function dismissSettings() {
  const section = settingsSection(location.pathname);
  navigateSettings(
    (section && section !== 'runs' ? '/settings/runs' : location.pathname) + location.search,
    true,
  );
}
export function subscribeSettingsLocation(notify: () => void) {
  window.addEventListener('hashchange', notify);
  window.addEventListener('popstate', notify);
  return () => {
    window.removeEventListener('hashchange', notify);
    window.removeEventListener('popstate', notify);
  };
}
export const settingsLocationSnapshot = () => location.pathname + location.search + location.hash;
