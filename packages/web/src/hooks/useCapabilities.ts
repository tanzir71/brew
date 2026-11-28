import { useQuery } from '@tanstack/react-query';
import { isCapabilities } from '@brew/core/types/capabilities';

export const capabilitiesQueryKey = ['capabilities'] as const;

export function useCapabilities() {
  const query = useQuery({
    queryKey: capabilitiesQueryKey,
    staleTime: 30_000,
    // Recovery and page controls share this observer. A failed bootstrap must
    // remain visible until an explicit retry, not remount/refetch the page in a loop.
    retryOnMount: false,
    queryFn: async ({ signal }) => {
      const response = await fetch('/api/capabilities', {
        signal,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error(`Could not load capabilities (HTTP ${response.status})`);
      const value: unknown = await response.json();
      if (!isCapabilities(value)) throw new Error('The server returned invalid capabilities');
      const epoch = response.headers.get('x-brew-library-epoch');
      return {
        capabilities: value,
        epoch: epoch && /^[a-f0-9]{32}$/.test(epoch) ? epoch : undefined,
      };
    },
  });
  // A failed refresh must not keep stale capability data available to gating controls.
  return {
    ...query,
    data: query.isError ? undefined : query.data?.capabilities,
    libraryEpoch: query.isError ? undefined : query.data?.epoch,
  };
}
