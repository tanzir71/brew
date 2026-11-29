import {
  ArchiveError,
  archivePreferences,
  archiveDescriptor,
  archiveRecovery,
  type ArchiveDescriptor,
  type ArchiveClientConfirmation,
  type ArchiveReceipt,
  type ArchiveReview,
  type ArchiveRecovery,
} from '../../core/src/archive.js';
import {
  captureArchiveRows,
  validateArchiveRows,
  writeArchiveRows,
  type ArchiveRows,
  type ArchiveSql,
} from './archive-sql.js';
import { libraryEpoch } from './library-fence.js';
import {
  bindClientState,
  clientStateReference,
  sameClientState,
  cancelClientUndoStatements,
  retireClientReviewsStatements,
  currentClientRepairSql,
  repairClientStatements,
  clientRepairManifest,
  retainedClientControlSql,
  type ArchiveClientBinding,
} from './archive-client-binding.js';

type StoredManifest = ArchiveDescriptor & { client?: ArchiveClientBinding; recoveryOnly?: boolean };
const recoveryWindow = 86_400_000;

interface Job {
  id: string;
  kind: 'import' | 'undo' | 'export';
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
    manifest: ArchiveDescriptor,
    previousPreferences?: Record<string, string>,
    client?: ArchiveClientBinding,
  ): ArchiveReview {
    if (manifest.version !== 1 && (!client || client.protocol !== 1 || !client.incoming))
      throw new ArchiveError(
        501,
        'Client-state archive import is not enabled yet. Keep this file until the complete client-state workflow is available.',
      );
    const descriptor = archiveDescriptor(manifest);
    if (
      client &&
      (client.protocol !== 1 || (descriptor.version === 1 && client.incoming !== undefined))
    )
      throw new ArchiveError(400, 'Use a valid browser-data transfer protocol.');
    const stored: StoredManifest = {
      ...descriptor,
      ...(client ? { client: { protocol: 1, incoming: client.incoming } } : {}),
    };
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
      if (stored.client?.incoming)
        bindClientState(
          this.sql,
          stored.client.incoming,
          false,
          epoch,
          stamp,
          expires + recoveryWindow * 2,
        );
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
            kind === 'import' ? JSON.stringify(stored) : JSON.stringify({ preferences }),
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
      ...(stored.client
        ? {
            client: {
              protocol: 1,
              incoming: stored.client.incoming,
              ...(descriptor.preferences ? { preferences: descriptor.preferences } : {}),
            },
          }
        : {}),
    };
  }
  private receipt(job: Job): ArchiveReceipt {
    const payload = JSON.parse(job.manifest_json!) as StoredManifest;
    const manifest =
      job.state === 'undone' ? { preferences: this.previousPreferences(job.id) } : payload;
    return {
      id: job.id,
      status: job.state === 'undone' ? 'undone' : 'complete',
      completedAt: new Date(job.created_at).toISOString(),
      expiresAt: new Date(job.expires_at).toISOString(),
      canUndo:
        job.state === 'complete' &&
        !payload.recoveryOnly &&
        !payload.client?.recoveryOnly &&
        job.expires_at > this.now() &&
        job.epoch === libraryEpoch(this.sql) &&
        JSON.stringify(captureArchiveRows(this.sql, this.sql)) ===
          JSON.stringify(this.rows(job.id)),
      ...(manifest.preferences ? { preferences: manifest.preferences } : {}),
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
  confirm(id: string, confirmed: unknown, client?: ArchiveClientConfirmation): ArchiveReceipt {
    if (confirmed !== true)
      throw new ArchiveError(428, 'Review the archive and confirm replacing this library.');
    let result!: ArchiveReceipt;
    this.sql.transaction(() => {
      const job = this.job(id);
      const payload = JSON.parse(job.manifest_json!) as StoredManifest;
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
      const stamp = this.now(),
        expires = stamp + (payload.client ? recoveryWindow : 30_000);
      if (payload.client && client) {
        if (
          payload.client.incoming &&
          client.incoming !== undefined &&
          client.incoming !== payload.client.incoming
        )
          throw new ArchiveError(409, 'Use the browser data from the reviewed archive.');
        const incoming = payload.client.incoming ?? client.incoming;
        if (!incoming)
          throw new ArchiveError(428, 'Capture the incoming browser data before confirming.');
        bindClientState(this.sql, client.before, true, job.epoch, stamp, expires + recoveryWindow);
        bindClientState(this.sql, incoming, false, job.epoch, stamp, expires + recoveryWindow);
        payload.client = { protocol: 1, incoming, before: client.before };
        this.sql.run('UPDATE __brew_archive_jobs SET manifest_json=? WHERE id=?', [
          JSON.stringify(payload),
          id,
        ]);
      }
      writeArchiveRows(this.sql, this.rows(job.id), true);
      const epoch = libraryEpoch(this.sql);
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
  undo(id: string, currentClientState?: string): ArchiveReceipt {
    let result!: ArchiveReceipt;
    this.sql.transaction(() => {
      const job = this.job(id);
      if (job.state === 'undone') {
        result = this.receipt(job);
        return;
      }
      if (job.state !== 'complete')
        throw new ArchiveError(409, 'This archive has not been imported.');
      const payload = JSON.parse(job.manifest_json!) as StoredManifest;
      if (payload.recoveryOnly || payload.client?.recoveryOnly)
        throw new ArchiveError(
          409,
          'Recovery kept the current library and closed this import’s Undo. Download the previous library to recover it.',
        );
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
      if (payload.client) {
        if (!currentClientState)
          throw new ArchiveError(428, 'Capture the current browser data before Undo.');
        const stamp = this.now();
        bindClientState(
          this.sql,
          currentClientState,
          true,
          job.epoch,
          stamp,
          stamp + recoveryWindow * 2,
        );
        const expected = payload.client.after;
        if (
          expected
            ? !sameClientState(this.sql, currentClientState, expected)
            : ![payload.client.before, payload.client.incoming].some(
                (ref) => ref && sameClientState(this.sql, currentClientState, ref, true),
              )
        )
          throw new ArchiveError(
            409,
            'Browser data changed after import. Download the previous library before replacing it again.',
          );
        delete payload.client.acknowledged;
        this.sql.run('UPDATE __brew_archive_jobs SET manifest_json=? WHERE id=?', [
          JSON.stringify(payload),
          id,
        ]);
        this.sql.run('UPDATE __brew_archive_jobs SET expires_at=? WHERE id IN (?,?)', [
          stamp + recoveryWindow,
          job.id,
          job.undo_id,
        ]);
        this.retainClient(payload.client, stamp + recoveryWindow * 2);
      } else if (currentClientState)
        throw new ArchiveError(
          409,
          'This older transfer does not have a browser-data recovery snapshot.',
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
  private retainClient(client: ArchiveClientBinding, expires: number) {
    for (const ref of new Set(
      [client.incoming, client.before, client.after, client.acknowledged].filter(
        (ref): ref is string => !!ref,
      ),
    ))
      this.sql.run('UPDATE __brew_archive_jobs SET expires_at=max(expires_at,?) WHERE id=?', [
        expires,
        clientStateReference(ref),
      ]);
  }
  acknowledge(id: string, applied: string): ArchiveReceipt {
    let result!: ArchiveReceipt;
    this.sql.transaction(() => {
      const job = this.job(id),
        payload = JSON.parse(job.manifest_json!) as StoredManifest;
      if (
        !['complete', 'undone'].includes(job.state) ||
        !payload.client ||
        job.epoch !== libraryEpoch(this.sql)
      )
        throw new ArchiveError(409, 'This browser-data recovery is no longer current.');
      clientStateReference(applied);
      if (payload.client.acknowledged) {
        if (
          payload.client.acknowledged !== applied &&
          !sameClientState(this.sql, applied, payload.client.acknowledged) &&
          !(
            job.state === 'undone' &&
            payload.client.before &&
            sameClientState(this.sql, applied, payload.client.before, true)
          )
        )
          throw new ArchiveError(
            409,
            'Use the same browser-data acknowledgement to recover this transfer.',
          );
        result = this.receipt(job);
        return;
      }
      const stamp = this.now(),
        expires =
          stamp +
          (job.state === 'complete' && !payload.recoveryOnly && !payload.client.recoveryOnly
            ? 30000
            : 0);
      bindClientState(this.sql, applied, true, job.epoch, stamp, stamp + recoveryWindow * 2);
      const expected = job.state === 'undone' ? payload.client.before : payload.client.incoming;
      if (!expected || !sameClientState(this.sql, applied, expected, job.state === 'undone'))
        throw new ArchiveError(
          409,
          'The applied browser data does not match this transfer. Keep recovery open and retry.',
        );
      payload.client.acknowledged = applied;
      if (job.state === 'complete') payload.client.after = applied;
      this.retainClient(payload.client, stamp + recoveryWindow * 2);
      this.sql.run('UPDATE __brew_archive_jobs SET manifest_json=? WHERE id=?', [
        JSON.stringify(payload),
        id,
      ]);
      this.sql.run('UPDATE __brew_archive_jobs SET expires_at=? WHERE id IN (?,?)', [
        expires,
        job.id,
        job.undo_id,
      ]);
      result = this.receipt(this.job(id));
    });
    return result;
  }
  recover(id: string, expected: ArchiveRecovery): ArchiveReceipt {
    expected = archiveRecovery(expected);
    let result!: ArchiveReceipt;
    this.sql.transaction(() => {
      const job = this.job(id),
        payload = JSON.parse(job.manifest_json!) as StoredManifest;
      if (
        job.state !== expected.status ||
        job.epoch !== expected.epoch ||
        job.epoch !== libraryEpoch(this.sql) ||
        !payload.client
      )
        throw new ArchiveError(
          409,
          'The library transfer changed. Check recovery again before applying browser data.',
        );
      if (!payload.client.recoveryOnly) {
        payload.client.recoveryOnly = true;
        const stamp = this.now();
        for (const statement of retireClientReviewsStatements(job.epoch, stamp))
          this.sql.run(statement.sql, statement.values);
        this.sql.run('UPDATE __brew_archive_jobs SET manifest_json=?,expires_at=? WHERE id=?', [
          JSON.stringify(payload),
          payload.client.acknowledged ? Math.min(job.expires_at, stamp) : job.expires_at,
          id,
        ]);
      }
      result = this.receipt(this.job(id));
    });
    return result;
  }
  repair(id: string, epoch: string) {
    clientStateReference(id);
    clientStateReference(epoch);
    this.sql.transaction(() => {
      if (epoch !== libraryEpoch(this.sql))
        throw new ArchiveError(409, 'The library changed. Check recovery again.');
      const existing = this.sql.all<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [id])[0];
      if (
        existing?.kind === 'export' &&
        existing.epoch === epoch &&
        existing.manifest_json === clientRepairManifest
      )
        return;
      if (existing)
        throw new ArchiveError(409, 'This recovery request belongs to another operation.');
      if (
        !this.sql.all<{ allowed: number }>(`SELECT (${currentClientRepairSql}) AS allowed`, [
          epoch,
        ])[0]?.allowed
      )
        throw new ArchiveError(
          409,
          'A transfer needs browser application. Check recovery before keeping this browser data.',
        );
      for (const statement of repairClientStatements(id, epoch, this.now()))
        this.sql.run(statement.sql, statement.values);
    });
  }
  previousClientState(id: string) {
    const job = this.job(id),
      payload = JSON.parse(job.manifest_json!) as StoredManifest;
    return payload.client?.before;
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
  cancel(id: string, currentClientState?: string) {
    this.sql.transaction(() => {
      if (currentClientState !== undefined) {
        const job = this.job(id),
          payload = JSON.parse(job.manifest_json!) as StoredManifest;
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
          throw new ArchiveError(
            409,
            'This Undo cannot be cancelled. Finish restoring the library.',
          );
        try {
          for (const statement of cancelClientUndoStatements(
            currentClientState,
            id,
            job.epoch,
            this.now(),
          ))
            this.sql.run(statement.sql, statement.values);
        } catch (error) {
          if (error instanceof Error && error.message.includes('brew_client_state_binding'))
            throw new ArchiveError(409, 'The Undo proof changed. Retry recovery.');
          throw error;
        }
        return;
      }
      const job = this.sql.all<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [key(id)])[0];
      if (job?.kind === 'export' && job.manifest_json === '{"format":"brew-archive-cancelled"}')
        return;
      if (!job || job.kind !== 'import')
        throw new ArchiveError(404, 'This archive review is no longer available.');
      if (job.state !== 'ready')
        throw new ArchiveError(409, 'An imported archive cannot be cancelled. Use Undo.');
      this.sql.run('DELETE FROM __brew_archive_rows WHERE job_id=?', [id]);
      this.sql.run('DELETE FROM __brew_archive_jobs WHERE id=?', [job.undo_id]);
      // A lost DELETE acknowledgement can be retried without reviving this nonce.
      this.sql.run(
        "UPDATE __brew_archive_jobs SET kind='export',state='complete',manifest_json=?,counts_json='{}',undo_id=NULL,expires_at=? WHERE id=?",
        ['{"format":"brew-archive-cancelled"}', this.now() + recoveryWindow, id],
      );
    });
  }
  cleanup() {
    // Upgrade receipts written before the permanent namespace guard was introduced.
    this.sql.run(
      "INSERT INTO __brew_archive_check(id,expected_epoch) SELECT id,epoch FROM __brew_library_identity WHERE id=1 AND NOT EXISTS(SELECT 1 FROM __brew_archive_check WHERE id=1) AND EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE kind='import' AND state IN ('complete','undone') AND epoch=__brew_library_identity.epoch)",
    );
    // Keep expired Undo backups for a day for explicit download recovery.
    this.sql.run(
      `DELETE FROM __brew_archive_jobs WHERE expires_at<? AND NOT (${retainedClientControlSql})`,
      [this.now() - 86_400_000],
    );
  }
}
