import type { Database, Sqlite3Static, SqlValue } from '@sqlite.org/sqlite-wasm';
import { migrateSqlite, type Migration } from '../../../packages/db/src/migrate.js';
import type { Query, QueryResult, ArchiveJournalOperation, ArchiveScope } from './protocol.js';
import { ArchiveJournal } from '../../../packages/db/src/archive-journal.js';
import { openSqliteImage } from '../../../packages/db/src/sqlite-image.js';
import {
  captureArchiveRows,
  replaceArchiveRows,
  type ArchiveRows,
} from '../../../packages/db/src/archive-sql.js';
import { wasmArchiveSql } from '../../../packages/db/src/wasm-archive.js';
import { assertClientStateScope } from '../../../packages/db/src/archive-client-binding.js';
import {
  ArchiveClientStateStore,
  clientStateSql,
} from '../../../packages/db/src/archive-client-state.js';
import {
  LibraryFence,
  libraryEpoch,
  libraryEpochRequired,
} from '../../../packages/db/src/library-fence.js';

export type SnapshotCommit = (image: Uint8Array<ArrayBuffer>) => Promise<void>;

/** Synchronous SQLite remains inside the worker; persistence is acknowledged before callers resume. */
export class BrowserSqliteEngine {
  private transactionOpen = false;
  private dirty = false;
  private checkpoint?: Uint8Array<ArrayBuffer>;
  private publicQuery = false;
  private fence?: LibraryFence;
  constructor(
    readonly sqlite3: Sqlite3Static,
    private connection: Database,
    private readonly save?: SnapshotCommit,
  ) {
    this.configure();
  }

  private configure() {
    const { capi } = this.sqlite3;
    const denied = new Set<number>([
      capi.SQLITE_TRANSACTION,
      capi.SQLITE_SAVEPOINT,
      capi.SQLITE_ATTACH,
      capi.SQLITE_DETACH,
    ]);
    this.connection.checkRc(
      capi.sqlite3_set_authorizer(
        this.connection,
        (_context, action) =>
          this.publicQuery && denied.has(action) ? capi.SQLITE_DENY : capi.SQLITE_OK,
        0,
      ),
    );
  }

  private singleStatement(sql: string) {
    if (sql.includes('\0')) throw new Error('SQL statements cannot contain NUL characters.');
    if (!sql.includes(';')) return;
    const { wasm, capi } = this.sqlite3;
    const scope = wasm.scopedAllocPush();
    try {
      const [start, length] = wasm.scopedAllocCString(sql, true);
      const [statement, tail] = wasm.scopedAllocPtr(2);
      let position = start;
      let count = 0;
      while (position < start + length) {
        this.connection.checkRc(
          capi.sqlite3_prepare_v3(this.connection, position, -1, 0, statement!, tail!),
        );
        const prepared = wasm.peekPtr(statement!);
        if (prepared) {
          capi.sqlite3_finalize(prepared);
          if (++count > 1) throw new Error('Send one SQL statement per query.');
        }
        const next = wasm.peekPtr(tail!);
        if (next <= position) break;
        position = next;
      }
    } finally {
      wasm.scopedAllocPop(scope);
    }
  }

  image(): Uint8Array<ArrayBuffer> {
    if (this.transactionOpen) throw new Error('Cannot export an unfinished transaction.');
    this.fence?.assertCurrent();
    return this.sqlite3.capi.sqlite3_js_db_export(this.connection);
  }

  static memory(sqlite3: Sqlite3Static, image?: Uint8Array): Database {
    return openSqliteImage(sqlite3, image);
  }

  archiveRows(stateRef?: string) {
    if (this.transactionOpen) throw new Error('Cannot archive an unfinished transaction.');
    this.connection.exec('BEGIN');
    try {
      const connection = wasmArchiveSql(this.connection);
      this.fence?.assertCurrent();
      if (stateRef)
        assertClientStateScope(connection, stateRef, false, libraryEpoch(connection), Date.now());
      const result = captureArchiveRows(connection, connection);
      this.connection.exec('COMMIT');
      return result;
    } catch (error) {
      if (!this.sqlite3.capi.sqlite3_get_autocommit(this.connection))
        this.connection.exec('ROLLBACK');
      throw error;
    }
  }

  archiveScope(renew = false): ArchiveScope {
    if (this.transactionOpen) throw new Error('Cannot reopen an unfinished transaction.');
    if (renew)
      this.fence = this.fence?.rebind() ?? new LibraryFence(wasmArchiveSql(this.connection));
    const epoch = libraryEpoch(wasmArchiveSql(this.connection));
    const [row] = this.connection.selectObjects(
      "SELECT count(*) AS present,max(expires_at) AS expires FROM __brew_archive_jobs WHERE kind='import' AND state IN ('complete','undone') AND epoch=?",
      [epoch],
    ) as Array<{ present: number; expires: number | null }>;
    return {
      epoch,
      requireLibraryEpoch: libraryEpochRequired(wasmArchiveSql(this.connection)),
      undoUntil: row?.expires ?? 0,
    };
  }

  /** Exclusive owner commands persist personal rows and their recovery receipt together. */
  async archiveOperation(operation: ArchiveJournalOperation): Promise<unknown> {
    if (this.transactionOpen) throw new Error('Cannot transfer an unfinished transaction.');
    const before = this.sqlite3.capi.sqlite3_total_changes(this.connection);
    try {
      const work = () => {
        const journal = new ArchiveJournal(wasmArchiveSql(this.connection), Date.now, () =>
          crypto.randomUUID().replaceAll('-', ''),
        );
        journal.cleanup();
        switch (operation.kind) {
          case 'review':
            return journal.review(
              operation.rows,
              operation.manifest,
              operation.preferences,
              operation.client,
            );
          case 'confirm':
            return journal.confirm(operation.id, operation.confirmed, operation.client);
          case 'undo':
            return journal.undo(operation.id, operation.currentClientState);
          case 'acknowledge':
            return journal.acknowledge(operation.id, operation.applied);
          case 'recover':
            return journal.recover(operation.id, operation.expected);
          case 'repair':
            return journal.repair(operation.id, operation.epoch);
          case 'status':
            return journal.status(operation.id);
          case 'recent':
            return journal.recent();
          case 'previous':
            return {
              rows: journal.previous(operation.id),
              preferences: journal.previousPreferences(operation.id),
              clientStateRef: journal.previousClientState(operation.id),
            };
          case 'cancel':
            return journal.cancel(operation.id, operation.currentClientState);
        }
      };
      const value = this.fence ? this.fence.privileged(work) : work();
      if (this.save && before !== this.sqlite3.capi.sqlite3_total_changes(this.connection)) {
        const image = this.sqlite3.capi.sqlite3_js_db_export(this.connection);
        await this.save(image);
        this.checkpoint = image;
      }
      return value;
    } catch (error) {
      this.restoreCheckpoint();
      throw error;
    }
  }

  /** Private state admission is durable before a caller may use its snapshot reference. */
  async clientStateOperation(
    operation: import('./protocol.js').ClientStateOperation,
  ): Promise<unknown> {
    if (this.transactionOpen)
      throw new Error('Cannot transfer browser data during an unfinished transaction.');
    const before = this.sqlite3.capi.sqlite3_total_changes(this.connection);
    // Control tables are outside the personal-table fence; each upload has its own atomic epoch guard.
    const store = new ArchiveClientStateStore(clientStateSql(wasmArchiveSql(this.connection)));
    try {
      let result: unknown;
      switch (operation.kind) {
        case 'begin':
          result = await store.begin(operation.id, operation.metadata);
          break;
        case 'put':
          result = await store.put(operation.id, operation.start, operation.pieces);
          break;
        case 'status':
          result = await store.status(operation.id);
          break;
        case 'page':
          result = await store.page(operation.id, operation.start, operation.limit);
          break;
      }
      if (this.save && before !== this.sqlite3.capi.sqlite3_total_changes(this.connection)) {
        const image = this.sqlite3.capi.sqlite3_js_db_export(this.connection);
        await this.save(image);
        this.checkpoint = image;
      }
      return result;
    } catch (error) {
      this.restoreCheckpoint();
      throw error;
    }
  }

  /** Only validated rows enter this exclusive operation; old service scopes stay invalid afterwards. */
  async replaceArchive(rows: ArchiveRows) {
    if (this.transactionOpen) throw new Error('Cannot import during an unfinished transaction.');
    this.fence?.assertCurrent();
    try {
      const replace = () => replaceArchiveRows(wasmArchiveSql(this.connection), rows, true);
      if (this.fence) this.fence.privileged(replace);
      else replace();
      if (this.save) {
        const image = this.sqlite3.capi.sqlite3_js_db_export(this.connection);
        await this.save(image);
        this.checkpoint = image;
      }
    } catch (error) {
      this.restoreCheckpoint();
      throw error;
    }
  }

  async migrate(migrations: readonly Migration[], timezone: string) {
    this.checkpoint = this.save ? this.image() : undefined;
    try {
      this.connection.exec('PRAGMA foreign_keys=ON');
      migrateSqlite(
        {
          exec: (sql) => {
            this.connection.exec(sql);
          },
          all: <T>(sql: string, values: unknown[] = []) =>
            this.connection.selectObjects(sql, values as SqlValue[]) as T[],
          run: (sql, values) => {
            this.connection.exec({ sql, bind: values as SqlValue[] });
          },
          transaction: (work) => {
            this.connection.exec('BEGIN IMMEDIATE');
            try {
              work();
              this.connection.exec('COMMIT');
            } catch (error) {
              this.connection.exec('ROLLBACK');
              throw error;
            }
          },
        },
        migrations,
        timezone,
      );
      if (this.save) {
        const image = this.image();
        await this.save(image);
        this.checkpoint = image;
      }
      this.fence ??= new LibraryFence(wasmArchiveSql(this.connection));
    } catch (error) {
      this.restoreCheckpoint();
      throw error;
    }
  }

  begin() {
    if (this.transactionOpen) throw new Error('A transaction is already open.');
    this.connection.exec('BEGIN IMMEDIATE');
    try {
      this.fence?.assertCurrent();
    } catch (error) {
      this.connection.exec('ROLLBACK');
      throw error;
    }
    this.transactionOpen = true;
    this.dirty = false;
  }
  async commit() {
    if (!this.transactionOpen) throw new Error('No transaction is open.');
    if (this.sqlite3.capi.sqlite3_get_autocommit(this.connection))
      throw new Error('The transaction was already rolled back.');
    this.connection.exec('COMMIT');
    this.transactionOpen = false;
    if (this.dirty && this.save) {
      try {
        const image = this.image();
        await this.save(image);
        this.checkpoint = image;
      } catch (error) {
        this.restoreCheckpoint();
        throw error;
      }
    }
    this.dirty = false;
  }
  rollback() {
    try {
      if (this.connection.isOpen() && !this.sqlite3.capi.sqlite3_get_autocommit(this.connection))
        this.connection.exec('ROLLBACK');
    } finally {
      this.transactionOpen = false;
      this.dirty = false;
    }
  }
  async execute(queries: readonly Query[]): Promise<QueryResult[]> {
    const own = !this.transactionOpen;
    if (!own && this.sqlite3.capi.sqlite3_get_autocommit(this.connection))
      throw new Error('The transaction was already rolled back.');
    if (own) this.begin();
    try {
      const results = queries.map(({ sql, params = [] }) => {
        this.publicQuery = true;
        try {
          this.singleStatement(sql);
          const statement = this.connection.prepare(sql);
          try {
            const readonly = Boolean(this.sqlite3.capi.sqlite3_stmt_readonly(statement));
            if (!readonly) this.dirty = true;
            if (params.length) statement.bind(params);
            const columns = statement.columnCount ? statement.getColumnNames() : [];
            const rows: SqlValue[][] = [];
            while (statement.step()) rows.push(statement.get([]));
            return { columns, rows, changes: readonly ? 0 : this.connection.changes() };
          } finally {
            statement.finalize();
          }
        } finally {
          this.publicQuery = false;
        }
      });
      if (own) await this.commit();
      return results;
    } catch (error) {
      if (own) this.rollback();
      throw error;
    }
  }
  close() {
    this.rollback();
    this.connection.close();
  }
  private restoreCheckpoint() {
    if (!this.save || !this.checkpoint) return;
    const epoch = this.fence?.epoch;
    this.connection.close();
    this.connection = BrowserSqliteEngine.memory(this.sqlite3, this.checkpoint);
    this.configure();
    this.fence = epoch ? new LibraryFence(wasmArchiveSql(this.connection), epoch) : undefined;
    this.transactionOpen = false;
    this.dirty = false;
  }
}
