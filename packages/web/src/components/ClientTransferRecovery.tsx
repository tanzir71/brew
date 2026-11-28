import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Button, Wordmark } from './controls';
import { clientTransferKey, readClientIntent, type ClientTransferIntent } from '../archive/intent';
import { useCapabilities } from '../hooks/useCapabilities';
import type { ArchiveReceipt } from '../../../core/src/archive';

type State = { intent: ClientTransferIntent | null; error: string };
const current = (): State => {
  try {
    return { intent: readClientIntent(), error: '' };
  } catch (error) {
    return {
      intent: null,
      error: error instanceof Error ? error.message : 'Could not read transfer recovery.',
    };
  }
};
function hasLibraryBrowserData() {
  try {
    if (
      ['brew:client-library', 'brew:saved-searches', 'brew:last-brew'].some(
        (key) => localStorage.getItem(key) !== null,
      )
    )
      return true;
    for (let index = 0; index < localStorage.length; index++)
      if (localStorage.key(index)?.startsWith('brew:density:')) return true;
    return false;
  } catch {
    return true;
  }
}
export function ClientTransferRecovery({ children }: { children: ReactNode }) {
  const [state, setState] = useState(current),
    [failure, setFailure] = useState(''),
    [busy, setBusy] = useState(false);
  const [remoteReceipt, setRemoteReceipt] = useState<ArchiveReceipt | null>(null);
  const [obsolete, setObsolete] = useState(false);
  const [profile, setProfile] = useState<{ epoch: string; receipt: ArchiveReceipt | null } | null>(
    null,
  );
  const capabilities = useCapabilities();
  const [protectProfile] = useState(hasLibraryBrowserData);
  const [checked, setChecked] = useState(() => Boolean(state.intent)),
    [attempt, setAttempt] = useState(0);
  const protocol = capabilities.data?.libraryTransfer?.clientState;
  const base =
    capabilities.data?.libraryTransfer?.transport === 'staged'
      ? '/api/archive/staged'
      : '/api/archive';
  const execute = useCallback(
    async (
      action: 'retry' | 'undo' | 'cancel' | 'download' | 'imported' | 'preferences',
      loaded?: typeof import('../archive/recovery'),
    ) => {
      setBusy(true);
      if (action !== 'download') setFailure('');
      try {
        if (action === 'imported' || action === 'preferences') {
          if (!profile) return;
          const recovery = loaded ?? (await import('../archive/recovery'));
          await recovery.adoptClientProfile(
            base,
            profile.epoch,
            profile.receipt,
            action === 'imported',
          );
          return;
        }
        if (action === 'retry' && !state.intent) {
          setState(current());
          setAttempt((value) => value + 1);
          setChecked(false);
          return;
        }
        const recovery = loaded ?? (await import('../archive/recovery'));
        if (action === 'retry') await recovery.recoverClientTransfer(state.intent ?? undefined);
        else if (action === 'undo') await recovery.undoInterruptedClientTransfer();
        else if (action === 'cancel') await recovery.cancelClientTransfer();
        else
          await recovery.downloadPendingPrevious(
            state.intent ??
              (remoteReceipt ? recovery.recoveryIntent(base, remoteReceipt) : undefined),
          );
      } catch (error) {
        if (action !== 'download')
          setObsolete(
            error instanceof Error && 'code' in error && error.code === 'brew_transfer_obsolete',
          );
        setFailure(
          error instanceof Error ? error.message : 'Could not complete library-transfer recovery.',
        );
      } finally {
        setBusy(false);
      }
    },
    [state.intent, remoteReceipt, profile, base],
  );
  useEffect(() => {
    if (state.intent || state.error || checked || capabilities.isPending || protocol !== 1) return;
    let active = true;
    void (async () => {
      const { archiveRequest } = await import('../archive/client');
      const receipt = await archiveRequest<ArchiveReceipt | null>(base + '/recent');
      if (!active) return;
      if (receipt?.clientState?.pending) {
        // Another browser has no origin intent or confirmation-time backup for this profile.
        // Preserve its local data rather than adopting another profile's recovery snapshots.
        setRemoteReceipt(receipt);
        setState({
          intent: null,
          error:
            'A library transfer is waiting in the browser that started it. Finish recovery there, then check again here. Your browser data has been kept.',
        });
      } else {
        const epoch = capabilities.libraryEpoch;
        if (!epoch)
          throw new Error(
            'Brew did not report its library identity. Retry checking the library before opening it.',
          );
        const { checkClientProfile } = await import('../archive/recovery');
        const needsChoice = await checkClientProfile(epoch, receipt);
        if (!active) return;
        setProfile(needsChoice ? { epoch, receipt } : null);
        setRemoteReceipt(null);
        setState({ intent: null, error: '' });
      }
      setChecked(true);
    })().catch((error) => {
      if (active) {
        setState({
          intent: null,
          error: error instanceof Error ? error.message : 'Could not check transfer recovery.',
        });
        setChecked(true);
      }
    });
    return () => {
      active = false;
    };
  }, [
    protocol,
    base,
    checked,
    attempt,
    state.intent,
    state.error,
    capabilities.isPending,
    capabilities.libraryEpoch,
  ]);
  useEffect(() => {
    const own = () => {
      const next = current();
      if (!next.intent && !next.error) return;
      if (next.intent) {
        setProfile(null);
        setRemoteReceipt(null);
      }
      setState(next);
    };
    const other = (event: StorageEvent) => {
      if (event.key !== clientTransferKey && event.key !== null) return;
      if (event.key === clientTransferKey && event.newValue === null) {
        // Session Undo belongs to the retired view; the applying tab restores only its own recovery state.
        try {
          sessionStorage.removeItem('brew:saved-search-undo');
        } catch {
          /* Recovery remains available in the applying tab. */
        }
        globalThis.location.reload();
        return;
      }
      own();
    };
    window.addEventListener('brew:client-transfer', own);
    window.addEventListener('storage', other);
    return () => {
      window.removeEventListener('brew:client-transfer', own);
      window.removeEventListener('storage', other);
    };
  }, []);
  const intentKey = state.intent ? JSON.stringify(state.intent) : '';
  useEffect(() => {
    if (!intentKey) return;
    let active = true;
    void import('../archive/recovery')
      .then((module) => {
        if (active) void execute('retry', module);
      })
      .catch((error) => {
        if (active)
          setFailure(error instanceof Error ? error.message : 'Could not open transfer recovery.');
      });
    return () => {
      active = false;
    };
  }, [intentKey, execute]);
  const ready = checked || (!capabilities.isPending && protocol !== 1);
  if (!checked && protectProfile && capabilities.isError && !state.intent && !state.error)
    return (
      <main className="brew-transfer-recovery">
        <Wordmark />
        <h1>Could not open Brew</h1>
        <p role="alert">
          Brew could not check this library. Your browser data has been kept. Check the connection
          and try again.
        </p>
        <Button onClick={() => void capabilities.refetch()}>Try again</Button>
      </main>
    );
  if (ready && !state.intent && !state.error && !profile) return children;
  if (!ready && !state.intent && !state.error)
    return (
      <main role="status" className="brew-read-loading">
        Opening your library…
      </main>
    );
  return (
    <main className="brew-transfer-recovery" aria-label="Library transfer recovery">
      <Wordmark />
      <h1>
        {profile
          ? 'This library has changed'
          : remoteReceipt
            ? 'Library transfer needs attention'
            : 'Finishing library transfer'}
      </h1>
      <p role="status">
        {profile
          ? 'Choose the browser data to use with this library. Brew saves a local recovery copy of your current browser data before changing it.'
          : remoteReceipt
            ? 'Finish this transfer in its original browser before opening the library here.'
            : 'Brew is restoring this browser’s saved searches and settings before opening the library.'}
      </p>
      {profile && (
        <div>
          {profile.receipt?.clientState && (
            <Button
              data-brew-action="adopt-imported-browser-data"
              disabled={busy}
              onClick={() => void execute('imported')}
            >
              Use imported browser data
            </Button>
          )}
          <Button
            data-brew-action="keep-browser-preferences"
            variant="secondary"
            disabled={busy}
            onClick={() => void execute('preferences')}
          >
            Keep my display preferences
          </Button>
          <p>
            Keeping display preferences clears saved searches and view settings tied to the previous
            library. Earlier browser data remains available to download in Where Brew runs.
          </p>
        </div>
      )}
      {(failure || state.error) && <p role="alert">{failure || state.error}</p>}
      {(failure || state.error) && (
        <div>
          <Button
            data-brew-action="retry-library-transfer"
            disabled={busy}
            onClick={() => void execute('retry')}
          >
            Retry recovery
          </Button>
          {state.intent?.kind === 'confirm' && (
            <>
              <Button
                data-brew-action="undo-library-import"
                variant="secondary"
                disabled={busy}
                onClick={() => void execute('undo')}
              >
                Undo import
              </Button>
            </>
          )}
          {state.intent && (
            <Button
              data-brew-action={
                state.intent.kind === 'undo' ? 'cancel-library-undo' : 'cancel-library-import'
              }
              variant="secondary"
              disabled={busy}
              onClick={() => void execute('cancel')}
            >
              {state.intent.kind === 'adopt'
                ? 'Return to browser-data choice'
                : obsolete
                  ? 'Open current library'
                  : state.intent.kind === 'undo'
                    ? 'Keep current library'
                    : 'Cancel import'}
            </Button>
          )}
          {(state.intent || remoteReceipt) && (
            <Button
              data-brew-action="download-previous-library"
              variant="secondary"
              disabled={busy}
              onClick={() => void execute('download')}
            >
              {state.intent?.kind === 'adopt'
                ? 'Download previous browser data'
                : 'Download previous library'}
            </Button>
          )}
        </div>
      )}
    </main>
  );
}
