import {
  ArchiveError,
  archivePreferences,
  type ArchiveManifest,
  type ArchiveReceipt,
  type ArchiveReview,
} from '../../core/src/archive.js';
import {
  captureArchiveRows,
  validateArchiveRows,
  writeArchiveRows,
  type ArchiveRows,
  type ArchiveSql,
} from './archive-sql.js';
import { libraryEpoch } from './library-fence.js';

interface Job {
  id: string;
  kind: 'import' | 'undo';
  state: 'uploading' | 'ready' | 'complete' | 'undone';
  created_at: number;
  expires_at: number;
  epoch: string;
  manifest_json: string | null;
  counts_json: string;
  undo_id: string;
}
const counts = (rows: ArchiveRows) =>
  Object.fromEntries(rows.tables.map((table) => [table.name, table.rows.length]));
const key = (id: string) => {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new ArchiveError(400, 'Choose a valid archive review.');
  return id;
};

/** Control rows and full before/after snapshots survive restart; nothing is held across an await. */
export class ArchiveJournal {
  constructor(
    private readonly sql: ArchiveSql,
    private readonly now: () => number,
    private readonly id: () => string,
  ) {}
  private job(id: string): Job {
    const row = this.sql.all<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [key(id)])[0];
    if (!row || row.kind !== 'import')
      throw new ArchiveError(404, 'This archive review is no longer available.');
    return row;
  }
  private saveRows(id: string, rows: ArchiveRows) {
    this.sql.run('DELETE FROM __brew_archive_rows WHERE job_id=?', [id]);
    for (const [name, value] of [
      ['@layout', rows.tables.map(({ name, columns }) => ({ name, columns }))],
      ['@sequences', rows.sequences],
    ] as const)
      this.sql.run(
        'INSERT INTO __brew_archive_rows(job_id,table_name,position,data) VALUES(?,?,0,?)',
        [id, name, JSON.stringify([value])],
      );
    for (const table of rows.tables)
      for (const [position, row] of table.rows.entries())
        this.sql.run(
          'INSERT INTO __brew_archive_rows(job_id,table_name,position,data) VALUES(?,?,?,?)',
          [id, table.name, position, JSON.stringify(row)],
        );
  }
  private rows(id: string): ArchiveRows {
    const metadata = this.sql.all<{ table_name: string; data: string }>(
      "SELECT table_name,data FROM __brew_archive_rows WHERE job_id=? AND table_name IN ('@layout','@sequences') ORDER BY table_name",
      [id],
    );
    if (metadata.length !== 2)
      throw new ArchiveError(409, 'The saved library snapshot is incomplete.');
    const layout = JSON.parse(metadata[0]!.data)[0] as Array<{ name: string; columns: string[] }>;
    const rows = this.sql.all<{ table_name: string; data: string }>(
      "SELECT table_name,data FROM __brew_archive_rows WHERE job_id=? AND table_name NOT IN ('@layout','@sequences') ORDER BY table_name,position",
      [id],
    );
    const tables = layout.map((table) => ({
      ...table,
      rows: rows.filter((row) => row.table_name === table.name).map((row) => JSON.parse(row.data)),
    }));
    const result = { tables, sequences: JSON.parse(metadata[1]!.data)[0] } as ArchiveRows;
    validateArchiveRows(this.sql, result);
    return result;
  }
  review(
    rows: ArchiveRows,
    manifest: ArchiveManifest,
    previousPreferences?: Record<string, string>,
  ): ArchiveReview {
    if (manifest.version !== 1)
      throw new ArchiveError(
        501,
        'Client-state archive import is not enabled yet. Keep this file until the complete client-state workflow is available.',
      );
    const preferences = archivePreferences(previousPreferences);
    const id = key(this.id()),
      undo = key(this.id()),
      stamp = this.now(),
      expires = stamp + 5 * 60_000;
    let current!: ArchiveRows;
    this.sql.transaction(() => {
      validateArchiveRows(this.sql, rows);
      current = captureArchiveRows(this.sql, this.sql);
      const epoch = libraryEpoch(this.sql);
      for (const [jobId, kind, state, linked, values] of [
        [id, 'import', 'ready', undo, counts(rows)],
        [undo, 'undo', 'uploading', id, counts(current)],
      ] as const)
        this.sql.run(
          'INSERT INTO __brew_archive_jobs(id,kind,state,created_at,expires_at,epoch,manifest_json,counts_json,undo_id) VALUES(?,?,?,?,?,?,?,?,?)',
          [
            jobId,
            kind,
            state,
            stamp,
            expires,
            epoch,
            kind === 'import' ? JSON.stringify(manifest) : JSON.stringify({ preferences }),
            JSON.stringify(values),
            linked,
          ],
        );
      this.saveRows(id, rows);
      this.saveRows(undo, current);
    });
    return {
      id,
      source: manifest.source,
      createdAt: manifest.createdAt,
      expiresAt: new Date(expires).toISOString(),
      incoming: counts(rows),
      current: counts(current),
    };
  }
  private receipt(job: Job): ArchiveReceipt {
    const manifest =
      job.state === 'undone'
        ? { preferences: this.previousPreferences(job.id) }
        : (JSON.parse(job.manifest_json!) as ArchiveManifest);
    return {
      id: job.id,
      status: job.state === 'undone' ? 'undone' : 'complete',
      completedAt: new Date(job.created_at).toISOString(),
      expiresAt: new Date(job.expires_at).toISOString(),
      canUndo:
        job.state === 'complete' &&
        job.expires_at > this.now() &&
        job.epoch === libraryEpoch(this.sql) &&
        JSON.stringify(captureArchiveRows(this.sql, this.sql)) ===
          JSON.stringify(this.rows(job.id)),
      ...(manifest.preferences ? { preferences: manifest.preferences } : {}),
    };
  }
  status(id: string) {
    const job = this.job(id);
    return job.state === 'complete' || job.state === 'undone' ? this.receipt(job) : null;
  }
  recent() {
    const job = this.sql.all<Job>(
      "SELECT * FROM __brew_archive_jobs WHERE kind='import' AND state IN ('complete','undone') AND epoch=? ORDER BY created_at DESC,id DESC LIMIT 1",
      [libraryEpoch(this.sql)],
    )[0];
    return job ? this.receipt(job) : null;
  }
  confirm(id: string, confirmed: unknown): ArchiveReceipt {
    if (confirmed !== true)
      throw new ArchiveError(428, 'Review the archive and confirm replacing this library.');
    let result!: ArchiveReceipt;
    this.sql.transaction(() => {
      const job = this.job(id);
      if (job.state === 'complete' || job.state === 'undone') {
        result = this.receipt(job);
        return;
      }
      if (job.state !== 'ready' || job.expires_at <= this.now())
        throw new ArchiveError(410, 'This archive review expired. Choose the file again.');
      if (
        job.epoch !== libraryEpoch(this.sql) ||
        JSON.stringify(captureArchiveRows(this.sql, this.sql)) !==
          JSON.stringify(this.rows(job.undo_id))
      )
        throw new ArchiveError(
          409,
          'The library changed after this review. Review the archive again before replacing it.',
        );
      writeArchiveRows(this.sql, this.rows(job.id), true);
      const stamp = this.now(),
        expires = stamp + 30_000,
        epoch = libraryEpoch(this.sql);
      this.sql.run(
        "UPDATE __brew_archive_jobs SET state='complete',created_at=?,expires_at=?,epoch=? WHERE id IN (?,?)",
        [stamp, expires, epoch, job.id, job.undo_id],
      );
      result = this.receipt(this.job(id));
    });
    return result;
  }
  /** Reconcile target-owned activation settings before exposing a successful import. */
  activated(id: string) {
    this.sql.transaction(() => {
      const job = this.job(id);
      if (job.state !== 'complete' || job.epoch !== libraryEpoch(this.sql))
        throw new ArchiveError(409, 'This import is no longer current.');
      this.saveRows(id, captureArchiveRows(this.sql, this.sql));
    });
  }
  undo(id: string): ArchiveReceipt {
    let result!: ArchiveReceipt;
    this.sql.transaction(() => {
      const job = this.job(id);
      if (job.state === 'undone') {
        result = this.receipt(job);
        return;
      }
      if (job.state !== 'complete')
        throw new ArchiveError(409, 'This archive has not been imported.');
      if (job.expires_at <= this.now())
        throw new ArchiveError(
          410,
          'Undo has expired. Download the previous library to recover it.',
        );
      if (
        job.epoch !== libraryEpoch(this.sql) ||
        JSON.stringify(captureArchiveRows(this.sql, this.sql)) !== JSON.stringify(this.rows(id))
      )
        throw new ArchiveError(
          409,
          'The library changed after import. Download the previous library before replacing it again.',
        );
      writeArchiveRows(this.sql, this.rows(job.undo_id), true);
      this.sql.run("UPDATE __brew_archive_jobs SET state='undone',epoch=? WHERE id IN (?,?)", [
        libraryEpoch(this.sql),
        job.id,
        job.undo_id,
      ]);
      result = this.receipt(this.job(id));
    });
    return result;
  }
  previous(id: string): ArchiveRows {
    const job = this.job(id);
    if (!['complete', 'undone'].includes(job.state))
      throw new ArchiveError(409, 'This archive has not been imported.');
    return this.rows(job.undo_id);
  }
  previousPreferences(id: string) {
    const job = this.job(id);
    const row = this.sql.all<{ manifest_json: string | null }>(
      'SELECT manifest_json FROM __brew_archive_jobs WHERE id=?',
      [job.undo_id],
    )[0];
    if (!row) throw new ArchiveError(409, 'The saved library snapshot is incomplete.');
    return archivePreferences(
      row.manifest_json ? JSON.parse(row.manifest_json).preferences : undefined,
    );
  }
  cancel(id: string) {
    this.sql.transaction(() => {
      const job = this.job(id);
      if (job.state !== 'ready')
        throw new ArchiveError(409, 'An imported archive cannot be cancelled. Use Undo.');
      this.sql.run('DELETE FROM __brew_archive_jobs WHERE id IN (?,?)', [job.id, job.undo_id]);
    });
  }
  cleanup() {
    // Upgrade receipts written before the permanent namespace guard was introduced.
    this.sql.run(
      "INSERT INTO __brew_archive_check(id,expected_epoch) SELECT id,epoch FROM __brew_library_identity WHERE id=1 AND NOT EXISTS(SELECT 1 FROM __brew_archive_check WHERE id=1) AND EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE kind='import' AND state IN ('complete','undone') AND epoch=__brew_library_identity.epoch)",
    );
    // Keep expired Undo backups for a day for explicit download recovery.
    this.sql.run('DELETE FROM __brew_archive_jobs WHERE expires_at<?', [this.now() - 86_400_000]);
  }
}
