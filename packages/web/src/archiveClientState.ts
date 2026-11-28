import {
  archiveClientState,
  clientStateKey,
  type ArchiveClientState,
  type ClientStateEntry,
} from '../../core/src/archive-client-state.js';

type ClientStorage = Pick<Storage, 'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;
export interface ClientStores {
  local: ClientStorage;
  session?: ClientStorage;
}
function capture(stores: ClientStores, recovery: boolean): ArchiveClientState {
  const entries: ClientStateEntry[] = [];
  for (const scope of ['local', 'session'] as const) {
    if (scope === 'session' && !recovery) continue;
    const storage = stores[scope];
    if (!storage) {
      if (recovery)
        throw new Error('Session storage is unavailable. Retry the transfer after reopening Brew.');
      continue;
    }
    const length = storage.length;
    for (let index = 0; index < length; index++) {
      const key = storage.key(index);
      if (key === null) throw new Error('Browser data changed during capture. Retry the transfer.');
      if (!clientStateKey(scope, key, recovery)) continue;
      const value = storage.getItem(key);
      if (value === null)
        throw new Error('Browser data changed during capture. Retry the transfer.');
      entries.push([scope, key, value]);
    }
    if (storage.length !== length)
      throw new Error('Browser data changed during capture. Retry the transfer.');
  }
  return archiveClientState({ version: 1, entries }, recovery);
}
/** Read failure is an export failure, never an empty or partial successful snapshot. */
export function captureClientState(stores: ClientStores, recovery = false): ArchiveClientState {
  const result = capture(stores, recovery);
  if (JSON.stringify(result) !== JSON.stringify(capture(stores, recovery)))
    throw new Error('Browser data changed during capture. Retry the transfer.');
  return result;
}
function write(stores: ClientStores, state: ArchiveClientState, recovery: boolean) {
  const current = capture(stores, recovery);
  // Free old values first so a valid destination-sized snapshot can fit within its quota.
  for (const [scope, key] of current.entries) stores[scope]!.removeItem(key);
  for (const [scope, key, value] of state.entries) stores[scope]!.setItem(key, value);
}
export class ClientStateApplyError extends Error {
  readonly failure: unknown;
  readonly rollbackFailure?: unknown;
  constructor(
    readonly previous: ArchiveClientState,
    options: { cause: unknown; failure?: unknown },
  ) {
    const rollbackFailed = Object.hasOwn(options, 'failure');
    super(
      rollbackFailed
        ? 'Browser data could not be restored. Keep this transfer open and retry recovery.'
        : 'Browser data could not be applied. The previous browser data was restored. Retry recovery.',
      { cause: options.cause },
    );
    this.failure = rollbackFailed ? options.failure : options.cause;
    this.rollbackFailure = rollbackFailed ? options.cause : undefined;
  }
}
/** Caller holds the origin transfer lock and retains a durable recovery copy until acknowledgement. */
export function applyClientState(
  stores: ClientStores,
  incoming: ArchiveClientState,
  recovery = false,
) {
  const state = archiveClientState(incoming, recovery),
    before = captureClientState(stores, recovery);
  try {
    write(stores, state, recovery);
    if (JSON.stringify(captureClientState(stores, recovery)) !== JSON.stringify(state))
      throw new Error('Browser data changed while applying this transfer.');
  } catch (failure) {
    try {
      write(stores, before, recovery);
      if (JSON.stringify(captureClientState(stores, recovery)) !== JSON.stringify(before))
        throw new Error('Browser data changed during transfer recovery.', { cause: failure });
    } catch (rollbackFailure) {
      throw new ClientStateApplyError(before, { cause: rollbackFailure, failure });
    }
    throw new ClientStateApplyError(before, { cause: failure });
  }
}
