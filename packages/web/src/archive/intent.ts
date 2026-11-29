export const clientTransferKey = 'brew:client-transfer';
export const clientTransferLock = 'brew:client-transfer';
const generationKey = 'brew:client-transfer-generation';
const tabKey = 'brew:client-transfer-tab';
const sessionOwnerKey = 'brew:client-transfer-session';
export interface ClientTransferIntent {
  version: 1;
  base: '/api/archive' | '/api/archive/staged';
  id: string;
  kind: 'confirm' | 'undo' | 'adopt' | 'resume' | 'repair';
  tab: string;
  epoch?: string;
  before?: string;
  incoming?: string;
  current?: string;
  applied?: string;
  requested?: boolean;
  legacyPreferences?: Record<string, string>;
  backup?: string;
  status?: 'complete' | 'undone';
}
const validId = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
export const clientNonce = () => crypto.randomUUID().replaceAll('-', '');
/** Runtime ownership stays in this tab; it is never captured or exported as library data. */
export function rememberTransferSession(id: string, before: string) {
  if (!validId(id) || !validId(before)) throw new Error('Invalid browser recovery identity.');
  const value = JSON.stringify([id, before]);
  sessionStorage.setItem(sessionOwnerKey, value);
  if (sessionStorage.getItem(sessionOwnerKey) !== value)
    throw new Error('This tab’s recovery identity could not be saved. Retry before importing.');
}
export function ownsTransferSession(id: string, before: string) {
  return sessionStorage.getItem(sessionOwnerKey) === JSON.stringify([id, before]);
}
export function transferTab() {
  let tab = sessionStorage.getItem(tabKey);
  if (!validId(tab)) {
    tab = clientNonce();
    sessionStorage.setItem(tabKey, tab);
  }
  return tab!;
}
export function readClientIntent(
  storage: Pick<Storage, 'getItem'> = localStorage,
): ClientTransferIntent | null {
  const raw = storage.getItem(clientTransferKey);
  if (raw === null) return null;
  let value: ClientTransferIntent;
  try {
    value = JSON.parse(raw) as ClientTransferIntent;
  } catch {
    throw new Error(
      'The saved library-transfer details could not be read. Keep this browser data and retry recovery.',
    );
  }
  if (
    !value ||
    value.version !== 1 ||
    !['/api/archive', '/api/archive/staged'].includes(value.base) ||
    !validId(value.id) ||
    !validId(value.tab) ||
    !['confirm', 'undo', 'adopt', 'resume', 'repair'].includes(value.kind) ||
    (value.requested !== undefined && typeof value.requested !== 'boolean') ||
    [value.before, value.incoming, value.current, value.applied, value.epoch, value.backup].some(
      (id) => id !== undefined && !validId(id),
    ) ||
    (value.kind === 'confirm' && (!value.before || !value.incoming)) ||
    (value.kind === 'undo' && !value.current) ||
    (value.kind === 'adopt' && !value.epoch) ||
    (value.kind === 'repair' && (!value.backup || !value.epoch)) ||
    (value.kind === 'resume' &&
      (!value.backup || !value.epoch || !['complete', 'undone'].includes(value.status ?? '')))
  )
    throw new Error(
      'The saved library-transfer details are invalid. Keep this browser data and retry recovery.',
    );
  return value;
}
export function saveClientIntent(value: ClientTransferIntent) {
  const raw = JSON.stringify(value);
  const generation = clientNonce();
  localStorage.setItem(generationKey, generation);
  if (localStorage.getItem(generationKey) !== generation)
    throw new Error('Transfer coordination could not be saved. Check browser storage and retry.');
  localStorage.setItem(clientTransferKey, raw);
  if (localStorage.getItem(clientTransferKey) !== raw)
    throw new Error(
      'Transfer recovery details could not be saved. Check browser storage and retry.',
    );
  window.dispatchEvent(new Event('brew:client-transfer'));
}
export function assertClientStateWritable(storage: Pick<Storage, 'getItem'>) {
  if (storage.getItem(clientTransferKey) !== null)
    throw new Error('Finish the pending library transfer before changing browser data.');
}
/** Every product-owned browser write cooperates with the origin-wide transfer lock. */
export async function withClientStateWrite<T>(work: () => T): Promise<T> {
  assertClientStateWritable(localStorage);
  const generation = localStorage.getItem(generationKey);
  const write = () => {
    assertClientStateWritable(localStorage);
    if (localStorage.getItem(generationKey) !== generation)
      throw new Error(
        'A library transfer changed this browser data. Retry your change in the reopened library.',
      );
    return work();
  };
  if (!navigator.locks) return write();
  return navigator.locks.request(clientTransferLock, { mode: 'exclusive' }, () => write());
}
