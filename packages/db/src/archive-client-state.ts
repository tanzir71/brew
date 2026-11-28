import { ArchiveError } from '../../core/src/archive.js';
import {
  clientStateMaxBytes,
  consumeClientState,
  finishClientState,
  newClientStateStream,
  type ClientStateStream,
  type ClientStateMetadata,
  type ClientStateSnapshot,
} from '../../core/src/archive-client-state.js';
import { archiveCellBytes } from '../../core/src/archive-transfer.js';
import type { ArchiveSql } from './archive-sql.js';

export interface ClientStateStatement {
  sql: string;
  values: unknown[];
}
/** batch must execute all statements in one transaction; no transaction spans an await. */
export interface ClientStateSql {
  all<T>(sql: string, values?: unknown[]): T[] | Promise<T[]>;
  batch(statements: ClientStateStatement[]): void | Promise<void>;
}
export const clientStateSql = (sql: ArchiveSql): ClientStateSql => ({
  all: (query, values) => sql.all(query, values),
  batch: (statements) =>
    sql.transaction(() => {
      for (const statement of statements) sql.run(statement.sql, statement.values);
    }),
});
export type {
  ClientStateMetadata,
  ClientStateSnapshot,
} from '../../core/src/archive-client-state.js';
interface Manifest extends ClientStateMetadata {
  format: 'brew-client-state';
  version: 1;
  stream: ClientStateStream;
}
interface Job {
  id: string;
  kind: string;
  state: string;
  epoch: string;
  expires_at: number;
  manifest_json: string;
}
const table = '@client-state';
const invalid = (message = 'Choose valid browser-data transfer pieces.'): never => {
  throw new ArchiveError(400, message);
};
const key = (value: string) => {
  if (!/^[a-f0-9]{32}$/.test(value)) return invalid('Choose a valid browser-data snapshot.');
  return value;
};
function metadata(value: ClientStateMetadata): ClientStateMetadata {
  if (
    !value ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 26 ||
    value.bytes > clientStateMaxBytes ||
    !Number.isSafeInteger(value.entries) ||
    value.entries < 0 ||
    value.entries > value.bytes ||
    typeof value.recovery !== 'boolean'
  )
    return invalid('Choose valid browser-data snapshot metadata.');
  return { bytes: value.bytes, entries: value.entries, recovery: value.recovery };
}
const guard = (condition: string, values: unknown[] = []): ClientStateStatement => ({
  sql: `SELECT json_extract('[]',CASE WHEN (${condition}) THEN '$' ELSE 'brew_client_state_conflict' END)`,
  values,
});
const statement = (sql: string, values: unknown[] = []): ClientStateStatement => ({ sql, values });
const sameMetadata = (a: ClientStateMetadata, b: ClientStateMetadata) =>
  a.bytes === b.bytes && a.entries === b.entries && a.recovery === b.recovery;
const admissionError = (error: unknown) =>
  error instanceof Error && error.message.includes('brew_client_state_conflict')
    ? new ArchiveError(
        409,
        'This browser-data upload changed or belongs to a different library. Start the transfer again.',
      )
    : error;
function manifest(job: Job): Manifest {
  let value: Manifest;
  try {
    value = JSON.parse(job.manifest_json) as Manifest;
    metadata(value);
    if (value.format !== 'brew-client-state' || value.version !== 1 || !value.stream)
      throw new Error('Invalid snapshot.');
  } catch {
    throw new ArchiveError(409, 'This request belongs to a different archive operation.');
  }
  return value;
}

/** Immutable, bounded client-state staging shared by native SQLite, WASM SQLite and D1. */
export class ArchiveClientStateStore {
  constructor(
    private readonly sql: ClientStateSql,
    private readonly now = Date.now,
  ) {}
  private async find(id: string) {
    return (await this.sql.all<Job>('SELECT * FROM __brew_archive_jobs WHERE id=?', [key(id)]))[0];
  }
  private checked(job: Job | undefined): Job {
    if (!job || job.kind !== 'export')
      throw new ArchiveError(404, 'This browser-data snapshot is no longer available.');
    manifest(job);
    if (job.expires_at <= this.now())
      throw new ArchiveError(410, 'This browser-data snapshot expired. Start the transfer again.');
    return job;
  }
  private describe(job: Job): ClientStateSnapshot {
    const value = manifest(job);
    return {
      ...metadata(value),
      id: job.id,
      ready: job.state === 'ready',
      nextPart: Math.ceil(value.stream.bytes / archiveCellBytes),
      expiresAt: new Date(job.expires_at).toISOString(),
    };
  }
  async begin(id: string, input: ClientStateMetadata): Promise<ClientStateSnapshot> {
    key(id);
    if (
      input.expectedEpoch !== undefined &&
      (typeof input.expectedEpoch !== 'string' || !/^[a-f0-9]{32}$/.test(input.expectedEpoch))
    )
      return invalid('Use a valid library identity for browser-data capture.');
    const expected = metadata(input);
    const recover = (job: Job) => {
      this.checked(job);
      if (input.expectedEpoch !== undefined && job.epoch !== input.expectedEpoch)
        throw new ArchiveError(
          409,
          'The library changed. Reload Brew before capturing browser data.',
        );
      if (!sameMetadata(manifest(job), expected))
        throw new ArchiveError(409, 'Use the same browser-data request to recover this upload.');
      return this.describe(job);
    };
    const existing = await this.find(id);
    if (existing) return recover(existing);
    const identity = (
      await this.sql.all<{ epoch: string }>('SELECT epoch FROM __brew_library_identity WHERE id=1')
    )[0];
    if (!identity) throw new ArchiveError(409, 'Reopen Brew before transferring browser data.');
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== identity.epoch)
      throw new ArchiveError(
        409,
        'The library changed. Reload Brew before capturing browser data.',
      );
    const stamp = this.now(),
      expires = stamp + 86_400_000,
      value: Manifest = {
        format: 'brew-client-state',
        version: 1,
        ...expected,
        stream: newClientStateStream(expected.recovery),
      };
    const serialized = JSON.stringify(value);
    try {
      await this.sql.batch([
        guard('EXISTS(SELECT 1 FROM __brew_library_identity WHERE id=1 AND epoch=?)', [
          identity.epoch,
        ]),
        statement(
          "INSERT INTO __brew_archive_jobs(id,kind,state,created_at,expires_at,epoch,manifest_json,counts_json) VALUES(?,'export','uploading',?,?,?,?,'{}')",
          [id, stamp, expires, identity.epoch, serialized],
        ),
        statement(
          'INSERT INTO __brew_archive_rows(job_id,table_name,position,data) VALUES(?,?,0,?)',
          [id, table, JSON.stringify([expected.bytes, expected.entries])],
        ),
      ]);
    } catch (error) {
      const saved = await this.find(id);
      if (saved) return recover(saved);
      throw admissionError(error);
    }
    return this.describe({
      id,
      kind: 'export',
      state: 'uploading',
      epoch: identity.epoch,
      expires_at: expires,
      manifest_json: serialized,
    });
  }
  async status(id: string) {
    return this.describe(this.checked(await this.find(id)));
  }
  private pieces(id: string, start: number, limit: number) {
    return this.sql.all<{ part: number; hex: string }>(
      'SELECT part,lower(hex(data)) AS hex FROM __brew_archive_cells WHERE job_id=? AND table_name=? AND position=0 AND column_position=0 AND part>=? ORDER BY part LIMIT ?',
      [id, table, start, limit],
    );
  }
  async put(id: string, start: number, pieces: string[]): Promise<ClientStateSnapshot> {
    return this.putAttempt(id, start, pieces, 0);
  }
  private async putAttempt(
    id: string,
    start: number,
    pieces: string[],
    attempt: number,
  ): Promise<ClientStateSnapshot> {
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Array.isArray(pieces) ||
      !pieces.length ||
      pieces.length > 8 ||
      pieces.some(
        (hex) =>
          typeof hex !== 'string' ||
          !hex.length ||
          hex.length > archiveCellBytes * 2 ||
          hex.length % 2 !== 0 ||
          !/^[a-f0-9]+$/.test(hex),
      )
    )
      return invalid();
    const job = this.checked(await this.find(id)),
      value = manifest(job),
      current = this.describe(job);
    const chunks = pieces.map((hex, offset) => {
      const length = Math.min(archiveCellBytes, value.bytes - (start + offset) * archiveCellBytes);
      if (length <= 0 || hex.length !== length * 2) return invalid();
      const bytes = new Uint8Array(length);
      for (let index = 0; index < length; index++)
        bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
      return bytes;
    });
    if (start < current.nextPart) {
      const saved = await this.pieces(id, start, pieces.length);
      if (
        start + pieces.length > current.nextPart ||
        saved.length !== pieces.length ||
        saved.some((part, offset) => part.part !== start + offset || part.hex !== pieces[offset])
      )
        throw new ArchiveError(409, 'These browser-data pieces differ from the saved upload.');
      return current;
    }
    if (start !== current.nextPart || job.state !== 'uploading')
      throw new ArchiveError(409, 'Continue with the next browser-data upload piece.');
    let stream = value.stream;
    try {
      for (const chunk of chunks) stream = consumeClientState(stream, chunk);
      if (stream.bytes === value.bytes) finishClientState(stream, value);
    } catch (error) {
      throw new ArchiveError(400, error instanceof Error ? error.message : 'Invalid browser data.');
    }
    const serialized = JSON.stringify({ ...value, stream }),
      state = stream.bytes === value.bytes ? 'ready' : 'uploading';
    try {
      await this.sql.batch([
        guard(
          "EXISTS(SELECT 1 FROM __brew_archive_jobs j CROSS JOIN __brew_library_identity i WHERE j.id=? AND j.state='uploading' AND j.manifest_json=? AND j.expires_at>? AND i.id=1 AND i.epoch=j.epoch)",
          [id, job.manifest_json, this.now()],
        ),
        ...chunks.map((chunk, offset) =>
          statement(
            'INSERT INTO __brew_archive_cells(job_id,table_name,position,column_position,part,data) VALUES(?,?,0,0,?,?)',
            [id, table, start + offset, chunk],
          ),
        ),
        statement('UPDATE __brew_archive_jobs SET state=?,manifest_json=? WHERE id=?', [
          state,
          serialized,
          id,
        ]),
      ]);
    } catch (error) {
      const saved = await this.find(id);
      if (saved && saved.manifest_json !== job.manifest_json && attempt < 2)
        return this.putAttempt(id, start, pieces, attempt + 1);
      throw admissionError(error);
    }
    return this.describe({ ...job, state, manifest_json: serialized });
  }
  async page(id: string, start = 0, limit = 8) {
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 8
    )
      return invalid();
    const job = this.checked(await this.find(id)),
      snapshot = this.describe(job);
    if (!snapshot.ready)
      throw new ArchiveError(409, 'Finish uploading this browser-data snapshot before using it.');
    if (start > snapshot.nextPart) return invalid();
    const pieces = await this.pieces(id, start, limit);
    if (
      pieces.length !== Math.min(limit, snapshot.nextPart - start) ||
      pieces.some(
        (piece, offset) =>
          piece.part !== start + offset ||
          piece.hex.length !==
            Math.min(archiveCellBytes, snapshot.bytes - piece.part * archiveCellBytes) * 2,
      )
    )
      throw new ArchiveError(409, 'The saved browser-data snapshot is incomplete.');
    return { ...snapshot, pieces };
  }
}
