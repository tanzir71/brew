import {
  archiveClientState,
  type ArchiveClientState,
} from '../../../core/src/archive-client-state';

export const clientLibraryKey = 'brew:client-library';
const databaseName = 'brew-client-profiles';
const storeName = 'recovery';
export interface ProfileRecovery {
  id: string;
  createdAt: string;
  previousEpoch: string | null;
  epoch: string;
  before: ArchiveClientState;
  after: ArchiveClientState;
  tab?: string;
  transferIntent?: string | null;
}
export function readClientLibrary() {
  const epoch = localStorage.getItem(clientLibraryKey);
  if (epoch !== null && !/^[a-f0-9]{32}$/.test(epoch))
    throw new Error(
      'This browser’s library identity could not be read. Keep its browser data and retry.',
    );
  return epoch;
}
export function bindClientLibrary(epoch: string) {
  if (!/^[a-f0-9]{32}$/.test(epoch))
    throw new Error('Brew did not report a valid library identity.');
  localStorage.setItem(clientLibraryKey, epoch);
  if (readClientLibrary() !== epoch)
    throw new Error('This browser’s library identity could not be saved. Retry recovery.');
}
/** Keep display preferences, but never reuse IDs or saved queries from a different library. */
export function profilePreferences(before: ArchiveClientState): ArchiveClientState {
  return archiveClientState({
    version: 1,
    entries: before.entries.filter(
      ([scope, key]) =>
        scope === 'local' &&
        key !== 'brew:saved-searches' &&
        key !== 'brew:last-brew' &&
        key !== 'brew:last-export' &&
        !key.startsWith('brew:density:'),
    ),
  });
}
async function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () =>
      reject(new Error('Close other Brew tabs and retry saving browser recovery data.'));
  });
}
async function transaction<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
) {
  const database = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = database.transaction(storeName, mode, { durability: 'strict' });
      const request = work(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () =>
        reject(tx.error ?? request.error ?? new Error('Browser recovery storage was interrupted.'));
      tx.onerror = () => {
        /* onabort retains the final transaction failure. */
      };
    });
  } finally {
    database.close();
  }
}
export async function saveProfileRecovery(value: ProfileRecovery) {
  await transaction('readwrite', (store) => store.put(value));
  if (JSON.stringify(await readProfileRecovery(value.id)) !== JSON.stringify(value))
    throw new Error(
      'The browser recovery copy could not be verified. Your current browser data has been kept.',
    );
}
export async function readProfileRecovery(id: string): Promise<ProfileRecovery> {
  const value = await transaction<ProfileRecovery | undefined>('readonly', (store) =>
    store.get(id),
  );
  if (!value) throw new Error('The previous browser data is unavailable. Keep recovery open.');
  archiveClientState(value.before, true);
  archiveClientState(value.after, true);
  return value;
}
export async function profileRecoveryCopies(): Promise<ProfileRecovery[]> {
  return (await transaction<ProfileRecovery[]>('readonly', (store) => store.getAll())).sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt),
  );
}
export const profileRecoveryCount = () => transaction('readonly', (store) => store.count());
export async function downloadProfileRecovery() {
  const copies = await profileRecoveryCopies();
  if (!copies.length) throw new Error('There are no previous browser-data copies in this browser.');
  const blob = new Blob(
    [
      JSON.stringify({
        format: 'brew-browser-recovery',
        version: 1,
        copies: copies.map(({ after: ignored, ...copy }) => {
          void ignored;
          return copy;
        }),
      }),
    ],
    { type: 'application/json' },
  );
  const url = URL.createObjectURL(blob),
    link = document.createElement('a');
  link.href = url;
  link.download = 'brew-browser-recovery.json';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
