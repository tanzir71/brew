import type { ArchiveApiPort } from '../../../packages/api/src/archive-port.js';
import {
  ArchiveError,
  archivePreferences,
  type ArchiveReceipt,
} from '../../../packages/core/src/archive.js';
import { createBrowserArchive, inspectBrowserArchive } from './archive.js';
import type { BrowserDatabase } from './index.js';
import type { ArchiveRows } from '../../../packages/db/src/archive-sql.js';
import { browserArchiveMaxUploadBytes } from './archive-policy.js';

export class BrowserArchiveOwner implements ArchiveApiPort {
  readonly maxUploadBytes = browserArchiveMaxUploadBytes;
  private queue = Promise.resolve();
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
  async export(preferences?: Record<string, string>) {
    const rows = await this.database().archiveRows();
    return createBrowserArchive(rows, {
      createdAt: new Date().toISOString(),
      source: 'browser',
      preferences: archivePreferences(preferences),
    });
  }
  async review(bytes: Uint8Array, preferences?: Record<string, string>) {
    if (bytes.length > this.maxUploadBytes)
      throw new ArchiveError(413, 'This archive exceeds this browser’s upload limit.');
    const imported = await inspectBrowserArchive(bytes);
    if (imported.manifest.version !== 1)
      throw new ArchiveError(
        501,
        'Client-state archive import is not enabled yet. Keep this file and use an updated Brew instance when the workflow is available.',
      );
    return this.database().archiveOperation<Awaited<ReturnType<ArchiveApiPort['review']>>>({
      kind: 'review',
      rows: imported.rows,
      manifest: imported.manifest,
      preferences,
    });
  }
  confirm(id: string, confirmed: unknown) {
    return this.change(async () => {
      if (confirmed !== true)
        throw new ArchiveError(428, 'Review the archive and confirm replacing this library.');
      const existing = await this.status(id);
      if (existing) return existing;
      return this.transition(() =>
        this.database().archiveOperation({ kind: 'confirm', id, confirmed }),
      );
    });
  }
  undo(id: string) {
    return this.change(async () => {
      const existing = await this.status(id);
      if (existing?.status === 'undone') return existing;
      return this.transition(() => this.database().archiveOperation({ kind: 'undo', id }));
    });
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
  async cancel(id: string) {
    await this.database().archiveOperation({ kind: 'cancel', id });
  }
  async previous(id: string) {
    const previous = await this.database().archiveOperation<{
      rows: ArchiveRows;
      preferences?: Record<string, string>;
    }>({ kind: 'previous', id });
    return createBrowserArchive(previous.rows, {
      createdAt: new Date().toISOString(),
      source: 'browser',
      preferences: previous.preferences,
    });
  }
}
