import { randomBytes } from 'node:crypto';
import {
  ArchiveError,
  archivePreferences,
  type ArchiveReceipt,
} from '../../../../packages/core/src/archive.js';
import type { ArchiveApiPort } from '../../../../packages/api/src/archive-port.js';
import { ArchiveJournal } from '../../../../packages/db/src/archive-journal.js';
import { replaceArchiveRows } from '../../../../packages/db/src/archive-sql.js';
import { openDatabase, type BrewDatabase } from '../db/database.js';
import { withArchiveWrite } from '../db/library-fence.js';
import { exportNodeArchive, inspectNodeArchive, nativeArchiveSql } from './archive.js';

export type ArchiveTransition = (
  apply: () => ArchiveReceipt,
  activated?: () => void,
) => Promise<ArchiveReceipt>;
/** Each owner operation opens the current file, independently of retired application scopes. */
export class NodeArchiveOwner implements ArchiveApiPort {
  private queue = Promise.resolve();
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
  async export(preferences?: Record<string, string>) {
    const database = openDatabase(this.filename);
    try {
      return await exportNodeArchive(database, {
        createdAt: new Date(this.now()).toISOString(),
        preferences: archivePreferences(preferences),
      });
    } finally {
      database.close();
    }
  }
  async review(bytes: Uint8Array, preferences?: Record<string, string>) {
    if (bytes.length > this.maxUploadBytes)
      throw new ArchiveError(
        413,
        'This archive exceeds the upload limit configured for this instance.',
      );
    const imported = await inspectNodeArchive(bytes);
    if (imported.manifest.version !== 1)
      throw new ArchiveError(
        501,
        'Client-state archive import is not enabled yet. Keep this file and use an updated Brew instance when the workflow is available.',
      );
    return this.use((_database, journal) =>
      journal.review(imported.rows, imported.manifest, preferences),
    );
  }
  async confirm(id: string, confirm: unknown) {
    return this.change(async () => {
      const existing = await this.status(id);
      if (confirm !== true)
        throw new ArchiveError(428, 'Review the archive and confirm replacing this library.');
      if (existing) return existing;
      return this.transition(
        () =>
          this.use((database, journal) =>
            withArchiveWrite(database.sqlite, () => journal.confirm(id, confirm)),
          ),
        () => this.use((_database, journal) => journal.activated(id)),
      );
    });
  }
  async undo(id: string) {
    return this.change(async () => {
      const existing = await this.status(id);
      if (existing?.status === 'undone') return existing;
      return this.transition(() =>
        this.use((database, journal) => withArchiveWrite(database.sqlite, () => journal.undo(id))),
      );
    });
  }
  async status(id: string) {
    const value = this.use((_database, journal) => journal.status(id));
    return value && this.recoveryOnly() ? { ...value, restartRequired: true } : value;
  }
  async recent() {
    const value = this.use((_database, journal) => journal.recent());
    return value && this.recoveryOnly() ? { ...value, restartRequired: true } : value;
  }
  async cancel(id: string) {
    this.use((_database, journal) => journal.cancel(id));
  }
  async previous(id: string) {
    const previous = this.use((_database, journal) => ({
      rows: journal.previous(id),
      preferences: journal.previousPreferences(id),
    }));
    const database = openDatabase(':memory:');
    try {
      replaceArchiveRows(nativeArchiveSql(database.sqlite), previous.rows);
      return await exportNodeArchive(database, {
        createdAt: new Date(this.now()).toISOString(),
        preferences: previous.preferences,
      });
    } finally {
      database.close();
    }
  }
}
