import type { D1PreparedStatement } from '@cloudflare/workers-types';
import {
  ArchiveError,
  archiveDescriptor,
  archivePreferences,
  archiveRecovery,
  type ArchiveDescriptor,
  type ArchiveClientConfirmation,
  type ArchiveRecovery,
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
import {
  clientStateReference,
  clientStateBindingStatements,
  sameClientStateSql,
  sameUndoClientStateSql,
  cancelClientUndoStatements,
  retireClientReviewsStatements,
  currentClientRepairSql,
  repairClientStatements,
  clientRepairManifest,
  retainedClientControlSql,
  type ArchiveClientBinding,
} from '../../../packages/db/src/archive-client-binding.js';

const uploadLimit = 256 * 1024 * 1024;
export const cloudflareArchiveUploadLimit = uploadLimit;
interface Upload {
  archive: ArchiveDescriptor;
  preferences?: Record<string, string>;
  sequences: Array<[string, number]>;
  client?: ArchiveClientBinding;
  recoveryOnly?: boolean;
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
  async export(id: string, previousPreferences?: Record<string, string>, stateRef?: string) {
    snapshotKey(id);
    let preferences: Record<string, string> | undefined;
    try {
      preferences = archivePreferences(previousPreferences);
    } catch {
      return invalid('Use valid browser preferences.');
    }
    if (stateRef !== undefined) clientStateReference(stateRef);
    const clientState = stateRef ? { ref: stateRef, recovery: false } : undefined;
    const manifest = JSON.stringify({
      preferences,
      ...(stateRef ? { clientState: stateRef } : {}),
    });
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
        clientState,
      };
    }
    await this.cleanup();
    const plan = await this.snapshots.capturePlan(id);
    const { epoch } = await this.storage.libraryScope.identity();
    try {
      await this.batch([
        ...(stateRef ? this.bindClient(stateRef, false, epoch, this.now() + 86400000 * 2) : []),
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
          clientState,
        };
      throw error;
    }
    return {
      id,
      layout: plan.layout,
      source: 'cloudflare' as const,
      createdAt: new Date(plan.stamp).toISOString(),
      preferences,
      clientState,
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
      if (/brew_client_state_binding/.test(message))
        throw new ArchiveError(
          409,
          'This browser-data snapshot expired, changed scope or belongs to a different library. Start the transfer again.',
        );
      if (/brew_client_state_changed/.test(message))
        throw new ArchiveError(
          409,
          'Browser data changed after import. Download the previous library before replacing it again.',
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
      clientProtocol?: 1;
      clientState?: string;
    },
  ) {
    snapshotKey(id);
    if (input.clientProtocol !== undefined && input.clientProtocol !== 1)
      return invalid('Use a supported browser-data transfer protocol.');
    const version = (input.manifest as { version?: unknown } | null)?.version;
    if (version === 2 && input.clientProtocol !== 1)
      throw new ArchiveError(
        501,
        'Client-state archive import is not enabled without browser-data recovery. Keep this file and use an updated Brew view.',
      );
    let archive: ArchiveDescriptor, preferences: Record<string, string> | undefined;
    try {
      archive = archiveDescriptor(input.manifest);
      preferences = archivePreferences(input.preferences);
    } catch {
      return invalid('Choose a valid Brew archive and browser preferences.');
    }
    if (archive.database.bytes > uploadLimit)
      throw new ArchiveError(413, 'This archive exceeds this instance’s upload limit.');
    if (archive.version === 2 && !input.clientState)
      return invalid('Include the admitted browser-data snapshot for this archive.');
    if (input.clientState !== undefined && (archive.version !== 2 || input.clientProtocol !== 1))
      return invalid();
    if (input.clientState !== undefined) clientStateReference(input.clientState);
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
      ...(input.clientProtocol === 1
        ? { client: { protocol: 1, incoming: input.clientState } }
        : {}),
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
      ...(input.clientState
        ? this.bindClient(input.clientState, false, epoch, stamp + 86400000 * 2)
        : []),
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
      ...(payload.client
        ? {
            client: {
              protocol: 1,
              incoming: payload.client.incoming,
              ...(payload.archive.preferences ? { preferences: payload.archive.preferences } : {}),
            },
          }
        : {}),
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
    let canUndo =
      job.state === 'complete' &&
      !payload.recoveryOnly &&
      !payload.client?.recoveryOnly &&
      job.expires_at > this.now() &&
      current;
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
      ...(payload.client
        ? {
            clientState: {
              ref: clientStateReference(
                job.state === 'undone' ? payload.client.before : payload.client.incoming,
              ),
              epoch: job.epoch,
              pending: !payload.client.acknowledged,
              before: clientStateReference(payload.client.before),
              incoming: clientStateReference(payload.client.incoming),
              ...(payload.recoveryOnly || payload.client.recoveryOnly
                ? { recoveryOnly: true }
                : {}),
            },
          }
        : {}),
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
  private bindClient(id: string, recovery: boolean, epoch: string, expires: number) {
    return clientStateBindingStatements(id, recovery, epoch, this.now(), expires).map(
      ({ sql, values }) => this.storage.statement(sql, values),
    );
  }
  private retainClient(client: ArchiveClientBinding, expires: number) {
    return [
      ...new Set(
        [client.incoming, client.before, client.after, client.acknowledged].filter(
          (ref): ref is string => !!ref,
        ),
      ),
    ].map((ref) =>
      this.storage.statement(
        'UPDATE __brew_archive_jobs SET expires_at=max(expires_at,?) WHERE id=?',
        [expires, clientStateReference(ref)],
      ),
    );
  }
  private async replace(
    id: string,
    undo: boolean,
    confirmed?: unknown,
    client?: ArchiveClientConfirmation,
    currentClientState?: string,
  ): Promise<ArchiveReceipt> {
    if (!undo && confirmed !== true)
      throw new ArchiveError(428, 'Review the archive and confirm replacing this library.');
    const job = await this.job(id);
    const payload = JSON.parse(job.manifest_json) as Upload;
    if (!undo) {
      if (payload.client) {
        if (!client)
          throw new ArchiveError(
            428,
            'Use an updated Brew view to confirm browser-data recovery with this import.',
          );
        clientStateReference(client.before);
        if (client.incoming !== undefined) clientStateReference(client.incoming);
        if (
          payload.client.before &&
          (client.before !== payload.client.before ||
            (client.incoming !== undefined && client.incoming !== payload.client.incoming))
        )
          throw new ArchiveError(
            409,
            'Use the same browser-data snapshots to recover this confirmation.',
          );
      } else if (client)
        throw new ArchiveError(
          409,
          'Review this archive again with browser-data recovery enabled.',
        );
    }
    if (job.state === 'undone' || (!undo && job.state === 'complete')) return this.receipt(job);
    if (undo && (payload.recoveryOnly || payload.client?.recoveryOnly))
      throw new ArchiveError(
        409,
        'Recovery kept the current library and closed this import’s Undo. Download the previous library to recover it.',
      );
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
      expiry = payload.client ? stamp + 86400000 : undo ? job.expires_at : stamp + 30000,
      source = undo ? job.undo_id : job.id,
      expected = undo ? job.id : job.undo_id;
    const statements = [
      this.admission(id, undo ? 'complete' : 'ready'),
      ...this.snapshots.liveChecks(expected, layout).map((check) => this.guard(check)),
    ];
    if (payload.client) {
      if (undo) {
        if (!currentClientState)
          throw new ArchiveError(428, 'Capture the current browser data before Undo.');
        statements.push(
          ...this.bindClient(currentClientState, true, job.epoch, stamp + 86400000 * 2),
        );
        const prior = payload.client.after;
        if (prior)
          statements.push(
            this.guard(
              sameClientStateSql,
              [currentClientState, prior],
              'brew_client_state_changed',
            ),
          );
        else
          statements.push(
            this.guard(
              `(${sameUndoClientStateSql}) OR (${sameUndoClientStateSql})`,
              [
                currentClientState,
                clientStateReference(payload.client.before),
                currentClientState,
                clientStateReference(payload.client.incoming),
              ],
              'brew_client_state_changed',
            ),
          );
        delete payload.client.acknowledged;
      } else if (client) {
        if (
          payload.client.incoming &&
          client.incoming !== undefined &&
          payload.client.incoming !== client.incoming
        )
          throw new ArchiveError(409, 'Use the browser data from the reviewed archive.');
        const incoming = payload.client.incoming ?? client.incoming;
        if (!incoming)
          throw new ArchiveError(428, 'Capture the incoming browser data before confirming.');
        statements.push(
          ...this.bindClient(client.before, true, job.epoch, stamp + 86400000 * 2),
          ...this.bindClient(incoming, false, job.epoch, stamp + 86400000 * 2),
        );
        payload.client = { protocol: 1, incoming, before: client.before };
      }
      statements.push(
        ...this.retainClient(payload.client, stamp + 86400000 * 2),
        this.storage.statement('UPDATE __brew_archive_jobs SET manifest_json=? WHERE id=?', [
          JSON.stringify(payload),
          id,
        ]),
      );
    } else if (currentClientState)
      throw new ArchiveError(
        409,
        'This older transfer does not have a browser-data recovery snapshot.',
      );
    statements.push(...this.snapshots.restorePlan(source, layout), ...this.snapshots.rotatePlan());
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
  private async transfer(
    id: string,
    undo: boolean,
    confirmed?: unknown,
    client?: ArchiveClientConfirmation,
    currentClientState?: string,
  ) {
    try {
      return await this.replace(id, undo, confirmed, client, currentClientState);
    } catch (error) {
      if (error instanceof CloudflareLibraryReplaced) {
        const receipt = await this.fresh().status(id);
        if (receipt && (!undo || receipt.status === 'undone')) return receipt;
      }
      throw error;
    }
  }
  confirm(id: string, confirmed: unknown, client?: ArchiveClientConfirmation) {
    return this.transfer(id, false, confirmed, client);
  }
  undo(id: string, currentClientState?: string) {
    return this.transfer(id, true, undefined, undefined, currentClientState);
  }
  async acknowledge(id: string, applied: string): Promise<ArchiveReceipt> {
    const job = await this.job(id),
      payload = JSON.parse(job.manifest_json) as Upload;
    const { epoch } = await this.storage.libraryScope.identity();
    if (!['complete', 'undone'].includes(job.state) || !payload.client || job.epoch !== epoch)
      throw new ArchiveError(409, 'This browser-data recovery is no longer current.');
    clientStateReference(applied);
    if (payload.client.acknowledged) {
      if (
        payload.client.acknowledged !== applied &&
        !(
          await this.storage.first<{ same: number }>(`SELECT (${sameClientStateSql}) AS same`, [
            applied,
            payload.client.acknowledged,
          ])
        )?.same &&
        !(
          job.state === 'undone' &&
          payload.client.before &&
          (
            await this.storage.first<{ same: number }>(
              `SELECT (${sameUndoClientStateSql}) AS same`,
              [applied, payload.client.before],
            )
          )?.same
        )
      )
        throw new ArchiveError(
          409,
          'Use the same browser-data acknowledgement to recover this transfer.',
        );
      return this.receipt(job);
    }
    const stamp = this.now(),
      expires =
        stamp +
        (job.state === 'complete' && !payload.recoveryOnly && !payload.client.recoveryOnly
          ? 30000
          : 0),
      expected = job.state === 'undone' ? payload.client.before : payload.client.incoming;
    if (!expected) throw new ArchiveError(409, 'The browser-data recovery snapshot is incomplete.');
    payload.client.acknowledged = applied;
    if (job.state === 'complete') payload.client.after = applied;
    try {
      await this.batch([
        this.guard(
          'EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND state=? AND epoch=? AND manifest_json=?)',
          [id, job.state, epoch, job.manifest_json],
        ),
        ...this.bindClient(applied, true, epoch, stamp + 86400000 * 2),
        this.guard(
          job.state === 'undone' ? sameUndoClientStateSql : sameClientStateSql,
          [applied, expected],
          'brew_client_state_changed',
        ),
        ...this.retainClient(payload.client, stamp + 86400000 * 2),
        this.storage.statement('UPDATE __brew_archive_jobs SET manifest_json=? WHERE id=?', [
          JSON.stringify(payload),
          id,
        ]),
        this.storage.statement('UPDATE __brew_archive_jobs SET expires_at=? WHERE id IN (?,?)', [
          expires,
          id,
          job.undo_id,
        ]),
      ]);
    } catch (error) {
      const fresh = this.fresh(),
        saved = await fresh.job(id),
        binding = (JSON.parse(saved.manifest_json) as Upload).client;
      if (saved.state === job.state && saved.epoch === epoch && binding?.acknowledged === applied)
        return fresh.receipt(saved);
      throw error;
    }
    return this.receipt(await this.job(id));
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
      ...((JSON.parse(job.manifest_json) as Upload).client?.before
        ? {
            clientState: {
              ref: (JSON.parse(job.manifest_json) as Upload).client!.before!,
              recovery: true,
            },
          }
        : {}),
    };
  }
  async recover(id: string, expected: ArchiveRecovery): Promise<ArchiveReceipt> {
    expected = archiveRecovery(expected);
    const job = await this.job(id),
      payload = JSON.parse(job.manifest_json) as Upload;
    const { epoch } = await this.storage.libraryScope.identity();
    if (
      job.state !== expected.status ||
      job.epoch !== expected.epoch ||
      job.epoch !== epoch ||
      !payload.client
    )
      throw new ArchiveError(
        409,
        'The library transfer changed. Check recovery again before applying browser data.',
      );
    if (payload.client.recoveryOnly) return this.receipt(job);
    payload.client.recoveryOnly = true;
    const stamp = this.now();
    await this.batch([
      this.guard(
        "EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND kind='import' AND state=? AND epoch=? AND manifest_json=?)",
        [id, job.state, epoch, job.manifest_json],
      ),
      ...retireClientReviewsStatements(epoch, stamp).map((statement) =>
        this.storage.statement(statement.sql, statement.values),
      ),
      this.storage.statement(
        'UPDATE __brew_archive_jobs SET manifest_json=?,expires_at=? WHERE id=?',
        [
          JSON.stringify(payload),
          payload.client.acknowledged ? Math.min(job.expires_at, stamp) : job.expires_at,
          id,
        ],
      ),
    ]);
    return this.receipt(await this.job(id));
  }
  async repair(id: string, epoch: string) {
    clientStateReference(id);
    clientStateReference(epoch);
    if ((await this.storage.libraryScope.identity()).epoch !== epoch)
      throw new ArchiveError(409, 'The library changed. Check recovery again.');
    const existing = await this.storage.first<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [
      id,
    ]);
    if (
      existing?.kind === 'export' &&
      existing.epoch === epoch &&
      existing.manifest_json === clientRepairManifest
    )
      return;
    if (existing)
      throw new ArchiveError(409, 'This recovery request belongs to another operation.');
    await this.batch([
      this.guard(currentClientRepairSql, [epoch]),
      ...repairClientStatements(id, epoch, this.now()).map((statement) =>
        this.storage.statement(statement.sql, statement.values),
      ),
    ]);
  }
  async cancel(id: string, currentClientState?: string) {
    if (currentClientState !== undefined) {
      const job = await this.job(id),
        payload = JSON.parse(job.manifest_json) as Upload;
      if (
        job.state !== 'complete' ||
        !payload.client ||
        [
          payload.client.before,
          payload.client.incoming,
          payload.client.after,
          payload.client.acknowledged,
        ].includes(currentClientState)
      )
        throw new ArchiveError(409, 'This Undo cannot be cancelled. Finish restoring the library.');
      await this.batch([
        this.guard(
          "EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND kind='import' AND state=? AND epoch=? AND manifest_json=?)",
          [id, job.state, job.epoch, job.manifest_json],
        ),
        ...cancelClientUndoStatements(currentClientState, id, job.epoch, this.now()).map(
          (statement) => this.storage.statement(statement.sql, statement.values),
        ),
      ]);
      return;
    }
    const job = await this.storage.first<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [
      snapshotKey(id),
    ]);
    const cancelled = '{"format":"brew-archive-cancelled"}';
    if (job?.kind === 'export' && job.manifest_json === cancelled) return;
    if (!job || job.kind !== 'import')
      throw new ArchiveError(404, 'This archive review is no longer available.');
    if (!['ready', 'uploading'].includes(job.state))
      throw new ArchiveError(409, 'An imported archive cannot be cancelled. Use Undo.');
    await this.batch([
      this.guard(
        "EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND ((kind='import' AND state IN ('ready','uploading')) OR (kind='export' AND manifest_json=?)))",
        [id, cancelled],
      ),
      this.storage.statement('DELETE FROM __brew_archive_rows WHERE job_id=?', [id]),
      this.storage.statement('DELETE FROM __brew_archive_jobs WHERE id=?', [job.undo_id]),
      this.storage.statement(
        "UPDATE __brew_archive_jobs SET kind='export',state='complete',manifest_json=?,counts_json='{}',undo_id=NULL,expires_at=? WHERE id=? AND kind='import' AND state IN ('ready','uploading')",
        [cancelled, this.now() + 86400000, id],
      ),
    ]);
  }
  async cleanup() {
    await this.storage.run(
      `DELETE FROM __brew_archive_jobs WHERE ((kind='export' AND expires_at<?) OR (state IN ('ready','uploading') AND expires_at<?) OR expires_at<?) AND NOT (${retainedClientControlSql})`,
      [this.now(), this.now(), this.now() - 86400000],
    );
  }
}
