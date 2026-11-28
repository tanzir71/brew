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
