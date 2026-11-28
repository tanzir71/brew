import { ArchiveError } from '../../../packages/core/src/archive.js';
import { archiveControlTables, archiveQuote } from '../../../packages/db/src/archive-sql.js';
import { CloudflareStorage } from './storage.js';

import {
  archiveCellBytes,
  type SnapshotColumn,
  type SnapshotTable,
  type SnapshotLayout,
} from '../../../packages/core/src/archive-transfer.js';
export {
  archiveCellBytes,
  type SnapshotColumn,
  type SnapshotTable,
  type SnapshotLayout,
} from '../../../packages/core/src/archive-transfer.js';
export const snapshotKey = (id: string) => {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new ArchiveError(400, 'Choose a valid archive snapshot.');
  return id;
};
export const snapshotPrecondition = (condition: string, message: string) =>
  `SELECT json_extract('[]',CASE WHEN (${condition}) THEN '$' ELSE '${message}' END)`;
const key = snapshotKey;
const failUnless = snapshotPrecondition;
const order = (table: SnapshotTable) => {
  const primary = table.columns
    .filter((column) => column.primary)
    .sort((a, b) => a.primary - b.primary);
  return (primary.length ? primary : table.columns)
    .map((column) => archiveQuote(column.name))
    .join(',');
};
const rowData = (table: SnapshotTable) =>
  `json_array(${table.columns
    .map((column) => {
      const name = archiveQuote(column.name);
      return column.type === 'TEXT'
        ? `json(CASE WHEN ${name} IS NULL THEN NULL ELSE json_array('text',length(CAST(${name} AS BLOB))) END)`
        : name;
    })
    .join(',')})`;
const value = (index: number, column: SnapshotColumn) =>
  column.type === 'INTEGER'
    ? `json_extract(r.data,'$[${index}]')`
    : `CASE WHEN json_type(r.data,'$[${index}]')='null' THEN NULL ELSE CAST(coalesce((SELECT group_concat(data,'') FROM (SELECT data FROM __brew_archive_cells WHERE job_id=r.job_id AND table_name=r.table_name AND position=r.position AND column_position=${index} ORDER BY part)),X'') AS TEXT) END`;

/** Durable coherent D1 snapshots. Original text bytes never pass through a JSON storage cell. */
export class CloudflareArchiveSnapshots {
  private cachedLayout?: Promise<SnapshotLayout>;
  constructor(
    readonly storage: CloudflareStorage,
    private readonly now = Date.now,
  ) {}
  layout() {
    return (this.cachedLayout ??= (async () => {
      const tables = (
        await this.storage.all<{ name: string; sql: string }>(
          "SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name",
        )
      ).filter(
        ({ name }) =>
          /^[a-z][a-z0-9_]*$/.test(name) &&
          name !== 'd1_migrations' &&
          name !== 'articles_fts' &&
          !name.startsWith('articles_fts_') &&
          !name.startsWith('sqlite_') &&
          !archiveControlTables.has(name),
      );
      const columns = await this.storage.batch<{
        name: string;
        type: string;
        notnull: number;
        pk: number;
        hidden: number;
      }>(
        tables.map((table) =>
          this.storage.statement(`PRAGMA table_xinfo(${archiveQuote(table.name)})`),
        ),
      );
      return {
        version: 1,
        tables: tables.map((table, index) => ({
          name: table.name,
          autoincrement: /\bAUTOINCREMENT\b/i.test(table.sql),
          columns: columns[index]!.results.filter((column) => column.hidden === 0).map((column) => {
            const type = column.type.toUpperCase();
            if (!['INTEGER', 'TEXT'].includes(type))
              throw new Error('This database has an unsupported archive column.');
            return {
              name: column.name,
              type: type as SnapshotColumn['type'],
              nullable: !(column.notnull || column.pk),
              primary: column.pk,
            };
          }),
        })),
      } satisfies SnapshotLayout;
    })());
  }
  async capture(id: string) {
    key(id);
    const existing = await this.summary(id);
    if (existing) return existing;
    const { layout, stamp, expires, statements } = await this.capturePlan(id);
    try {
      await this.storage.batch(statements);
    } catch (error) {
      // A concurrent retry may have committed this exact nonce. Its rows are immutable.
      const committed = await this.summary(id);
      if (committed) return committed;
      throw error;
    }
    return {
      id,
      layout,
      createdAt: new Date(stamp).toISOString(),
      expiresAt: new Date(expires).toISOString(),
    };
  }
  /** Compose capture with a review or replacement in the caller's single D1 transaction. */
  async capturePlan(
    id: string,
    kind: 'export' | 'undo' = 'export',
    expires = this.now() + 3600000,
  ) {
    key(id);
    const layout = await this.layout(),
      stamp = this.now(),
      { epoch } = await this.storage.libraryScope.identity();
    const statements = [
      this.storage.statement(
        "INSERT INTO __brew_archive_jobs(id,kind,state,created_at,expires_at,epoch) VALUES(?,?,'uploading',?,?,?)",
        [id, kind, stamp, expires, epoch],
      ),
      ...this.captureRowsPlan(id, layout),
      this.storage.statement("UPDATE __brew_archive_jobs SET state='ready' WHERE id=?", [id]),
    ];
    return { layout, stamp, expires, statements };
  }
  captureRowsPlan(id: string, layout: SnapshotLayout) {
    key(id);
    const statements = [
      this.storage.statement('DELETE FROM __brew_archive_rows WHERE job_id=?', [id]),
      this.storage.statement(
        "INSERT INTO __brew_archive_rows(job_id,table_name,position,data) VALUES(?,'@layout',0,?)",
        [id, JSON.stringify([layout])],
      ),
    ];
    const names =
      layout.tables
        .filter((table) => table.autoincrement)
        .map((table) => `'${table.name}'`)
        .join(',') || "''";
    statements.push(
      this.storage.statement(
        `INSERT INTO __brew_archive_rows(job_id,table_name,position,data) SELECT ?,'@sequences',0,json_array(json(coalesce((SELECT json_group_array(json_array(name,seq)) FROM (SELECT name,seq FROM sqlite_sequence WHERE name IN (${names}) ORDER BY name)),'[]')))`,
        [id],
      ),
    );
    for (const table of layout.tables) {
      const from = archiveQuote(table.name),
        sorted = order(table);
      statements.push(
        this.storage.statement(
          `INSERT INTO __brew_archive_rows(job_id,table_name,position,data) SELECT ?,?,row_number() OVER(ORDER BY ${sorted})-1,${rowData(table)} FROM ${from}`,
          [id, table.name],
        ),
      );
      for (const [index, column] of table.columns.entries())
        if (column.type === 'TEXT') {
          const field = archiveQuote(column.name);
          statements.push(
            this.storage.statement(
              `WITH RECURSIVE pieces(part) AS (SELECT 0 UNION ALL SELECT part+1 FROM pieces WHERE (part+1)*${archiveCellBytes}<(SELECT coalesce(max(length(CAST(${field} AS BLOB))),0) FROM ${from})), original AS (SELECT row_number() OVER(ORDER BY ${sorted})-1 AS position,CAST(${field} AS BLOB) AS bytes FROM ${from}) INSERT INTO __brew_archive_cells(job_id,table_name,position,column_position,part,data) SELECT ?,?,original.position,?,pieces.part,substr(original.bytes,pieces.part*${archiveCellBytes}+1,${archiveCellBytes}) FROM original JOIN pieces ON pieces.part*${archiveCellBytes}<length(original.bytes)`,
              [id, table.name, index],
            ),
          );
        }
    }
    return statements;
  }
  private async summary(id: string) {
    const row = await this.storage.first<{
      kind: string;
      state: string;
      created_at: number;
      expires_at: number;
      data: string | null;
    }>(
      "SELECT j.kind,j.state,j.created_at,j.expires_at,r.data FROM __brew_archive_jobs j LEFT JOIN __brew_archive_rows r ON r.job_id=j.id AND r.table_name='@layout' AND r.position=0 WHERE j.id=?",
      [id],
    );
    if (!row) return null;
    if (row.expires_at < this.now())
      throw new ArchiveError(410, 'This archive snapshot expired. Export the library again.');
    if (row.kind !== 'export' || !['ready', 'complete'].includes(row.state) || !row.data)
      throw new ArchiveError(409, 'This snapshot is not ready. Check its saved result.');
    return {
      id,
      layout: JSON.parse(row.data)[0] as SnapshotLayout,
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
    };
  }
  private async available(id: string) {
    const job = await this.storage.first<{ kind: string; state: string; expires_at: number }>(
      "SELECT kind,state,expires_at FROM __brew_archive_jobs WHERE id=? AND kind IN ('export','import','undo')",
      [key(id)],
    );
    const recovery = job?.kind === 'undo' && ['complete', 'undone'].includes(job.state);
    if (
      !job ||
      !['ready', 'complete', 'undone'].includes(job.state) ||
      job.expires_at + (recovery ? 86400000 : 0) < this.now()
    )
      throw new ArchiveError(
        410,
        'This archive snapshot expired. Export or review the library again.',
      );
  }
  async rows(id: string, table: string, after = -1, limit = 64) {
    await this.available(id);
    const layout = await this.layout();
    if (
      !layout.tables.some((entry) => entry.name === table) ||
      !Number.isSafeInteger(after) ||
      after < -1 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 64
    )
      throw new ArchiveError(400, 'Choose a valid archive page.');
    return this.storage.all<{ position: number; data: string }>(
      'SELECT position,data FROM __brew_archive_rows WHERE job_id=? AND table_name=? AND position>? ORDER BY position LIMIT ?',
      [id, table, after, limit],
    );
  }
  async cells(id: string, table: string, position: number, column: number, after = -1) {
    await this.available(id);
    const layout = await this.layout();
    if (
      !layout.tables.find((entry) => entry.name === table)?.columns[column] ||
      !Number.isSafeInteger(position) ||
      position < 0 ||
      !Number.isSafeInteger(after) ||
      after < -1
    )
      throw new ArchiveError(400, 'Choose a valid archive cell page.');
    return this.storage.all<{ part: number; hex: string }>(
      'SELECT part,hex(data) AS hex FROM __brew_archive_cells WHERE job_id=? AND table_name=? AND position=? AND column_position=? AND part>? ORDER BY part LIMIT 8',
      [id, table, position, column, after],
    );
  }
  async sequences(id: string) {
    await this.available(id);
    const row = await this.storage.first<{ data: string }>(
      "SELECT data FROM __brew_archive_rows WHERE job_id=? AND table_name='@sequences' AND position=0",
      [id],
    );
    if (!row) throw new ArchiveError(409, 'This archive snapshot is incomplete.');
    return JSON.parse(row.data)[0] as Array<[string, number]>;
  }
  async cellPage(
    id: string,
    table: string,
    first: number,
    last: number,
    after: number[] = [-1, -1, -1],
  ) {
    await this.available(id);
    if (
      !(await this.layout()).tables.some((entry) => entry.name === table) ||
      !Number.isSafeInteger(first) ||
      first < 0 ||
      !Number.isSafeInteger(last) ||
      last < first ||
      last - first >= 64 ||
      !Array.isArray(after) ||
      after.length !== 3 ||
      after.some((value) => !Number.isSafeInteger(value) || value < -1)
    )
      throw new ArchiveError(400, 'Choose a valid archive cell page.');
    return this.storage.all<{ position: number; column: number; part: number; hex: string }>(
      `WITH bounded AS (SELECT position,column_position,part,data FROM __brew_archive_cells WHERE job_id=? AND table_name=? AND position BETWEEN ? AND ? AND (position,column_position,part)>(?,?,?) ORDER BY position,column_position,part LIMIT 512), sized AS (SELECT *,sum(length(data)) OVER(ORDER BY position,column_position,part) AS bytes FROM bounded) SELECT position,column_position AS "column",part,hex(data) AS hex FROM sized WHERE bytes<=${archiveCellBytes * 8} ORDER BY position,column_position,part`,
      [id, table, first, last, ...after],
    );
  }
  /** Lower-level admission primitive; a product caller must supply review and durable Undo. */
  async restore(id: string) {
    await this.available(id);
    const layout = await this.layout();
    const saved = await this.storage.first<{ data: string }>(
      "SELECT data FROM __brew_archive_rows WHERE job_id=? AND table_name='@layout' AND position=0",
      [id],
    );
    if (!saved || JSON.stringify(JSON.parse(saved.data)[0]) !== JSON.stringify(layout))
      throw new ArchiveError(409, 'The snapshot schema does not match this Brew version.');
    const statements = [
      this.storage.statement(
        failUnless(
          "EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND state='ready' AND expires_at>=?)",
          'brew_archive_not_ready',
        ),
        [id, this.now()],
      ),
      ...this.restorePlan(id, layout),
      ...this.rotatePlan(),
      this.storage.statement(
        "UPDATE __brew_archive_jobs SET state='complete',epoch=(SELECT epoch FROM __brew_library_identity WHERE id=1) WHERE id=?",
        [id],
      ),
    ];
    await this.storage.batch(statements);
  }
  restorePlan(id: string, layout: SnapshotLayout) {
    key(id);
    const statements = [
      this.storage.statement('PRAGMA defer_foreign_keys=ON'),
      ...this.validatePlan(id, layout),
    ];
    for (const table of layout.tables)
      statements.push(this.storage.statement(`DELETE FROM ${archiveQuote(table.name)}`));
    for (const table of layout.tables)
      statements.push(
        this.storage.statement(
          `INSERT INTO ${archiveQuote(table.name)}(${table.columns.map((column) => archiveQuote(column.name)).join(',')}) SELECT ${table.columns.map((column, index) => value(index, column)).join(',')} FROM __brew_archive_rows r WHERE r.job_id=? AND r.table_name=? ORDER BY r.position`,
          [id, table.name],
        ),
      );
    statements.push(
      this.storage.statement(
        `DELETE FROM sqlite_sequence WHERE name IN (${
          layout.tables
            .filter((table) => table.autoincrement)
            .map((table) => `'${table.name}'`)
            .join(',') || "''"
        })`,
      ),
      this.storage.statement(
        "INSERT INTO sqlite_sequence(name,seq) SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM __brew_archive_rows r,json_each(r.data,'$[0]') WHERE r.job_id=? AND r.table_name='@sequences' AND r.position=0",
        [id],
      ),
      this.storage.statement(
        failUnless(
          'NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)',
          'brew_archive_foreign_keys',
        ),
      ),
    );
    return statements;
  }
  validatePlan(id: string, layout: SnapshotLayout) {
    const statements = [];
    for (const table of layout.tables) {
      const checks = table.columns.map((column, index) => {
        const path = `'$[${index}]'`;
        const scalar =
          column.type === 'INTEGER'
            ? `(json_type(r.data,${path})='integer' AND abs(json_extract(r.data,${path}))<=9007199254740991)`
            : `(json_type(r.data,${path})='array' AND json_array_length(r.data,${path})=2 AND json_extract(r.data,'$[${index}][0]')='text' AND json_type(r.data,'$[${index}][1]')='integer' AND json_extract(r.data,'$[${index}][1]')>=0 AND coalesce((SELECT sum(length(data)) FROM __brew_archive_cells WHERE job_id=r.job_id AND table_name=r.table_name AND position=r.position AND column_position=${index}),0)=json_extract(r.data,'$[${index}][1]') AND NOT EXISTS(SELECT 1 FROM __brew_archive_cells WHERE job_id=r.job_id AND table_name=r.table_name AND position=r.position AND column_position=${index} AND (part*${archiveCellBytes}>=json_extract(r.data,'$[${index}][1]') OR length(data)<>min(${archiveCellBytes},json_extract(r.data,'$[${index}][1]')-part*${archiveCellBytes}))))`;
        return column.nullable ? `(json_type(r.data,${path})='null' OR ${scalar})` : scalar;
      });
      statements.push(
        this.storage.statement(
          failUnless(
            `NOT EXISTS(SELECT 1 FROM __brew_archive_rows r WHERE job_id=? AND table_name=? AND NOT coalesce(json_array_length(r.data)=${table.columns.length} AND ${checks.join(' AND ')},0))`,
            'brew_archive_invalid_rows',
          ),
          [id, table.name],
        ),
      );
      const columns =
        table.columns
          .map((column, index) =>
            column.type === 'TEXT'
              ? `(c.column_position=${index} AND json_type(r.data,'$[${index}]')='array')`
              : '',
          )
          .filter(Boolean)
          .join(' OR ') || '0';
      statements.push(
        this.storage.statement(
          failUnless(
            `NOT EXISTS(SELECT 1 FROM __brew_archive_cells c JOIN __brew_archive_rows r USING(job_id,table_name,position) WHERE c.job_id=? AND c.table_name=? AND NOT (${columns}))`,
            'brew_archive_invalid_cells',
          ),
          [id, table.name],
        ),
      );
    }
    statements.push(
      this.storage.statement(
        failUnless(
          `NOT EXISTS(SELECT 1 FROM __brew_archive_cells WHERE job_id=? AND table_name NOT IN (${layout.tables.map((table) => `'${table.name}'`).join(',')}))`,
          'brew_archive_invalid_cells',
        ),
        [id],
      ),
    );
    return statements;
  }
  rotatePlan() {
    return [
      this.storage.statement(
        'UPDATE __brew_library_identity SET epoch=lower(hex(randomblob(16))) WHERE id=1',
      ),
      this.storage.statement(
        'INSERT INTO __brew_archive_check(id,expected_epoch) SELECT id,epoch FROM __brew_library_identity WHERE id=1 ON CONFLICT(id) DO UPDATE SET expected_epoch=excluded.expected_epoch',
      ),
    ];
  }
  /** Exact current-state comparison, including NUL-containing originals and sequence history. */
  liveChecks(id: string, layout: SnapshotLayout) {
    key(id);
    const checks = layout.tables.map((table) => {
      const live = `SELECT row_number() OVER(ORDER BY ${order(table)})-1 AS position,${rowData(table)} AS data FROM ${archiveQuote(table.name)}`;
      const saved = `SELECT position,data FROM __brew_archive_rows WHERE job_id='${id}' AND table_name='${table.name}'`;
      const bytes = table.columns.flatMap((column, index) =>
        column.type === 'TEXT'
          ? [
              `NOT EXISTS(SELECT 1 FROM (SELECT row_number() OVER(ORDER BY ${order(table)})-1 AS position,CAST(${archiveQuote(column.name)} AS BLOB) AS bytes FROM ${archiveQuote(table.name)}) o CROSS JOIN __brew_archive_rows r WHERE r.job_id='${id}' AND r.table_name='${table.name}' AND r.position=o.position AND o.bytes IS NOT CAST(${value(index, column)} AS BLOB))`,
            ]
          : [],
      );
      return `NOT EXISTS(${live} EXCEPT ${saved}) AND NOT EXISTS(${saved} EXCEPT ${live})${bytes.map((check) => ` AND ${check}`).join('')}`;
    });
    const names =
      layout.tables
        .filter((table) => table.autoincrement)
        .map((table) => `'${table.name}'`)
        .join(',') || "''";
    checks.push(
      `(SELECT data FROM __brew_archive_rows WHERE job_id='${id}' AND table_name='@sequences' AND position=0)=json_array(json(coalesce((SELECT json_group_array(json_array(name,seq)) FROM (SELECT name,seq FROM sqlite_sequence WHERE name IN (${names}) ORDER BY name)),'[]')))`,
    );
    return checks;
  }
}
