import { useCallback, useEffect, useRef, useState } from 'react';
import type { ArchiveReceipt, ArchiveReview } from '@brew/core/archive';
import type { Capabilities } from '@brew/core/types/capabilities';
import {
  preferenceOptions,
  readBrowserPreferences,
  saveBrowserPreference,
  type Preference,
} from '../browserPreferences';
import { navigationLinks } from '../navigationHref';
import { captureClientState } from '../archiveClientState';
import { stageClientState } from '@brew/core/archive-client-state';
import { archiveClientStatePort } from '../archive/client';
import { clientNonce, withClientStateWrite } from '../archive/intent';

type Pending = { kind: 'confirm' | 'undo'; id: string };
class TransferRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const message = (error: unknown) =>
  error instanceof Error ? error.message : 'Could not complete the library transfer.';
async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, cache: 'no-store' });
  const value = await response.json();
  if (!response.ok)
    throw new TransferRequestError(
      response.status,
      value.error ?? 'Could not complete the library transfer.',
    );
  return value;
}
function preferences() {
  try {
    return readBrowserPreferences(localStorage);
  } catch {
    return undefined;
  }
}
function applyPreferences(values?: Record<string, string>) {
  if (!values) return;
  for (const [name, value] of Object.entries(values)) {
    if (
      Object.hasOwn(preferenceOptions, name) &&
      (preferenceOptions[name as Preference] as readonly string[]).includes(value)
    )
      saveBrowserPreference(localStorage, name as Preference, value);
  }
  window.dispatchEvent(new Event('brew:preferences-changed'));
}
function download(bytes: Blob, name: string) {
  const url = URL.createObjectURL(bytes),
    link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
function reopen() {
  globalThis.history.replaceState(null, '', navigationLinks.href('/settings/runs'));
  globalThis.location.reload();
}

export function useArchiveTransfer(capabilities?: Capabilities) {
  const staged = capabilities?.libraryTransfer?.transport === 'staged';
  const base = staged ? '/api/archive/staged' : '/api/archive';
  const canImport = capabilities?.libraryTransfer?.import === true;
  const canExport = capabilities?.libraryTransfer?.export === true;
  const maxUploadBytes = capabilities?.libraryTransfer?.maxUploadBytes;
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<ArchiveReview | null>(null);
  const [receipt, setReceipt] = useState<ArchiveReceipt | null>(null);
  const [busy, setBusy] = useState<'' | 'review' | 'confirm' | 'undo' | 'export' | 'previous'>('');
  const [resolvedHistoryVersion, setResolvedHistoryVersion] = useState(-1);
  const [error, setError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [name, setName] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [version, setVersion] = useState(0);
  const recovering = canImport && resolvedHistoryVersion !== version;
  const file = useRef<File | null>(null);
  const controller = useRef<AbortController>();
  const active = useRef(true);
  const [now, setNow] = useState(Date.now);
  const [lastExport, setLastExport] = useState(() => {
    try {
      return localStorage.getItem('brew:last-export');
    } catch {
      return null;
    }
  });
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!canImport) return;
    const abort = new AbortController();
    void json<ArchiveReceipt | null>(base + '/recent', { signal: abort.signal })
      .then((value) => {
        if (!abort.signal.aborted) {
          setReceipt(value);
          setNow(Date.now());
          setHistoryError('');
        }
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setHistoryError(
            'Could not recover recent transfers. Check again for Undo or your previous-library backup.',
          );
      })
      .finally(() => {
        if (!abort.signal.aborted) setResolvedHistoryVersion(version);
      });
    return () => abort.abort();
  }, [canImport, version, base]);
  useEffect(() => {
    if (!receipt?.canUndo) return;
    const expiry = Date.parse(receipt.expiresAt);
    const timer = setInterval(() => {
      const stamp = Date.now();
      setNow(stamp);
      if (stamp >= expiry) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [receipt]);
  const accept = useCallback((value: ArchiveReceipt) => {
    setReceipt(value);
    setNow(Date.now());
    setReview(null);
    setPending(null);
    setBusy('');
    setError('');
    if (value.restartRequired) {
      setError('The library changed, but Brew could not reopen it. Use Undo or reopen Brew.');
      setOpen(true);
      return;
    }
    try {
      applyPreferences(value.preferences);
    } catch {
      setError(
        'The library changed, but this browser could not save its preferences. You can open the library or retry applying the preferences.',
      );
      setOpen(true);
      return;
    }
    reopen();
  }, []);
  const recover = useCallback(
    async (operation: Pending) => {
      try {
        const value = await json<ArchiveReceipt | null>(`${base}/${operation.id}`);
        if (!active.current) return;
        if (
          value &&
          ((operation.kind === 'confirm' && value.status === 'complete') ||
            (operation.kind === 'undo' && value.status === 'undone'))
        ) {
          accept(value);
          return;
        }
        setError('The transfer has not completed. Retry the same operation to finish it safely.');
      } catch {
        if (active.current)
          setError(
            'The result could not be checked. Keep this page open and check again before starting another import.',
          );
      } finally {
        if (active.current) setBusy('');
      }
    },
    [accept, base],
  );
  const mutate = useCallback(
    async (operation: Pending) => {
      if (!canImport) return;
      setBusy(operation.kind);
      setPending(operation);
      setError('');
      setOpen(true);
      try {
        const value = await json<ArchiveReceipt>(`${base}/${operation.id}/${operation.kind}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(operation.kind === 'confirm' ? { confirm: true } : {}),
        });
        if (active.current) accept(value);
      } catch (error) {
        if (!active.current) return;
        if (
          error instanceof TransferRequestError &&
          [400, 403, 404, 409, 410, 413, 428].includes(error.status)
        ) {
          setPending(null);
          setBusy('');
          setError(error.message);
          if (operation.kind === 'confirm') setReview(null);
          else setReceipt((current) => (current ? { ...current, canUndo: false } : current));
          return;
        }
        setError(message(error));
        await recover(operation);
      }
    },
    [canImport, accept, recover, base],
  );
  const preview = useCallback(
    async (selected: File) => {
      if (!canImport) return;
      controller.current?.abort();
      const abort = new AbortController();
      controller.current = abort;
      file.current = selected;
      setName(selected.name);
      setReview(null);
      setError('');
      setPending(null);
      setBusy('review');
      try {
        if (maxUploadBytes && selected.size > maxUploadBytes)
          throw new Error(
            `Choose an archive smaller than ${Math.floor(maxUploadBytes / 1048576)} MB for this instance.`,
          );
        const current = preferences();
        let value: ArchiveReview;
        if (staged) {
          const { reviewStagedArchive } = await import('../archive/staged');
          value = await reviewStagedArchive(selected, current, abort.signal, 1);
        } else {
          const form = new FormData();
          form.set('file', selected);
          form.set('clientProtocol', '1');
          if (current) form.set('preferences', JSON.stringify(current));
          value = await json<ArchiveReview>('/api/archive/review', {
            method: 'POST',
            body: form,
            signal: abort.signal,
          });
        }
        if (value.client?.protocol !== 1)
          throw new Error(
            'Update Brew before importing this archive with its complete browser data.',
          );
        if (!abort.signal.aborted) {
          setReview(value);
          setReceipt(null);
        }
      } catch (error) {
        if (!abort.signal.aborted) setError(message(error));
      } finally {
        if (!abort.signal.aborted) setBusy('');
      }
    },
    [canImport, maxUploadBytes, staged],
  );
  const cancel = async () => {
    if (pending) {
      setOpen(false);
      return;
    }
    controller.current?.abort();
    if (review) {
      try {
        await json(`${base}/${review.id}`, { method: 'DELETE' });
      } catch (error) {
        setError(message(error));
        return;
      }
    }
    setOpen(false);
    setReview(null);
    setBusy('');
    setError('');
    file.current = null;
    setName('');
    setVersion((value) => value + 1);
  };
  const exportFile = async () => {
    if (!canExport || busy || pending) return;
    setBusy('export');
    setError('');
    try {
      await withClientStateWrite(async () => {
        const state = captureClientState({ local: localStorage });
        const stateRef = await stageClientState(archiveClientStatePort, clientNonce(), state);
        let bytes: Blob;
        if (staged) {
          const { exportStagedArchive } = await import('../archive/staged');
          bytes = await exportStagedArchive(preferences(), undefined, stateRef);
        } else {
          const response = await fetch('/api/archive/export', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ preferences: preferences(), clientState: stateRef }),
            cache: 'no-store',
          });
          if (!response.ok) {
            const value = await response.json();
            throw new Error(value.error ?? 'Could not export the library.');
          }
          bytes = await response.blob();
        }
        download(bytes, 'brew.brew');
        const stamp = new Date().toISOString();
        setLastExport(stamp);
        try {
          localStorage.setItem('brew:last-export', stamp);
        } catch {
          /* Export is independent of optional history storage. */
        }
      });
    } catch (error) {
      if (active.current) setError(message(error));
    } finally {
      if (active.current) setBusy('');
    }
  };
  const previousFile = async () => {
    if (!staged || !receipt || busy || pending) return;
    setBusy('previous');
    setError('');
    try {
      const { previousStagedArchive } = await import('../archive/staged');
      download(await previousStagedArchive(receipt.id), 'brew-previous.brew');
    } catch (error) {
      if (active.current) setError(message(error));
    } finally {
      if (active.current) setBusy('');
    }
  };
  return {
    staged,
    previousFile,
    open,
    review,
    receipt,
    busy,
    error,
    historyError,
    recovering,
    name,
    lastExport,
    pending,
    canExport: canExport === true,
    canImport: canImport === true,
    canUndo: Boolean(receipt?.canUndo && Date.parse(receipt.expiresAt) > now),
    show: () => {
      if (!pending) {
        setError('');
        setReview(null);
        setReceipt(null);
        setName('');
        file.current = null;
      }
      setOpen(true);
    },
    preview,
    cancel,
    exportFile,
    refresh: () => setVersion((value) => value + 1),
    confirm: async () => {
      if (!review) return;
      setBusy('confirm');
      setError('');
      try {
        const { confirmWithClientState } = await import('../archive/recovery');
        await confirmWithClientState(base, review);
      } catch (error) {
        if (active.current) setError(message(error));
      } finally {
        if (active.current) setBusy('');
      }
    },
    undo: async () => {
      if (!receipt) return;
      if (!receipt.clientState) return mutate({ kind: 'undo', id: receipt.id });
      setBusy('undo');
      setError('');
      try {
        const { undoWithClientState } = await import('../archive/recovery');
        await undoWithClientState(base, receipt.id);
      } catch (error) {
        if (active.current) setError(message(error));
      } finally {
        if (active.current) setBusy('');
      }
    },
    retry: () => (pending ? mutate(pending) : file.current ? preview(file.current) : exportFile()),
    check: () => pending && recover(pending),
    reopen,
    applyPreferences: () => receipt && accept(receipt),
  };
}
