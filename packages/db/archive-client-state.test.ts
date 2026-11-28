import { beforeAll, expect, it } from 'vitest';
import init, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../targets/node/src/db/database.js';
import { nativeArchiveSql } from '../../targets/node/src/ports/archive.js';
import { migrateSqlite } from './src/migrate.js';
import { wasmArchiveSql } from './src/wasm-archive.js';
import { ArchiveClientStateStore, clientStateSql } from './src/archive-client-state.js';
import {
  encodeClientState,
  decodeClientState,
  stageClientState,
  readClientState,
} from '../core/src/archive-client-state.js';
import { archiveCellBytes } from '../core/src/archive-transfer.js';
import { captureArchiveRows, type ArchiveSql } from './src/archive-sql.js';
import { sameClientState } from './src/archive-client-binding.js';
import type { ArchiveClientState } from '../core/src/archive-client-state.js';

let sqlite3: Sqlite3Static;
const directory = fileURLToPath(new URL('./migrations/', import.meta.url));
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(directory + '/' + name, 'utf8') }));
beforeAll(async () => {
  sqlite3 = await init();
});
const id = () => randomBytes(16).toString('hex');
function fixture(kind: 'native' | 'wasm') {
  let sql: ArchiveSql, close: () => void;
  if (kind === 'native') {
    const database = openDatabase(':memory:');
    sql = nativeArchiveSql(database.sqlite);
    close = () => database.close();
  } else {
    const database = new sqlite3.oo1.DB(':memory:');
    sql = wasmArchiveSql(database);
    close = () => database.close();
    migrateSqlite(
      {
        ...sql,
        exec: (query) => {
          database.exec(query);
        },
      },
      migrations,
      'UTC',
    );
  }
  let stamp = Date.now();
  return {
    sql,
    store: () => new ArchiveClientStateStore(clientStateSql(sql), () => stamp),
    advance: (amount: number) => {
      stamp += amount;
    },
    close,
  };
}
function pieces(bytes: Uint8Array) {
  const result: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += archiveCellBytes)
    result.push(Buffer.from(bytes.subarray(offset, offset + archiveCellBytes)).toString('hex'));
  return result;
}
for (const kind of ['native', 'wasm'] as const) {
  it(`${kind}: compares exact Undo local projections across empty, split-suffix and multi-piece snapshots`, async () => {
    const f = fixture(kind);
    try {
      for (const length of [0, 32768, 32769, 32770, 65538]) {
        const local: ArchiveClientState = {
          version: 1,
          entries: length ? [['local', 'brew:saved-searches', '']] : [],
        };
        if (length) local.entries[0]![2] = 'x'.repeat(length - encodeClientState(local).length);
        const full: ArchiveClientState = {
          version: 1,
          entries: [...local.entries, ['session', 'brew:saved-search-undo', 'original\0λ\ud800']],
        };
        const portable = await stageClientState(f.store(), id(), local, true);
        const source = await stageClientState(f.store(), id(), full, true);
        expect(sameClientState(f.sql, portable, source)).toBe(false);
        expect(sameClientState(f.sql, portable, source, true)).toBe(true);
        expect(sameClientState(f.sql, source, portable, true)).toBe(false);
        const foreign = await stageClientState(
          f.store(),
          id(),
          {
            version: 1,
            entries: [...local.entries, ['session', 'brew:saved-search-undo', 'foreign']],
          },
          true,
        );
        expect(sameClientState(f.sql, foreign, source, true)).toBe(false);
        if (length) {
          const changed = await stageClientState(
            f.store(),
            id(),
            {
              version: 1,
              entries: [['local', 'brew:saved-searches', 'y' + local.entries[0]![2].slice(1)]],
            },
            true,
          );
          expect(sameClientState(f.sql, changed, source, true)).toBe(false);
          const empty = await stageClientState(f.store(), id(), { version: 1, entries: [] }, true);
          expect(sameClientState(f.sql, empty, source, true)).toBe(false);
        }
        f.sql.run('DELETE FROM __brew_archive_cells WHERE job_id=? AND part=0', [portable]);
        expect(sameClientState(f.sql, portable, source, true)).toBe(false);
      }
    } finally {
      f.close();
    }
  });
  it(`${kind}: resumes a partially uploaded batch and verifies every existing prefix on retry`, async () => {
    const f = fixture(kind);
    try {
      const state = {
        version: 1 as const,
        entries: [['local', 'brew:saved-searches', 'x'.repeat(300000)]] as [
          'local',
          string,
          string,
        ][],
      };
      const bytes = encodeClientState(state),
        nonce = id(),
        chunks = pieces(bytes);
      await expect(
        f.store().begin(nonce, {
          bytes: bytes.length,
          entries: 1,
          recovery: false,
          expectedEpoch: '0'.repeat(32),
        }),
      ).rejects.toMatchObject({ status: 409 });
      await f.store().begin(nonce, { bytes: bytes.length, entries: 1, recovery: false });
      await f.store().put(nonce, 0, chunks.slice(0, 3));
      await stageClientState(f.store(), nonce, state);
      expect(await readClientState(f.store(), nonce)).toEqual(state);
      const changed = {
        version: 1 as const,
        entries: [['local', 'brew:saved-searches', 'y' + 'x'.repeat(299999)]] as [
          'local',
          string,
          string,
        ][],
      };
      await expect(stageClientState(f.store(), nonce, changed)).rejects.toMatchObject({
        status: 409,
      });
      expect(await readClientState(f.store(), nonce)).toEqual(state);
    } finally {
      f.close();
    }
  });
  it(`${kind}: stores full strings in bounded pieces, reopens progress, recovers retries and leaves personal data unchanged`, async () => {
    const f = fixture(kind);
    try {
      const state = {
        version: 1 as const,
        entries: [
          [
            'local',
            'brew:saved-searches',
            JSON.stringify([{ id: '東京', name: 'Full search', query: 'a\0λ😀\\"'.repeat(40000) }]),
          ],
        ] as ['local', string, string][],
      };
      const bytes = encodeClientState(state),
        chunks = pieces(bytes),
        nonce = id();
      const before = captureArchiveRows(f.sql, f.sql);
      const input = { bytes: bytes.length, entries: 1, recovery: false };
      expect(await f.store().begin(nonce, input)).toMatchObject({ ready: false, nextPart: 0 });
      const partial = await f.store().put(nonce, 0, chunks.slice(0, 8));
      expect(partial).toMatchObject({ ready: false, nextPart: 8 });
      expect(await f.store().put(nonce, 0, chunks.slice(0, 8))).toEqual(partial);
      expect(await f.store().begin(nonce, input)).toEqual(partial);
      await expect(f.store().page(nonce)).rejects.toMatchObject({ status: 409 });
      for (let start = 8; start < chunks.length; start += 8)
        await f.store().put(nonce, start, chunks.slice(start, start + 8));
      expect(await f.store().status(nonce)).toMatchObject({ ready: true, nextPart: chunks.length });
      const actual: string[] = [];
      for (let start = 0; start < chunks.length; start += 8) {
        const page = await f.store().page(nonce, start);
        expect(page.pieces.length).toBeLessThanOrEqual(8);
        actual.push(...page.pieces.map((piece) => piece.hex));
      }
      expect(decodeClientState(Buffer.from(actual.join(''), 'hex'))).toEqual(state);
      expect(captureArchiveRows(f.sql, f.sql)).toEqual(before);
      expect(
        f.sql.all<{ max: number }>('SELECT max(length(data)) AS max FROM __brew_archive_cells')[0]
          ?.max,
      ).toBe(archiveCellBytes);
      expect(
        f.sql.all<{ size: number }>(
          'SELECT length(manifest_json) AS size FROM __brew_archive_jobs WHERE id=?',
          [nonce],
        )[0]!.size,
      ).toBeLessThan(2048);
    } finally {
      f.close();
    }
  });
  it(`${kind}: rejects changed retries, missing/out-of-order parts, bad metadata, private keys, truncation and expired snapshots`, async () => {
    const f = fixture(kind);
    try {
      const bytes = encodeClientState({ version: 1, entries: [['local', 'brew:theme', 'dark']] }),
        nonce = id(),
        chunks = pieces(bytes);
      await f.store().begin(nonce, { bytes: bytes.length, entries: 1, recovery: false });
      await expect(f.store().put(nonce, 1, chunks)).rejects.toMatchObject({ status: 400 });
      await expect(f.store().put(nonce, 0, [chunks[0]!.slice(2)])).rejects.toMatchObject({
        status: 400,
      });
      await expect(f.store().put(nonce, 0, ['zz'])).rejects.toMatchObject({ status: 400 });
      await f.store().put(nonce, 0, chunks);
      await expect(
        f.store().put(nonce, 0, [chunks[0]!.replace('6461726b', '6c696768')]),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        f.store().begin(nonce, { bytes: bytes.length, entries: 0, recovery: false }),
      ).rejects.toMatchObject({ status: 409 });
      for (const wire of [
        '{"version":1,"entries":[["local","cookie","secret"]]}',
        '{"version":1,"entries":[["local","brew:theme","dark"]]',
      ]) {
        const data = new TextEncoder().encode(wire),
          bad = id();
        await f.store().begin(bad, { bytes: data.length, entries: 1, recovery: false });
        await expect(f.store().put(bad, 0, pieces(data))).rejects.toMatchObject({ status: 400 });
        expect(await f.store().status(bad)).toMatchObject({ ready: false, nextPart: 0 });
        expect(f.sql.all('SELECT 1 FROM __brew_archive_cells WHERE job_id=?', [bad])).toEqual([]);
      }
      f.advance(86_400_000);
      await expect(f.store().page(nonce)).rejects.toMatchObject({ status: 410 });
      await expect(f.store().put(nonce, 0, chunks)).rejects.toMatchObject({ status: 410 });
    } finally {
      f.close();
    }
  });
  it(`${kind}: rolls bytes and progress back together after a late failure and fences old-library uploads`, async () => {
    const f = fixture(kind);
    try {
      const bytes = encodeClientState({
          version: 1,
          entries: [['local', 'brew:saved-searches', 'x'.repeat(100000)]],
        }),
        nonce = id(),
        chunks = pieces(bytes);
      await f.store().begin(nonce, { bytes: bytes.length, entries: 1, recovery: false });
      f.sql.run(
        "CREATE TRIGGER reject_client_state BEFORE UPDATE ON __brew_archive_jobs BEGIN SELECT RAISE(ABORT,'late state failure'); END",
      );
      await expect(f.store().put(nonce, 0, chunks)).rejects.toThrow(/late state failure/);
      expect(await f.store().status(nonce)).toMatchObject({ ready: false, nextPart: 0 });
      expect(f.sql.all('SELECT 1 FROM __brew_archive_cells WHERE job_id=?', [nonce])).toEqual([]);
      f.sql.run('DROP TRIGGER reject_client_state');
      f.sql.run('UPDATE __brew_library_identity SET epoch=? WHERE id=1', [id()]);
      await expect(f.store().put(nonce, 0, chunks)).rejects.toThrow(/different library|Reopen/);
      if (kind === 'native')
        expect(() =>
          f.sql.all('SELECT 1 FROM __brew_archive_cells WHERE job_id=?', [nonce]),
        ).toThrow(/Reopen/);
      else
        expect(f.sql.all('SELECT 1 FROM __brew_archive_cells WHERE job_id=?', [nonce])).toEqual([]);
    } finally {
      f.close();
    }
  });
}
