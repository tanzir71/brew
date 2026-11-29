import type { ArchiveApiPort } from '../../../packages/api/src/archive-port.js';
import {
  ArchiveError,
  archivePreferences,
  type ArchiveReceipt,
  type ArchiveClientConfirmation,
  type ArchiveRecovery,
} from '../../../packages/core/src/archive.js';
import { createBrowserArchive, inspectBrowserArchive } from './archive.js';
import type { BrowserDatabase } from './index.js';
import type { ArchiveRows } from '../../../packages/db/src/archive-sql.js';
import { browserArchiveMaxUploadBytes } from './archive-policy.js';
import {
  stageClientState,
  readClientState,
  type ClientStatePort,
} from '../../../packages/core/src/archive-client-state.js';

export class BrowserArchiveOwner implements ArchiveApiPort {
  readonly maxUploadBytes = browserArchiveMaxUploadBytes;
  private queue = Promise.resolve();
  readonly clientState: ClientStatePort = {
    begin: (id, metadata) => this.database().clientStateOperation({ kind: 'begin', id, metadata }),
    put: (id, start, pieces) =>
      this.database().clientStateOperation({ kind: 'put', id, start, pieces }),
    status: (id) => this.database().clientStateOperation({ kind: 'status', id }),
    page: (id, start, limit) =>
      this.database().clientStateOperation({ kind: 'page', id, start, limit }),
  };
  constructor(
    private readonly database: () => BrowserDatabase,
    private readonly transition: (work: () => Promise<ArchiveReceipt>) => Promise<ArchiveReceipt>,
    private readonly recoveryOnly: () => boolean = () => false,
  ) {}
  private change(work: () => Promise<ArchiveReceipt>) {
    const result = this.queue.then(work);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  async export(preferences?: Record<string, string>, stateRef?: string) {
    const clientState = stateRef ? await readClientState(this.clientState, stateRef) : undefined;
    const rows = await this.database().archiveRows(stateRef);
    return createBrowserArchive(rows, {
      createdAt: new Date().toISOString(),
      source: 'browser',
      preferences: archivePreferences(preferences),
      clientState,
    });
  }
  async review(bytes: Uint8Array, preferences?: Record<string, string>, clientProtocol?: 1) {
    if (bytes.length > this.maxUploadBytes)
      throw new ArchiveError(413, 'This archive exceeds this browser’s upload limit.');
    const imported = await inspectBrowserArchive(bytes);
    if (imported.manifest.version !== 1 && clientProtocol !== 1)
      throw new ArchiveError(
        501,
        'Client-state archive import is not enabled yet. Keep this file and use an updated Brew instance when the workflow is available.',
      );
    if (clientProtocol !== undefined && clientProtocol !== 1)
      throw new ArchiveError(400, 'Use a supported browser-data transfer protocol.');
    const incoming =
      clientProtocol === 1 && imported.manifest.clientState
        ? await stageClientState(
            this.clientState,
            crypto.randomUUID().replaceAll('-', ''),
            imported.manifest.clientState,
          )
        : undefined;
    const { clientState: ignoredState, ...descriptor } = imported.manifest;
    void ignoredState;
    return this.database().archiveOperation<Awaited<ReturnType<ArchiveApiPort['review']>>>({
      kind: 'review',
      rows: imported.rows,
      manifest: descriptor,
      preferences,
      client: clientProtocol === 1 ? { protocol: 1, incoming } : undefined,
    });
  }
  confirm(id: string, confirmed: unknown, client?: ArchiveClientConfirmation) {
    return this.change(async () => {
      if (confirmed !== true)
        throw new ArchiveError(428, 'Review the archive and confirm replacing this library.');
      const existing = await this.status(id);
      if (existing) {
        const replay = await this.database().archiveOperation<ArchiveReceipt>({
          kind: 'confirm',
          id,
          confirmed,
          client,
        });
        return this.recoveryOnly() ? { ...replay, restartRequired: true } : replay;
      }
      return this.transition(() =>
        this.database().archiveOperation({ kind: 'confirm', id, confirmed, client }),
      );
    });
  }
  undo(id: string, currentClientState?: string) {
    return this.change(async () => {
      const existing = await this.status(id);
      if (existing?.status === 'undone') return existing;
      return this.transition(() =>
        this.database().archiveOperation({ kind: 'undo', id, currentClientState }),
      );
    });
  }
  async acknowledge(id: string, applied: string) {
    const receipt = await this.database().archiveOperation<ArchiveReceipt>({
      kind: 'acknowledge',
      id,
      applied,
    });
    await this.database().refreshArchiveScope();
    return this.recoveryOnly() ? { ...receipt, restartRequired: true } : receipt;
  }
  async recover(id: string, expected: ArchiveRecovery) {
    if (this.recoveryOnly())
      throw new ArchiveError(
        409,
        'Restart Brew before recovering in this browser. Undo remains available in recovery.',
      );
    const receipt = await this.database().archiveOperation<ArchiveReceipt>({
      kind: 'recover',
      id,
      expected,
    });
    await this.database().refreshArchiveScope();
    return this.recoveryOnly() ? { ...receipt, restartRequired: true } : receipt;
  }
  async repair(id: string, epoch: string) {
    if (this.recoveryOnly())
      throw new ArchiveError(409, 'Restart Brew before recovering in this browser.');
    await this.database().archiveOperation({ kind: 'repair', id, epoch });
    await this.database().refreshArchiveScope();
  }
  async status(id: string) {
    const receipt = await this.database().archiveOperation<ArchiveReceipt | null>({
      kind: 'status',
      id,
    });
    return receipt && this.recoveryOnly() ? { ...receipt, restartRequired: true } : receipt;
  }
  async recent() {
    const receipt = await this.database().archiveOperation<ArchiveReceipt | null>({
      kind: 'recent',
    });
    return receipt && this.recoveryOnly() ? { ...receipt, restartRequired: true } : receipt;
  }
  async cancel(id: string, currentClientState?: string) {
    await this.database().archiveOperation({ kind: 'cancel', id, currentClientState });
  }
  async previous(id: string) {
    const previous = await this.database().archiveOperation<{
      rows: ArchiveRows;
      preferences?: Record<string, string>;
      clientStateRef?: string;
    }>({ kind: 'previous', id });
    const before = previous.clientStateRef
      ? await readClientState(this.clientState, previous.clientStateRef, true)
      : undefined;
    return createBrowserArchive(previous.rows, {
      createdAt: new Date().toISOString(),
      source: 'browser',
      preferences: before ? undefined : previous.preferences,
      clientState: before
        ? { version: 1, entries: before.entries.filter((entry) => entry[0] === 'local') }
        : undefined,
    });
  }
}
