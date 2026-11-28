import type { D1PreparedStatement } from '@cloudflare/workers-types';
import {
  ArchiveError,
  archiveManifest,
  archivePreferences,
  type ArchiveManifest,
  type ArchiveReceipt,
  type ArchiveReview,
} from '../../../packages/core/src/archive.js';
import {
  CloudflareArchiveSnapshots,
  archiveCellBytes,
  snapshotKey,
  snapshotPrecondition,
} from './archive-snapshot.js';
import { CloudflareStorage } from './storage.js';
import { CloudflareLibraryReplaced } from './library-scope.js';
import type { ArchiveCell } from '../../../packages/core/src/archive-transfer.js';

const uploadLimit = 256 * 1024 * 1024;
export const cloudflareArchiveUploadLimit = uploadLimit;
interface Upload {
  archive: ArchiveManifest;
  preferences?: Record<string, string>;
  sequences: Array<[string, number]>;
}
interface Job {
  id: string;
  kind: 'import' | 'export' | 'undo';
  state: 'uploading' | 'ready' | 'complete' | 'undone';
  created_at: number;
  expires_at: number;
  epoch: string;
  manifest_json: string;
  counts_json: string;
  undo_id: string | null;
}
const nonce = () => crypto.randomUUID().replaceAll('-', '');
const validCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const invalid = (message = 'Choose valid archive transfer data.'): never => {
  throw new ArchiveError(400, message);
};

/** Owner transfer journal. Every admission and its writes share a native atomic D1 batch. */
export class CloudflareArchiveJournal {
  readonly snapshots: CloudflareArchiveSnapshots;
  constructor(
    readonly storage: CloudflareStorage,
    readonly now = Date.now,
  ) {
    this.snapshots = new CloudflareArchiveSnapshots(storage, now);
  }
  private fresh() {
    // Only a completed, nonce-bound archive operation may reopen its control port.
    // Domain adapters retain the obsolete scope and cannot follow this identity.
    return new CloudflareArchiveJournal(
      new CloudflareStorage(this.storage.database, this.storage.queryBudget),
      this.now,
    );
  }
  private guard(condition: string, values: unknown[] = [], message = 'brew_archive_conflict') {
    return this.storage.statement(snapshotPrecondition(condition, message), values);
  }
  private async job(id: string): Promise<Job> {
    const job = await this.storage.first<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [
      snapshotKey(id),
    ]);
    if (!job || job.kind !== 'import')
      throw new ArchiveError(404, 'This archive review is no longer available.');
    return job;
  }
  async export(id: string, previousPreferences?: Record<string, string>) {
    snapshotKey(id);
    let preferences: Record<string, string> | undefined;
    try {
      preferences = archivePreferences(previousPreferences);
    } catch {
      return invalid('Use valid browser preferences.');
    }
    const manifest = JSON.stringify({ preferences });
    const existing = await this.storage.first<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [
      id,
    ]);
    if (existing) {
      if (
        existing.kind !== 'export' ||
        existing.manifest_json !== manifest ||
        existing.state !== 'ready'
      )
        throw new ArchiveError(409, 'Use the same archive request to recover this export.');
      if (existing.expires_at <= this.now())
        throw new ArchiveError(410, 'This export expired. Export the library again.');
      return {
        id,
        layout: await this.snapshots.layout(),
        source: 'cloudflare' as const,
        createdAt: new Date(existing.created_at).toISOString(),
        preferences,
      };
    }
    await this.cleanup();
    const plan = await this.snapshots.capturePlan(id);
    try {
      await this.batch([
        ...plan.statements,
        this.storage.statement('UPDATE __brew_archive_jobs SET manifest_json=? WHERE id=?', [
          manifest,
          id,
        ]),
      ]);
    } catch (error) {
      const saved = await this.storage.first<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [
        id,
      ]);
      if (
        saved?.kind === 'export' &&
        saved.state === 'ready' &&
        saved.manifest_json === manifest &&
        saved.expires_at > this.now()
      )
        return {
          id,
          layout: plan.layout,
          source: 'cloudflare' as const,
          createdAt: new Date(saved.created_at).toISOString(),
          preferences,
        };
      throw error;
    }
    return {
      id,
      layout: plan.layout,
      source: 'cloudflare' as const,
      createdAt: new Date(plan.stamp).toISOString(),
      preferences,
    };
  }
  async epoch() {
    return (await this.fresh().storage.libraryScope.identity()).epoch;
  }
  private admission(id: string, state: 'uploading' | 'ready' | 'complete') {
    return this.guard(
      "EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND kind='import' AND state=? AND expires_at>? AND epoch=(SELECT epoch FROM __brew_library_identity WHERE id=1))",
      [snapshotKey(id), state, this.now()],
    );
  }
  private async batch(statements: D1PreparedStatement[]) {
    try {
      return await this.storage.batch(statements);
    } catch (error) {
      if (error instanceof CloudflareLibraryReplaced) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/brew_archive_conflict/.test(message))
        throw new ArchiveError(
          409,
          'The library or archive changed. Review the file again before replacing it.',
        );
      if (/brew_archive_invalid|brew_archive_foreign_keys/.test(message))
        throw new ArchiveError(400, 'The archive is incomplete or contains invalid library data.');
      if (/SQLITE_TOOBIG|string or blob too big|maximum.*(?:row|blob|string).*size/i.test(message))
        throw new ArchiveError(
          413,
          'This library contains data larger than D1 can store. Keep the archive and use Node or browser mode.',
        );
      if (/constraint failed|constraint violation/i.test(message))
        throw new ArchiveError(400, 'The archive contains library data that cannot be imported.');
      throw error;
    }
  }
  async begin(
    id: string,
    input: {
      manifest: unknown;
      counts: Record<string, number>;
      sequences: Array<[string, number]>;
      preferences?: Record<string, string>;
    },
  ) {
    snapshotKey(id);
    let archive: ArchiveManifest, preferences: Record<string, string> | undefined;
    try {
      archive = archiveManifest(input.manifest);
      preferences = archivePreferences(input.preferences);
    } catch {
      return invalid('Choose a valid Brew archive and browser preferences.');
    }
    if (archive.database.bytes > uploadLimit)
      throw new ArchiveError(413, 'This archive exceeds this instance’s upload limit.');
    if (archive.version !== 1)
      throw new ArchiveError(
        501,
        'Client-state archive import is not enabled yet. Keep this file and use an updated Brew instance when the workflow is available.',
      );
    const layout = await this.snapshots.layout();
    if (
      !input.counts ||
      typeof input.counts !== 'object' ||
      Array.isArray(input.counts) ||
      Object.keys(input.counts).length !== layout.tables.length ||
      layout.tables.some((table) => !validCount(input.counts[table.name]))
    )
      return invalid();
    const sequences = input.sequences;
    if (
      !Array.isArray(sequences) ||
      sequences.length > layout.tables.length ||
      sequences.some(
        (row) =>
          !Array.isArray(row) ||
          row.length !== 2 ||
          !layout.tables.some((table) => table.name === row[0] && table.autoincrement) ||
          !validCount(row[1]),
      ) ||
      new Set(sequences.map((row) => row[0])).size !== sequences.length
    )
      return invalid();
    const payload: Upload = {
      archive,
      preferences,
      sequences: [...sequences].sort(([a], [b]) => a.localeCompare(b)),
    };
    const manifest = JSON.stringify(payload),
      counts = JSON.stringify(
        Object.fromEntries(layout.tables.map((table) => [table.name, input.counts[table.name]])),
      ),
      stamp = this.now(),
      { epoch } = await this.storage.libraryScope.identity();
    const existing = await this.storage.first<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [
      id,
    ]);
    if (existing && existing.expires_at <= stamp)
      throw new ArchiveError(410, 'This upload expired. Choose the file again.');
    await this.cleanup();
    await this.batch([
      this.guard(
        "NOT EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND (kind<>'import' OR manifest_json<>? OR counts_json<>? OR epoch<>? OR expires_at<=?))",
        [id, manifest, counts, epoch, stamp],
      ),
      this.storage.statement(
        "INSERT INTO __brew_archive_jobs(id,kind,state,created_at,expires_at,epoch,manifest_json,counts_json) VALUES(?,'import','uploading',?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
        [id, stamp, stamp + 3600000, epoch, manifest, counts],
      ),
      this.storage.statement(
        "INSERT INTO __brew_archive_rows(job_id,table_name,position,data) VALUES(?,'@layout',0,?) ON CONFLICT DO NOTHING",
        [id, JSON.stringify([layout])],
      ),
      this.storage.statement(
        "INSERT INTO __brew_archive_rows(job_id,table_name,position,data) VALUES(?,'@sequences',0,?) ON CONFLICT DO NOTHING",
        [id, JSON.stringify([payload.sequences])],
      ),
    ]);
    return { id, layout };
  }
  async putRows(id: string, tableName: string, start: number, rows: unknown[]) {
    const layout = await this.snapshots.layout(),
      table = layout.tables.find((table) => table.name === tableName);
    if (
      !table ||
      !validCount(start) ||
      !Array.isArray(rows) ||
      !rows.length ||
      rows.length > 64 ||
      !Number.isSafeInteger(start + rows.length)
    )
      return invalid();
    const encoded = rows.map((row) => {
      if (
        !Array.isArray(row) ||
        row.length !== table.columns.length ||
        row.some((value, index) => {
          const column = table.columns[index]!;
          if (value === null) return !column.nullable;
          return column.type === 'INTEGER'
            ? !Number.isSafeInteger(value)
            : !Array.isArray(value) ||
                value.length !== 2 ||
                value[0] !== 'text' ||
                !validCount(value[1]) ||
                value[1] > uploadLimit;
        })
      )
        return invalid();
      return JSON.stringify(row);
    });
    const statements = [
      this.admission(id, 'uploading'),
      this.guard(
        'coalesce((SELECT json_extract(counts_json,?) FROM __brew_archive_jobs WHERE id=?),-1)>=?',
        ['$.' + tableName, id, start + rows.length],
        'brew_archive_invalid_rows',
      ),
    ];
    for (const [index, data] of encoded.entries())
      statements.push(
        this.guard(
          'NOT EXISTS(SELECT 1 FROM __brew_archive_rows WHERE job_id=? AND table_name=? AND position=? AND data<>?)',
          [id, tableName, start + index, data],
        ),
        this.storage.statement(
          'INSERT INTO __brew_archive_rows(job_id,table_name,position,data) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
          [id, tableName, start + index, data],
        ),
      );
    await this.batch(statements);
  }
  async putCells(
    id: string,
    tableName: string,
    position: number,
    column: number,
    pieces: Array<{ part: number; hex: string }>,
  ) {
    const layout = await this.snapshots.layout(),
      table = layout.tables.find((table) => table.name === tableName);
    if (
      !table ||
      !validCount(position) ||
      !validCount(column) ||
      table.columns[column]?.type !== 'TEXT' ||
      !Array.isArray(pieces) ||
      !pieces.length ||
      pieces.length > 8 ||
      pieces.some(
        (piece) =>
          !piece ||
          !validCount(piece.part) ||
          typeof piece.hex !== 'string' ||
          !/^(?:[0-9a-f]{2})+$/i.test(piece.hex) ||
          piece.hex.length > archiveCellBytes * 2 ||
          piece.part * archiveCellBytes >= uploadLimit,
      )
    )
      return invalid();
    const statements = [this.admission(id, 'uploading')];
    for (const piece of pieces) {
      const bytes = Uint8Array.from(piece.hex.match(/../g)!, (value) => parseInt(value, 16));
      statements.push(
        this.guard(
          "EXISTS(SELECT 1 FROM __brew_archive_rows WHERE job_id=? AND table_name=? AND position=? AND json_type(data,?)='array')",
          [id, tableName, position, `$[${column}]`],
          'brew_archive_invalid_cells',
        ),
        this.guard(
          'NOT EXISTS(SELECT 1 FROM __brew_archive_cells WHERE job_id=? AND table_name=? AND position=? AND column_position=? AND part=? AND hex(data)<>?)',
          [id, tableName, position, column, piece.part, piece.hex.toUpperCase()],
        ),
        this.storage.statement(
          'INSERT INTO __brew_archive_cells(job_id,table_name,position,column_position,part,data) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
          [id, tableName, position, column, piece.part, bytes.buffer],
        ),
      );
    }
    await this.batch(statements);
  }
  async putCellPage(id: string, tableName: string, cells: ArchiveCell[]) {
    const table = (await this.snapshots.layout()).tables.find((table) => table.name === tableName);
    if (
      !table ||
      !Array.isArray(cells) ||
      !cells.length ||
      cells.length > 512 ||
      cells.some(
        (cell) =>
          !cell ||
          !validCount(cell.position) ||
          !validCount(cell.column) ||
          table.columns[cell.column]?.type !== 'TEXT' ||
          !validCount(cell.part) ||
          cell.part * archiveCellBytes >= uploadLimit ||
          typeof cell.hex !== 'string' ||
          !/^(?:[a-f0-9]{2})+$/i.test(cell.hex) ||
          cell.hex.length > archiveCellBytes * 2,
      ) ||
      cells.reduce((size, cell) => size + cell.hex.length / 2, 0) > archiveCellBytes * 8
    )
      return invalid();
    if (
      new Set(cells.map((cell) => [cell.position, cell.column, cell.part].join(':'))).size !==
      cells.length
    )
      return invalid();
    const encoded = JSON.stringify(cells);
    const statements = [
      this.admission(id, 'uploading'),
      this.guard(
        "NOT EXISTS(SELECT 1 FROM json_each(?) p LEFT JOIN __brew_archive_rows r ON r.job_id=? AND r.table_name=? AND r.position=json_extract(p.value,'$.position') WHERE r.job_id IS NULL OR coalesce(json_type(r.data,'$['||json_extract(p.value,'$.column')||']'),'null')<>'array')",
        [encoded, id, tableName],
        'brew_archive_invalid_cells',
      ),
      this.guard(
        "NOT EXISTS(SELECT 1 FROM json_each(?) p CROSS JOIN __brew_archive_cells c WHERE c.job_id=? AND c.table_name=? AND c.position=json_extract(p.value,'$.position') AND c.column_position=json_extract(p.value,'$.column') AND c.part=json_extract(p.value,'$.part') AND hex(c.data)<>upper(json_extract(p.value,'$.hex')))",
        [encoded, id, tableName],
      ),
    ];
    for (let start = 0; start < cells.length; start += 16) {
      const page = cells.slice(start, start + 16),
        values: unknown[] = [];
      for (const cell of page)
        values.push(
          id,
          tableName,
          cell.position,
          cell.column,
          cell.part,
          Uint8Array.from(cell.hex.match(/../g)!, (value) => parseInt(value, 16)).buffer,
        );
      statements.push(
        this.storage.statement(
          `INSERT INTO __brew_archive_cells(job_id,table_name,position,column_position,part,data) VALUES ${page.map(() => '(?,?,?,?,?,?)').join(',')} ON CONFLICT DO NOTHING`,
          values,
        ),
      );
    }
    await this.batch(statements);
  }
  private async counts(id: string) {
    const rows = await this.storage.all<{ table_name: string; n: number }>(
      "SELECT table_name,count(*) AS n FROM __brew_archive_rows WHERE job_id=? AND table_name NOT LIKE '@%' GROUP BY table_name",
      [id],
    );
    return Object.fromEntries(
      (await this.snapshots.layout()).tables.map((table) => [
        table.name,
        rows.find((row) => row.table_name === table.name)?.n ?? 0,
      ]),
    );
  }
  private async reviewResult(job: Job): Promise<ArchiveReview> {
    const payload = JSON.parse(job.manifest_json) as Upload;
    return {
      id: job.id,
      source: payload.archive.source,
      createdAt: payload.archive.createdAt,
      expiresAt: new Date(job.expires_at).toISOString(),
      incoming: JSON.parse(job.counts_json),
      current: await this.counts(job.undo_id!),
    };
  }
  async review(id: string): Promise<ArchiveReview> {
    const job = await this.job(id);
    if (job.state === 'ready' && job.expires_at > this.now()) return this.reviewResult(job);
    if (job.state !== 'uploading' || job.expires_at <= this.now())
      throw new ArchiveError(
        410,
        'This upload expired or was already imported. Choose the file again.',
      );
    const before = nonce(),
      expiry = this.now() + 300000,
      plan = await this.snapshots.capturePlan(before, 'undo', expiry);
    const statements = [
      this.admission(id, 'uploading'),
      ...this.snapshots.validatePlan(id, plan.layout),
    ];
    for (const table of plan.layout.tables)
      statements.push(
        this.guard(
          'coalesce((SELECT json_extract(counts_json,?) FROM __brew_archive_jobs WHERE id=?),-1)=(SELECT count(*) FROM __brew_archive_rows WHERE job_id=? AND table_name=?) AND NOT EXISTS(SELECT 1 FROM __brew_archive_rows WHERE job_id=? AND table_name=? AND position>=json_extract((SELECT counts_json FROM __brew_archive_jobs WHERE id=?),?))',
          ['$.' + table.name, id, id, table.name, id, table.name, id, '$.' + table.name],
          'brew_archive_invalid_rows',
        ),
      );
    statements.push(
      ...plan.statements,
      this.storage.statement(
        "UPDATE __brew_archive_jobs SET undo_id=?,state='ready',expires_at=? WHERE id=?",
        [before, expiry, id],
      ),
      this.storage.statement(
        'UPDATE __brew_archive_jobs SET undo_id=?,manifest_json=? WHERE id=?',
        [
          id,
          JSON.stringify({ preferences: (JSON.parse(job.manifest_json) as Upload).preferences }),
          before,
        ],
      ),
    );
    try {
      await this.batch(statements);
    } catch (error) {
      const saved = await this.job(id);
      if (saved.state === 'ready' && saved.expires_at > this.now()) return this.reviewResult(saved);
      throw error;
    }
    return this.reviewResult(await this.job(id));
  }
  private async receipt(job: Job): Promise<ArchiveReceipt> {
    const payload = JSON.parse(job.manifest_json) as Upload;
    const current = job.epoch === (await this.storage.libraryScope.identity()).epoch;
    let canUndo = job.state === 'complete' && job.expires_at > this.now() && current;
    if (canUndo) {
      const checks = await this.storage.batch<{ matches: number }>(
        this.snapshots
          .liveChecks(job.id, await this.snapshots.layout())
          .map((check) => this.storage.statement(`SELECT (${check}) AS matches`)),
      );
      canUndo = checks.every((check) => check.results[0]?.matches === 1);
    }
    return {
      id: job.id,
      status: job.state === 'undone' ? 'undone' : 'complete',
      completedAt: new Date(job.created_at).toISOString(),
      expiresAt: new Date(job.expires_at).toISOString(),
      canUndo,
      preferences: current
        ? job.state === 'undone'
          ? payload.preferences
          : payload.archive.preferences
        : undefined,
    };
  }
  async status(id: string) {
    const job = await this.job(id);
    return ['complete', 'undone'].includes(job.state) ? this.receipt(job) : null;
  }
  async recent() {
    const { epoch } = await this.storage.libraryScope.identity();
    const job = await this.storage.first<Job>(
      "SELECT * FROM __brew_archive_jobs WHERE kind='import' AND state IN ('complete','undone') AND epoch=? AND expires_at>=? ORDER BY created_at DESC,id DESC LIMIT 1",
      [epoch, this.now() - 86400000],
    );
    return job ? this.receipt(job) : null;
  }
  private async replace(id: string, undo: boolean, confirmed?: unknown): Promise<ArchiveReceipt> {
    if (!undo && confirmed !== true)
      throw new ArchiveError(428, 'Review the archive and confirm replacing this library.');
    const job = await this.job(id);
    if (job.state === 'undone' || (!undo && job.state === 'complete')) return this.receipt(job);
    if (job.expires_at <= this.now())
      throw new ArchiveError(
        410,
        undo
          ? 'Undo has expired. Download the previous library to recover it.'
          : 'This archive review expired. Choose the file again.',
      );
    if (job.state !== (undo ? 'complete' : 'ready') || !job.undo_id)
      throw new ArchiveError(409, 'Review the archive before replacing the library.');
    const layout = await this.snapshots.layout(),
      stamp = this.now(),
      expiry = undo ? job.expires_at : stamp + 30000,
      source = undo ? job.undo_id : job.id,
      expected = undo ? job.id : job.undo_id;
    const statements = [
      this.admission(id, undo ? 'complete' : 'ready'),
      ...this.snapshots.liveChecks(expected, layout).map((check) => this.guard(check)),
      ...this.snapshots.restorePlan(source, layout),
      ...this.snapshots.rotatePlan(),
    ];
    if (!undo) statements.push(...this.snapshots.captureRowsPlan(job.id, layout));
    statements.push(
      this.storage.statement(
        'UPDATE __brew_archive_jobs SET state=?,created_at=?,expires_at=?,epoch=(SELECT epoch FROM __brew_library_identity WHERE id=1) WHERE id IN (?,?)',
        [undo ? 'undone' : 'complete', undo ? job.created_at : stamp, expiry, id, job.undo_id],
      ),
    );
    try {
      await this.batch(statements);
    } catch (error) {
      const latest = await this.fresh().status(id);
      if (latest && (!undo || latest.status === 'undone')) return latest;
      throw error;
    }
    return (await this.fresh().status(id))!;
  }
  private async transfer(id: string, undo: boolean, confirmed?: unknown) {
    try {
      return await this.replace(id, undo, confirmed);
    } catch (error) {
      if (error instanceof CloudflareLibraryReplaced) {
        const receipt = await this.fresh().status(id);
        if (receipt && (!undo || receipt.status === 'undone')) return receipt;
      }
      throw error;
    }
  }
  confirm(id: string, confirmed: unknown) {
    return this.transfer(id, false, confirmed);
  }
  undo(id: string) {
    return this.transfer(id, true);
  }
  async previous(id: string) {
    const job = await this.job(id);
    if (!['complete', 'undone'].includes(job.state) || !job.undo_id)
      throw new ArchiveError(409, 'This archive has not been imported.');
    if (job.expires_at + 86400000 < this.now())
      throw new ArchiveError(410, 'The previous-library backup expired.');
    return {
      id: job.undo_id,
      source: 'cloudflare' as const,
      layout: await this.snapshots.layout(),
      createdAt: new Date(job.created_at).toISOString(),
      preferences: (JSON.parse(job.manifest_json) as Upload).preferences,
    };
  }
  async cancel(id: string) {
    const job = await this.job(id);
    if (!['ready', 'uploading'].includes(job.state))
      throw new ArchiveError(409, 'An imported archive cannot be cancelled. Use Undo.');
    await this.batch([
      this.guard(
        "EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND state IN ('ready','uploading'))",
        [id],
      ),
      this.storage.statement('DELETE FROM __brew_archive_jobs WHERE id IN (?,?)', [
        id,
        job.undo_id,
      ]),
    ]);
  }
  async cleanup() {
    await this.storage.run(
      "DELETE FROM __brew_archive_jobs WHERE (kind='export' AND expires_at<?) OR (state IN ('ready','uploading') AND expires_at<?) OR expires_at<?",
      [this.now(), this.now(), this.now() - 86400000],
    );
  }
}
