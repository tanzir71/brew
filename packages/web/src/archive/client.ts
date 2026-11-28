import type { ClientStatePort } from '../../../core/src/archive-client-state';
export class ArchiveClientRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function archiveRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, cache: 'no-store' }),
    value = await response.json();
  if (!response.ok)
    throw new ArchiveClientRequestError(
      response.status,
      value.error ?? 'Could not complete library-transfer recovery.',
    );
  return value;
}
export const archivePost = <T>(
  url: string,
  value: unknown,
  method = 'POST',
  signal?: AbortSignal,
) =>
  archiveRequest<T>(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
    signal,
  });
const base = '/api/archive/client-state';
export const clientStateHttpPort = (
  signal?: AbortSignal,
  expectedEpoch?: string,
): ClientStatePort => ({
  begin: (id, metadata) =>
    archivePost(
      base + '/' + id,
      { ...metadata, ...(expectedEpoch ? { expectedEpoch } : {}) },
      'POST',
      signal,
    ),
  put: (id, start, pieces) => archivePost(base + '/' + id, { start, pieces }, 'PUT', signal),
  status: (id) => archiveRequest(base + '/' + id, { signal }),
  page: (id, start = 0, limit = 8) =>
    archiveRequest(`${base}/${id}/pieces?start=${start}&limit=${limit}`, { signal }),
});
export const archiveClientStatePort = clientStateHttpPort();
export class ObsoleteClientTransferError extends Error {
  readonly code = 'brew_transfer_obsolete';
  constructor() {
    super(
      'The library state changed. Open the current library to choose its browser data. Your current browser data has been kept.',
    );
  }
}
/** Archive control reads report current identity without upgrading the mounted view's namespace. */
export async function currentArchiveEpoch() {
  const response = await fetch(base + '/identity', { cache: 'no-store' });
  const epoch = response.headers.get('x-brew-library-epoch');
  if (!response.ok || !epoch || !/^[a-f0-9]{32}$/.test(epoch))
    throw new Error('Could not verify the current library. Keep recovery open and retry.');
  return epoch;
}
