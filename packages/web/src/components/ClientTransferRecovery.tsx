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
export function ClientTransferRecovery({ children }: { children: ReactNode }) {
  const [state, setState] = useState(current),
    [failure, setFailure] = useState(''),
    [busy, setBusy] = useState(false);
  const [remoteReceipt, setRemoteReceipt] = useState<ArchiveReceipt | null>(null);
  const capabilities = useCapabilities();
  const [checked, setChecked] = useState(() => Boolean(state.intent)),
    [attempt, setAttempt] = useState(0);
  const protocol = capabilities.data?.libraryTransfer?.clientState;
  const base =
    capabilities.data?.libraryTransfer?.transport === 'staged'
      ? '/api/archive/staged'
      : '/api/archive';
  const execute = useCallback(
    async (
      action: 'retry' | 'undo' | 'cancel' | 'download',
      loaded?: typeof import('../archive/recovery'),
    ) => {
      setBusy(true);
      if (action !== 'download') setFailure('');
      try {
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
        setFailure(
          error instanceof Error ? error.message : 'Could not complete library-transfer recovery.',
        );
      } finally {
        setBusy(false);
      }
    },
    [state.intent, remoteReceipt, base],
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
  }, [protocol, base, checked, attempt, state.intent, state.error, capabilities.isPending]);
  useEffect(() => {
    const own = () => {
      const next = current();
      if (!next.intent && !next.error) return;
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
  if (ready && !state.intent && !state.error) return children;
  if (!ready && !state.intent && !state.error)
    return (
      <main role="status" className="brew-read-loading">
        Opening your library…
      </main>
    );
  return (
    <main className="brew-transfer-recovery" aria-label="Library transfer recovery">
      <Wordmark />
      <h1>{remoteReceipt ? 'Library transfer needs attention' : 'Finishing library transfer'}</h1>
      <p role="status">
        {remoteReceipt
          ? 'Finish this transfer in its original browser before opening the library here.'
          : 'Brew is restoring this browser’s saved searches and settings before opening the library.'}
      </p>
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
              {state.intent.kind === 'undo' ? 'Keep current library' : 'Cancel import'}
            </Button>
          )}
          {(state.intent || remoteReceipt) && (
            <Button
              data-brew-action="download-previous-library"
              variant="secondary"
              disabled={busy}
              onClick={() => void execute('download')}
            >
              Download previous library
            </Button>
          )}
        </div>
      )}
    </main>
  );
}
