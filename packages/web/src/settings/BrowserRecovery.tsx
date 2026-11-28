import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../components/controls';

export function BrowserRecovery() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const copies = useQuery({
    queryKey: ['browser-recovery-count'],
    queryFn: async () => (await import('../archive/profile')).profileRecoveryCount(),
    retry: false,
  });
  if (!copies.data && !copies.isError) return null;
  if (copies.isError)
    return (
      <p role="alert">
        Previous browser data could not be checked. Your saved copies have been kept.
      </p>
    );
  return (
    <section className="source-message" aria-label="Previous browser data">
      <p>
        Browser data saved when this browser opened a different library stays on this device.
        Download a copy of earlier saved searches and settings.
      </p>
      <Button
        size="sm"
        variant="secondary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError('');
          void import('../archive/profile')
            .then(({ downloadProfileRecovery }) => downloadProfileRecovery())
            .catch((error: unknown) =>
              setError(
                error instanceof Error
                  ? error.message
                  : 'Could not download browser recovery data.',
              ),
            )
            .finally(() => setBusy(false));
        }}
        data-brew-action="download-browser-recovery"
      >
        {busy ? 'Preparing download…' : 'Download previous browser data'}
      </Button>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
