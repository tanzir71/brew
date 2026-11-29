import { randomBytes } from 'node:crypto';
import {
  ArchiveError,
  archivePreferences,
  type ArchiveReceipt,
  type ArchiveClientConfirmation,
  type ArchiveRecovery,
} from '../../../../packages/core/src/archive.js';
import type { ArchiveApiPort } from '../../../../packages/api/src/archive-port.js';
import { assertClientStateScope } from '../../../../packages/db/src/archive-client-binding.js';
import { libraryEpoch } from '../../../../packages/db/src/library-fence.js';
import { ArchiveJournal } from '../../../../packages/db/src/archive-journal.js';
import { replaceArchiveRows } from '../../../../packages/db/src/archive-sql.js';
import { openDatabase, type BrewDatabase } from '../db/database.js';
import { withArchiveWrite } from '../db/library-fence.js';
import { exportNodeArchive, inspectNodeArchive, nativeArchiveSql } from './archive.js';
import {
  ArchiveClientStateStore,
  clientStateSql,
} from '../../../../packages/db/src/archive-client-state.js';
import {
  stageClientState,
  readClientState,
  type ClientStatePort,
} from '../../../../packages/core/src/archive-client-state.js';

export type ArchiveTransition = (
  apply: () => ArchiveReceipt,
  activated?: () => void,
) => Promise<ArchiveReceipt>;
/** Each owner operation opens the current file, independently of retired application scopes. */
export class NodeArchiveOwner implements ArchiveApiPort {
  private queue = Promise.resolve();
  readonly clientState: ClientStatePort = {
    begin: (id, metadata) => this.stateWork((store) => store.begin(id, metadata)),
    put: (id, start, pieces) => this.stateWork((store) => store.put(id, start, pieces)),
    status: (id) => this.stateWork((store) => store.status(id)),
    page: (id, start, limit) => this.stateWork((store) => store.page(id, start, limit)),
  };
  constructor(
    private readonly filename: string,
    private readonly transition: ArchiveTransition,
    private readonly now = () => Date.now(),
    readonly maxUploadBytes = 256 * 1024 * 1024,
    private readonly recoveryOnly: () => boolean = () => false,
  ) {
    if (filename === ':memory:')
      throw new Error('Archive owner operations require a persistent library.');
    if (
      !Number.isSafeInteger(maxUploadBytes) ||
      maxUploadBytes < 512 ||
      maxUploadBytes > 0xffffffff
    )
      throw new Error('Invalid archive upload limit.');
  }
  private use<T>(work: (database: BrewDatabase, journal: ArchiveJournal) => T): T {
    const database = openDatabase(this.filename);
    try {
      const journal = new ArchiveJournal(nativeArchiveSql(database.sqlite), this.now, () =>
        randomBytes(16).toString('hex'),
      );
      journal.cleanup();
      return work(database, journal);
    } finally {
      database.close();
    }
  }
  private async change(work: () => Promise<ArchiveReceipt>) {
    const result = this.queue.then(work);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  private async stateWork<T>(work: (store: ArchiveClientStateStore) => Promise<T>): Promise<T> {
    const database = openDatabase(this.filename);
    try {
      return await work(
        new ArchiveClientStateStore(clientStateSql(nativeArchiveSql(database.sqlite)), this.now),
      );
    } finally {
      database.close();
    }
  }
  async export(preferences?: Record<string, string>, stateRef?: string) {
    const clientState = stateRef ? await readClientState(this.clientState, stateRef) : undefined;
    const database = openDatabase(this.filename);
    try {
      return await exportNodeArchive(
        database,
        {
          createdAt: new Date(this.now()).toISOString(),
          preferences: archivePreferences(preferences),
          clientState,
        },
        stateRef
          ? (sql) => assertClientStateScope(sql, stateRef, false, libraryEpoch(sql), this.now())
          : undefined,
      );
    } finally {
      database.close();
    }
  }
  async review(bytes: Uint8Array, preferences?: Record<string, string>, clientProtocol?: 1) {
    if (bytes.length > this.maxUploadBytes)
      throw new ArchiveError(
        413,
        'This archive exceeds the upload limit configured for this instance.',
      );
    const imported = await inspectNodeArchive(bytes);
    if (imported.manifest.version !== 1 && clientProtocol !== 1)
      throw new ArchiveError(
        501,
        'Client-state archive import is not enabled yet. Keep this file and use an updated Brew instance when the workflow is available.',
      );
    if (clientProtocol !== undefined && clientProtocol !== 1)
      throw new ArchiveError(400, 'Use a supported browser-data transfer protocol.');
    const incoming =
      imported.manifest.clientState && clientProtocol === 1
        ? await stageClientState(
            this.clientState,
            randomBytes(16).toString('hex'),
            imported.manifest.clientState,
          )
        : undefined;
    const { clientState: ignoredState, ...descriptor } = imported.manifest;
    void ignoredState;
    return this.use((_database, journal) =>
      journal.review(
        imported.rows,
        descriptor,
        preferences,
        clientProtocol === 1 ? { protocol: 1, incoming } : undefined,
      ),
    );
  }
  async confirm(id: string, confirm: unknown, client?: ArchiveClientConfirmation) {
    return this.change(async () => {
      const existing = await this.status(id);
      if (confirm !== true)
        throw new ArchiveError(428, 'Review the archive and confirm replacing this library.');
      if (existing) {
        const replay = this.use((_database, journal) => journal.confirm(id, confirm, client));
        return this.recoveryOnly() ? { ...replay, restartRequired: true } : replay;
      }
      return this.transition(
        () =>
          this.use((database, journal) =>
            withArchiveWrite(database.sqlite, () => journal.confirm(id, confirm, client)),
          ),
        () => this.use((_database, journal) => journal.activated(id)),
      );
    });
  }
  async undo(id: string, currentClientState?: string) {
    return this.change(async () => {
      const existing = await this.status(id);
      if (existing?.status === 'undone') return existing;
      return this.transition(() =>
        this.use((database, journal) =>
          withArchiveWrite(database.sqlite, () => journal.undo(id, currentClientState)),
        ),
      );
    });
  }
  async acknowledge(id: string, applied: string) {
    const receipt = this.use((_database, journal) => journal.acknowledge(id, applied));
    return this.recoveryOnly() ? { ...receipt, restartRequired: true } : receipt;
  }
  async recover(id: string, expected: ArchiveRecovery) {
    if (this.recoveryOnly())
      throw new ArchiveError(
        409,
        'Restart Brew before recovering in this browser. Undo remains available in recovery.',
      );
    const receipt = this.use((_database, journal) => journal.recover(id, expected));
    return this.recoveryOnly() ? { ...receipt, restartRequired: true } : receipt;
  }
  async repair(id: string, epoch: string) {
    if (this.recoveryOnly())
      throw new ArchiveError(409, 'Restart Brew before recovering in this browser.');
    this.use((_database, journal) => journal.repair(id, epoch));
  }
  async status(id: string) {
    const value = this.use((_database, journal) => journal.status(id));
    return value && this.recoveryOnly() ? { ...value, restartRequired: true } : value;
  }
  async recent() {
    const value = this.use((_database, journal) => journal.recent());
    return value && this.recoveryOnly() ? { ...value, restartRequired: true } : value;
  }
  async cancel(id: string, currentClientState?: string) {
    this.use((_database, journal) => journal.cancel(id, currentClientState));
  }
  async previous(id: string) {
    const previous = this.use((_database, journal) => ({
      rows: journal.previous(id),
      preferences: journal.previousPreferences(id),
      clientStateRef: journal.previousClientState(id),
    }));
    const before = previous.clientStateRef
      ? await readClientState(this.clientState, previous.clientStateRef, true)
      : undefined;
    const database = openDatabase(':memory:');
    try {
      replaceArchiveRows(nativeArchiveSql(database.sqlite), previous.rows);
      return await exportNodeArchive(database, {
        createdAt: new Date(this.now()).toISOString(),
        preferences: before ? undefined : previous.preferences,
        clientState: before
          ? { version: 1, entries: before.entries.filter((entry) => entry[0] === 'local') }
          : undefined,
      });
    } finally {
      database.close();
    }
  }
}
