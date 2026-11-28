import { useCallback, useEffect, useState } from 'react';
import { withClientStateWrite } from '../archive/intent';
import {
  preferenceDefaults,
  preferenceKeys,
  preferenceOptions,
  readBrowserPreferences,
  saveBrowserPreference,
  type BrowserPreferences,
  type Preference,
} from '../browserPreferences';

const changed = 'brew:preferences-changed';
export function initialBrowserPreferences(): BrowserPreferences {
  try {
    return readBrowserPreferences(localStorage);
  } catch {
    return { ...preferenceDefaults };
  }
}
export function useBrowserPreferences() {
  const [state, setState] = useState(() => {
    try {
      return { values: readBrowserPreferences(localStorage), readError: '' };
    } catch {
      return {
        values: { ...preferenceDefaults },
        readError: 'Could not read browser preferences. Check browser storage and retry.',
      };
    }
  });
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState<
    Partial<Record<Preference, { token: symbol; value: string }>>
  >({});
  const refresh = useCallback(() => {
    try {
      setState({ values: readBrowserPreferences(localStorage), readError: '' });
    } catch {
      setState((current) => ({
        ...current,
        readError: 'Could not read browser preferences. Check browser storage and retry.',
      }));
    }
  }, []);
  useEffect(() => {
    const storage = (event: StorageEvent) => {
      if (event.key === null || preferenceKeys.includes(event.key)) refresh();
    };
    window.addEventListener('storage', storage);
    window.addEventListener(changed, refresh);
    return () => {
      window.removeEventListener('storage', storage);
      window.removeEventListener(changed, refresh);
    };
  }, [refresh]);
  const save = async (key: Preference, value: string, label: string): Promise<boolean> => {
    setError('');
    setMessage('');
    const token = Symbol();
    try {
      if (!(preferenceOptions[key] as readonly string[]).includes(value))
        throw new Error('Choose a valid preference.');
      // Inputs respond in the native change event; behavior follows only confirmed storage.
      setPending((current) => ({ ...current, [key]: { token, value } }));
      await withClientStateWrite(() => saveBrowserPreference(localStorage, key, value));
      window.dispatchEvent(new Event(changed));
      setMessage(`${label} saved in this browser.`);
      return true;
    } catch {
      refresh();
      setError(
        `Could not save ${label.toLowerCase()}. Your saved preference was kept. Check browser storage and try again.`,
      );
      return false;
    } finally {
      setPending((current) => {
        if (current[key]?.token !== token) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  };
  const inputValues = { ...state.values };
  for (const [key, entry] of Object.entries(pending))
    if (entry) Object.assign(inputValues, { [key]: entry.value });
  return {
    ...state,
    inputValues,
    saving: Object.keys(pending).length > 0,
    save,
    refresh,
    error,
    message,
  };
}
