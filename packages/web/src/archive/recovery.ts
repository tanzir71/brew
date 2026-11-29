import type { ArchiveReceipt, ArchiveReview } from '../../../core/src/archive';
import {
  archiveClientState,
  readClientState,
  stageClientState,
  type ArchiveClientState,
} from '../../../core/src/archive-client-state';
import { applyClientState, captureClientState } from '../archiveClientState';
import { preferenceOptions, saveBrowserPreference, type Preference } from '../browserPreferences';
import { navigationLinks } from '../navigationHref';
import {
  archiveClientStatePort,
  clientStateHttpPort,
  archivePost,
  archiveRequest,
  ArchiveClientRequestError,
  currentArchiveEpoch,
  ObsoleteClientTransferError,
} from './client';
import {
  clientNonce,
  clientTransferKey,
  clientTransferLock,
  readClientIntent,
  saveClientIntent,
  transferTab,
  rememberTransferSession,
  ownsTransferSession,
  type ClientTransferIntent,
} from './intent';
import {
  bindClientLibrary,
  readClientLibrary,
  readProfileRecovery,
  saveProfileRecovery,
  profilePreferences,
  downloadProfileRecovery,
} from './profile';

let running: Promise<void> | undefined;
const stores = () => ({ local: localStorage, session: sessionStorage });
function reopen() {
  globalThis.history.replaceState(null, '', navigationLinks.href('/settings/runs'));
  globalThis.location.reload();
}
function finish() {
  localStorage.removeItem(clientTransferKey);
  if (localStorage.getItem(clientTransferKey) !== null)
    throw new Error(
      'The transfer finished, but its recovery details could not be cleared. Check browser storage and retry.',
    );
  window.dispatchEvent(new Event('brew:client-transfer'));
  reopen();
}
async function exclusive(work: () => Promise<void>) {
  if (running) return running;
  if (!navigator.locks)
    throw new Error(
      'This browser cannot coordinate a safe transfer. Use a browser with Web Locks.',
    );
  const pending = navigator.locks.request(
    clientTransferLock,
    { mode: 'exclusive' },
    async (lock) => {
      if (!lock)
        throw new Error(
          'Another tab is finishing this transfer. Wait for it or retry recovery here.',
        );
      await work();
    },
  );
  running = pending;
  try {
    await pending;
  } finally {
    if (running === pending) running = undefined;
  }
}
function legacyState(
  before: ArchiveClientState,
  preferences?: Record<string, string>,
): ArchiveClientState {
  const values = new Map(
    before.entries
      .filter(
        ([scope, key]) =>
          scope === 'local' &&
          key !== 'brew:saved-searches' &&
          key !== 'brew:last-brew' &&
          !key.startsWith('brew:density:'),
      )
      .map(([, key, value]) => [key, value]),
  );
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  for (const [key, value] of Object.entries(preferences ?? {}))
    if (
      Object.hasOwn(preferenceOptions, key) &&
      (preferenceOptions[key as Preference] as readonly string[]).includes(value)
    )
      saveBrowserPreference(storage, key as Preference, value);
  return archiveClientState({
    version: 1,
    entries: [...values].map(([key, value]) => ['local', key, value]),
  });
}
async function prepare(intent: ClientTransferIntent) {
  if (intent.requested) return intent;
  const tab = transferTab();
  if (intent.kind === 'confirm') {
    if (tab !== intent.tab) {
      intent = {
        ...intent,
        tab,
        before: clientNonce(),
        ...(intent.legacyPreferences !== undefined ? { incoming: clientNonce() } : {}),
      };
      saveClientIntent(intent);
    }
    await stageClientState(
      archiveClientStatePort,
      intent.before!,
      captureClientState(stores(), true),
      true,
    );
    if (intent.legacyPreferences !== undefined) {
      const before = await readClientState(archiveClientStatePort, intent.before!, true);
      await stageClientState(
        archiveClientStatePort,
        intent.incoming!,
        legacyState(before, intent.legacyPreferences),
      );
    }
    rememberTransferSession(intent.id, intent.before!);
  } else {
    if (tab !== intent.tab) {
      intent = { ...intent, tab, current: clientNonce() };
      saveClientIntent(intent);
    }
    await stageClientState(
      clientStateHttpPort(undefined, intent.epoch),
      intent.current!,
      captureClientState(stores(), true),
      true,
    );
  }
  intent = { ...intent, requested: true };
  saveClientIntent(intent);
  return intent;
}
async function mutateReceipt(
  intent: ClientTransferIntent,
  action: 'confirm' | 'undo' | 'acknowledge' | 'recover',
  body: unknown,
): Promise<ArchiveReceipt> {
  try {
    return await archivePost(`${intent.base}/${intent.id}/${action}`, body);
  } catch (error) {
    if (error instanceof ArchiveClientRequestError && error.status < 500) throw error;
    // A missing response is not proof of rollback. Read the durable receipt before retrying.
    const receipt = await archiveRequest<ArchiveReceipt | null>(
      `${intent.base}/${intent.id}`,
    ).catch(() => {
      throw error;
    });
    if (
      receipt &&
      (action === 'confirm' ||
        (action === 'undo' && receipt.status === 'undone') ||
        (action === 'acknowledge' && receipt.clientState?.pending === false) ||
        (action === 'recover' &&
          receipt.clientState?.recoveryOnly === true &&
          receipt.clientState.epoch === intent.epoch &&
          receipt.status === intent.status))
    )
      return receipt;
    throw error;
  }
}
async function recoveryReceipt(intent: ClientTransferIntent, allowMissing = false) {
  try {
    const receipt = await archiveRequest<ArchiveReceipt | null>(`${intent.base}/${intent.id}`);
    if (receipt?.restartRequired)
      throw new Error(
        'The library changed, but Brew could not reopen it. Retry after restarting Brew, or undo this import.',
      );
    return receipt;
  } catch (error) {
    if (error instanceof ArchiveClientRequestError && error.status === 404) {
      const expected = intent.epoch ?? readClientLibrary();
      if (expected && expected !== (await currentArchiveEpoch()))
        throw new ObsoleteClientTransferError();
      if (allowMissing) return null;
    }
    throw error;
  }
}
async function recover() {
  let intent = readClientIntent();
  if (!intent) return;
  if (intent.kind === 'repair') {
    const saved = await readProfileRecovery(intent.backup!);
    if (saved.epoch !== intent.epoch || intent.epoch !== (await currentArchiveEpoch()))
      throw new ObsoleteClientTransferError();
    if (!intent.requested) {
      await archivePost(`${intent.base}/repair`, { id: intent.id, epoch: intent.epoch });
      intent = { ...intent, requested: true };
      saveClientIntent(intent);
    }
    if (intent.epoch !== (await currentArchiveEpoch())) throw new ObsoleteClientTransferError();
    finish();
    return;
  }
  if (intent.kind === 'resume') {
    const saved = await readProfileRecovery(intent.backup!);
    if (saved.epoch !== intent.epoch || intent.epoch !== (await currentArchiveEpoch()))
      throw new ObsoleteClientTransferError();
    const receipt = await mutateReceipt(intent, 'recover', {
      epoch: intent.epoch,
      status: intent.status,
    });
    if (receipt.restartRequired)
      throw new Error('Restart Brew before finishing this library recovery.');
    if (
      !receipt.clientState?.recoveryOnly ||
      receipt.clientState.epoch !== intent.epoch ||
      receipt.status !== intent.status ||
      intent.epoch !== (await currentArchiveEpoch())
    )
      throw new ObsoleteClientTransferError();
    if (!intent.applied || intent.tab !== transferTab()) {
      const after =
        receipt.status === 'undone' ? undoBrowserState(receipt, saved.after) : saved.after;
      applyClientState(stores(), after, true);
      intent = { ...intent, tab: transferTab(), requested: true, applied: clientNonce() };
      saveClientIntent(intent);
    }
    await stageClientState(
      clientStateHttpPort(undefined, intent.epoch),
      intent.applied!,
      captureClientState(stores(), true),
      true,
    );
    const acknowledged = await mutateReceipt(intent, 'acknowledge', { applied: intent.applied });
    if (
      acknowledged.clientState?.pending ||
      acknowledged.restartRequired ||
      intent.epoch !== (await currentArchiveEpoch())
    )
      throw new Error('The transfer still needs recovery. Keep this page open and retry.');
    bindClientLibrary(intent.epoch!);
    finish();
    return;
  }
  if (intent.kind === 'adopt') {
    const saved = await readProfileRecovery(intent.id);
    if (saved.epoch !== intent.epoch)
      throw new Error('The browser recovery copy has a different library identity.');
    await checkProfileEpoch(saved.epoch);
    applyClientState(stores(), saved.after, true);
    await checkProfileEpoch(saved.epoch);
    bindClientLibrary(saved.epoch);
    finish();
    return;
  }
  const saved = await recoveryReceipt(intent);
  if (saved?.clientState && saved.clientState.epoch !== (await currentArchiveEpoch()))
    throw new ObsoleteClientTransferError();
  intent = await prepare(intent);
  const receipt = await mutateReceipt(
    intent,
    intent.kind === 'confirm' ? 'confirm' : 'undo',
    intent.kind === 'confirm'
      ? { confirm: true, client: { before: intent.before, incoming: intent.incoming } }
      : { currentClientState: intent.current },
  );
  if (receipt.restartRequired)
    throw new Error(
      'The library changed, but Brew could not reopen it. Retry after restarting Brew, or undo this import.',
    );
  if (!receipt.clientState)
    throw new Error(
      'This Brew version cannot restore the complete browser data. Keep recovery open and use an updated version.',
    );
  if (receipt.clientState.epoch !== (await currentArchiveEpoch()))
    throw new ObsoleteClientTransferError();
  if (intent.kind === 'confirm' && receipt.status === 'undone') {
    intent = {
      ...intent,
      kind: 'undo',
      current: clientNonce(),
      applied: undefined,
      requested: true,
    };
    saveClientIntent(intent);
  }
  if (!intent.applied || intent.tab !== transferTab()) {
    const incoming = await readClientState(
      archiveClientStatePort,
      receipt.clientState.ref,
      receipt.status === 'undone',
    );
    applyClientState(
      stores(),
      receipt.status === 'undone' ? undoBrowserState(receipt, incoming) : incoming,
      true,
    );
    intent = { ...intent, tab: transferTab(), applied: clientNonce() };
    saveClientIntent(intent);
  }
  const current = captureClientState(stores(), true);
  // Replaying a partial proof checks every saved piece; it cannot mix a newer local edit into the old image.
  await stageClientState(
    clientStateHttpPort(undefined, receipt.clientState.epoch),
    intent.applied!,
    current,
    true,
  );
  const acknowledged = await mutateReceipt(intent, 'acknowledge', { applied: intent.applied });
  if (acknowledged.clientState?.pending || acknowledged.restartRequired)
    throw new Error('The transfer still needs recovery. Keep this page open and retry.');
  bindClientLibrary(receipt.clientState.epoch);
  finish();
}
function undoBrowserState(receipt: ArchiveReceipt, state: ArchiveClientState) {
  return receipt.clientState && ownsTransferSession(receipt.id, receipt.clientState.before)
    ? state
    : archiveClientState({
        version: 1,
        entries: state.entries.filter(([scope]) => scope === 'local'),
      });
}
async function checkProfileEpoch(epoch: string) {
  // Cloudflare's public health check deliberately does not open a library.
  const response = await fetch('/api/capabilities', { cache: 'no-store' });
  if (!response.ok || response.headers.get('x-brew-library-epoch') !== epoch)
    throw new Error(
      'The library changed again. Keep recovery open and return to the browser-data choice.',
    );
}
/** First association does not alter data; later associations require a durable local backup and a choice. */
export async function checkClientProfile(epoch: string, receipt: ArchiveReceipt | null) {
  let needsChoice = false;
  await exclusive(async () => {
    if (readClientIntent()) return;
    await checkProfileEpoch(epoch);
    const previous = readClientLibrary();
    needsChoice = previous !== epoch && (previous !== null || receipt !== null);
    if (!needsChoice) bindClientLibrary(epoch);
  });
  return needsChoice;
}
export function adoptClientProfile(
  base: ClientTransferIntent['base'],
  epoch: string,
  receipt: ArchiveReceipt | null,
  useImported: boolean,
) {
  return exclusive(async () => {
    if (readClientIntent()) throw new Error('Finish the pending library transfer first.');
    await checkProfileEpoch(epoch);
    const before = captureClientState(stores(), true);
    let after = profilePreferences(before);
    if (useImported) {
      if (
        !receipt?.clientState ||
        receipt.clientState.pending ||
        receipt.clientState.epoch !== epoch
      )
        throw new Error('The imported browser data is unavailable. Retry checking the library.');
      const source = await readClientState(
        archiveClientStatePort,
        receipt.clientState.ref,
        receipt.status === 'undone',
      );
      // Session Undo is specific to the browser that performed the original transfer.
      after = archiveClientState({
        version: 1,
        entries: source.entries.filter(([scope]) => scope === 'local'),
      });
    }
    const id = clientNonce();
    await saveProfileRecovery({
      id,
      tab: transferTab(),
      createdAt: new Date().toISOString(),
      previousEpoch: readClientLibrary(),
      epoch,
      before,
      after,
    });
    await checkProfileEpoch(epoch);
    saveClientIntent({ version: 1, base, id, kind: 'adopt', tab: transferTab(), epoch });
    await recover();
  });
}
/** Explicit owner recovery starts with this profile's verified copy, never another profile's before image. */
export function resumeClientRecovery(base: ClientTransferIntent['base'], offered: ArchiveReceipt) {
  return exclusive(async () => {
    const receipt = await archiveRequest<ArchiveReceipt | null>(`${base}/${offered.id}`);
    if (
      !receipt?.clientState ||
      receipt.restartRequired ||
      receipt.status !== offered.status ||
      receipt.clientState.epoch !== offered.clientState?.epoch ||
      receipt.clientState.epoch !== (await currentArchiveEpoch())
    )
      throw new Error(
        'The transfer changed. Retry checking recovery before choosing this browser.',
      );
    const before = captureClientState(stores(), true);
    const source = await readClientState(
      archiveClientStatePort,
      receipt.clientState.ref,
      receipt.status === 'undone',
    );
    const after = receipt.status === 'undone' ? undoBrowserState(receipt, source) : source;
    const backup = clientNonce(),
      tab = transferTab();
    await saveProfileRecovery({
      id: backup,
      tab,
      epoch: receipt.clientState.epoch,
      previousEpoch: readClientLibrary(),
      createdAt: new Date().toISOString(),
      before,
      after,
      transferIntent: localStorage.getItem(clientTransferKey),
    });
    if (receipt.clientState.epoch !== (await currentArchiveEpoch()))
      throw new ObsoleteClientTransferError();
    saveClientIntent({
      version: 1,
      base,
      id: receipt.id,
      kind: 'resume',
      backup,
      tab,
      epoch: receipt.clientState.epoch,
      status: receipt.status,
    });
    await recover();
  });
}
export function repairClientCoordination(base: ClientTransferIntent['base']) {
  return exclusive(async () => {
    const epoch = await currentArchiveEpoch();
    const before = captureClientState(stores(), true),
      id = clientNonce(),
      tab = transferTab();
    await saveProfileRecovery({
      id,
      tab,
      epoch,
      previousEpoch: readClientLibrary(),
      createdAt: new Date().toISOString(),
      before,
      after: before,
      transferIntent: localStorage.getItem(clientTransferKey),
    });
    if (epoch !== (await currentArchiveEpoch())) throw new ObsoleteClientTransferError();
    saveClientIntent({ version: 1, base, id, backup: id, kind: 'repair', tab, epoch });
    await recover();
  });
}
export function downloadCurrentBrowserData() {
  const value = {
    format: 'brew-current-browser-data',
    version: 1,
    state: captureClientState(stores(), true),
    transferIntent: localStorage.getItem(clientTransferKey),
    library: localStorage.getItem('brew:client-library'),
  };
  const blob = new Blob([JSON.stringify(value)], { type: 'application/json' });
  const url = URL.createObjectURL(blob),
    link = document.createElement('a');
  link.href = url;
  link.download = 'brew-current-browser-data.json';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
// A stale renderer must not recreate an intent another tab has already completed.
export const recoverClientTransfer = () =>
  exclusive(async () => {
    if (!readClientIntent()) {
      reopen();
      return;
    }
    await recover();
  });
export function recoveryIntent(
  base: ClientTransferIntent['base'],
  receipt: ArchiveReceipt,
): ClientTransferIntent {
  if (!receipt.clientState)
    throw new Error('The saved transfer has no browser-data recovery snapshot.');
  return {
    version: 1,
    base,
    id: receipt.id,
    kind: receipt.status === 'undone' ? 'undo' : 'confirm',
    tab: clientNonce(),
    before: receipt.clientState.before,
    incoming: receipt.clientState.incoming,
    current: clientNonce(),
    requested: true,
  };
}
export function confirmWithClientState(base: ClientTransferIntent['base'], review: ArchiveReview) {
  return exclusive(async () => {
    if (readClientIntent()) throw new Error('Finish the pending library transfer first.');
    if (review.client?.protocol !== 1)
      throw new Error(
        'Review this archive with an updated Brew version before replacing browser data.',
      );
    saveClientIntent({
      version: 1,
      base,
      id: review.id,
      kind: 'confirm',
      tab: transferTab(),
      epoch: readClientLibrary() ?? undefined,
      before: clientNonce(),
      incoming: review.client.incoming ?? clientNonce(),
      legacyPreferences: review.client.incoming ? undefined : (review.client.preferences ?? {}),
    });
    await recover();
  });
}
export function undoWithClientState(base: ClientTransferIntent['base'], id: string) {
  return exclusive(async () => {
    if (readClientIntent()) throw new Error('Finish the pending library transfer first.');
    saveClientIntent({
      version: 1,
      base,
      id,
      kind: 'undo',
      tab: transferTab(),
      epoch: readClientLibrary() ?? undefined,
      current: clientNonce(),
    });
    await recover();
  });
}
export function undoInterruptedClientTransfer() {
  return exclusive(async () => {
    const intent = readClientIntent();
    if (!intent || intent.kind !== 'confirm') return;
    const receipt = await archiveRequest<ArchiveReceipt | null>(`${intent.base}/${intent.id}`);
    if (!receipt)
      throw new Error(
        'This import has not completed. Cancel the review to keep the current library.',
      );
    if (receipt.clientState?.recoveryOnly)
      throw new Error(
        'Recovery kept the current library. Retry to finish applying its browser data.',
      );
    if (receipt.status === 'complete' && receipt.clientState?.pending) {
      // A failed application may have left a partial local image. Restore the durable
      // before snapshot before submitting Undo's exact proof; views remain gated.
      applyClientState(
        stores(),
        undoBrowserState(
          receipt,
          await readClientState(archiveClientStatePort, receipt.clientState.before, true),
        ),
        true,
      );
    }
    saveClientIntent({
      version: 1,
      base: intent.base,
      id: intent.id,
      kind: 'undo',
      tab: transferTab(),
      epoch: receipt.clientState?.epoch,
      current: clientNonce(),
    });
    await recover();
  });
}
export function cancelClientTransfer() {
  return exclusive(async () => {
    const intent = readClientIntent();
    if (!intent) throw new Error('Finish restoring the previous library before leaving recovery.');
    if (intent.kind === 'resume' || intent.kind === 'repair') {
      if (intent.epoch === (await currentArchiveEpoch()))
        throw new Error('Finish this browser recovery before reopening the library.');
      if (intent.kind === 'repair') {
        finish();
        return;
      }
      const saved = await readProfileRecovery(intent.backup!);
      applyClientState(
        stores(),
        saved.tab === transferTab()
          ? saved.before
          : archiveClientState({
              version: 1,
              entries: saved.before.entries.filter(([scope]) => scope === 'local'),
            }),
        true,
      );
      if (saved.previousEpoch) bindClientLibrary(saved.previousEpoch);
      else localStorage.removeItem('brew:client-library');
      finish();
      return;
    }
    if (intent.kind === 'adopt') {
      const saved = await readProfileRecovery(intent.id);
      applyClientState(
        stores(),
        saved.tab === transferTab()
          ? saved.before
          : archiveClientState({
              version: 1,
              entries: saved.before.entries.filter(([scope]) => scope === 'local'),
            }),
        true,
      );
      // Keep the previous binding so reopening asks again instead of admitting stale IDs.
      if (saved.previousEpoch) bindClientLibrary(saved.previousEpoch);
      else localStorage.removeItem('brew:client-library');
      finish();
      return;
    }
    let original: ArchiveReceipt | null;
    try {
      original = await recoveryReceipt(intent, true);
    } catch (error) {
      if (!(error instanceof ObsoleteClientTransferError)) throw error;
      finish();
      return;
    }
    if (original?.clientState && original.clientState.epoch !== (await currentArchiveEpoch())) {
      // This immutable namespace can never become current again; its delayed writes are fenced.
      finish();
      return;
    }
    // A successful transactional cancellation prevents an in-flight operation from later committing.
    await archiveRequest(
      `${intent.base}/${intent.id}${intent.kind === 'undo' ? '?currentClientState=' + intent.current : ''}`,
      { method: 'DELETE' },
    );
    if (intent.kind === 'undo') {
      const receipt = await archiveRequest<ArchiveReceipt | null>(`${intent.base}/${intent.id}`);
      if (
        receipt?.clientState?.pending &&
        receipt.clientState.epoch === (await currentArchiveEpoch())
      ) {
        // Cancel only this Undo proof, then finish the already-committed import without replacing SQL again.
        saveClientIntent({
          version: 1,
          base: intent.base,
          id: intent.id,
          kind: 'confirm',
          tab: transferTab(),
          before: receipt.clientState.before,
          incoming: receipt.clientState.incoming,
          requested: true,
          epoch: receipt.clientState.epoch,
        });
        await recover();
        return;
      }
    }
    finish();
  });
}
export async function downloadPendingPrevious(seed?: ClientTransferIntent) {
  let intent: ClientTransferIntent | null = seed ?? null;
  if (!intent) intent = readClientIntent();
  if (!intent) return;
  if (intent.kind === 'adopt' || intent.kind === 'resume' || intent.kind === 'repair')
    return downloadProfileRecovery();
  return downloadPreviousLibrary(intent.base, intent.id);
}
export async function downloadPreviousLibrary(base: ClientTransferIntent['base'], id: string) {
  let blob: Blob;
  if (base === '/api/archive/staged') {
    const { previousStagedArchive } = await import('./staged');
    blob = await previousStagedArchive(id);
  } else {
    const response = await fetch(`/api/archive/${id}/previous.brew`, { cache: 'no-store' });
    if (!response.ok)
      throw new Error('The previous-library backup could not be downloaded. Retry recovery.');
    blob = await response.blob();
  }
  const url = URL.createObjectURL(blob),
    link = document.createElement('a');
  link.href = url;
  link.download = 'brew-previous.brew';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
