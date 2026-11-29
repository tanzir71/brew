import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { readdir, readFile } from 'node:fs/promises';
import { unstable_splitSqlQuery } from 'wrangler';
import type { D1Database } from '@cloudflare/workers-types';
import { openDatabase } from '../node/src/db/database.js';
import { exportNodeArchive, inspectNodeArchive } from '../node/src/ports/archive.js';
import { CloudflareStorage } from './src/storage.js';
import type { ArchiveReceipt, ArchiveReview } from '../../packages/core/src/archive.js';
import type { ArchiveUpload } from '../../packages/core/src/archive-transfer.js';
import { archiveCellBytes } from '../../packages/core/src/archive-transfer.js';
import {
  encodeClientState,
  decodeClientState,
  stageClientState,
  readClientState,
  type ClientStatePort,
} from '../../packages/core/src/archive-client-state.js';
import type { ClientStateSnapshot } from '../../packages/db/src/archive-client-state.js';

let runtime: Miniflare, database: D1Database, stamp: number;
let incoming: Awaited<ReturnType<typeof inspectNodeArchive>>, upload: ArchiveUpload;
const id = () => crypto.randomUUID().replaceAll('-', '');
async function call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
  const response = await runtime.dispatchFetch('https://archive.test/', {
    method: 'POST',
    body: JSON.stringify({
      kind: method.startsWith('client.') ? method : 'journal.' + method,
      args,
      stamp,
    }),
  });
  const result = (await response.json()) as { value: T; error?: string; status?: number };
  if (!response.ok) throw Object.assign(new Error(result.error), { status: result.status });
  return result.value;
}
const stage = (key = id()) => call<{ id: string }>('stage', key, upload, incoming.rows);
const clientPort: ClientStatePort = {
  begin: (id, metadata) => call('client.begin', id, metadata),
  put: (id, start, pieces) => call('client.put', id, start, pieces),
  status: (id) => call('client.status', id),
  page: (id, start = 0, limit = 8) => call('client.page', id, start, limit),
};
beforeAll(async () => {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('./test/archive-worker.ts', import.meta.url))],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
  });
  runtime = new Miniflare({
    modules: true,
    script: bundled.outputFiles[0]!.text,
    compatibilityDate: '2026-07-01',
    d1Databases: ['DB'],
  });
  database = (await runtime.getD1Database('DB')) as unknown as D1Database;
  const directory = new URL('../../packages/db/migrations/', import.meta.url);
  for (const name of (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort())
    await database.batch(
      unstable_splitSqlQuery(await readFile(new URL(name, directory), 'utf8')).map((sql) =>
        database.prepare(sql),
      ),
    );
  await database.batch([
    database.prepare(
      'CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL UNIQUE)',
    ),
    database.prepare("INSERT INTO d1_migrations(name) VALUES('keep-migration.sql')"),
    database.prepare("UPDATE sqlite_sequence SET seq=1234 WHERE name='d1_migrations'"),
  ]);
  const native = openDatabase(':memory:');
  try {
    native.sqlite
      .prepare(
        "INSERT INTO feeds(id,url,title) VALUES(1,'https://incoming.test/feed','Incoming feed')",
      )
      .run();
    native.sqlite
      .prepare(
        "INSERT INTO articles(id,feed_id,guid,title,url,content_html,raw_html,published_at,hash,read_at,starred_at) VALUES(42,1,'incoming','Imported letter','https://incoming.test/letter',?,?,1000,'new',2000,3000)",
      )
      .run('<p>Private original</p>', 'Private\0λ😀' + '🫖'.repeat(17000));
    native.sqlite
      .prepare("INSERT INTO settings(key,value) VALUES('private-test','Imported')")
      .run();
    native.sqlite.prepare("UPDATE sqlite_sequence SET seq=9500 WHERE name='articles'").run();
    incoming = await inspectNodeArchive(
      await exportNodeArchive(native, {
        createdAt: '2026-11-28T00:00:00.000Z',
        preferences: { theme: 'dark' },
      }),
    );
    upload = {
      manifest: incoming.manifest,
      counts: Object.fromEntries(
        incoming.rows.tables.map((table) => [table.name, table.rows.length]),
      ),
      sequences: incoming.rows.sequences.map((row) => [row.name, row.seq]),
      preferences: { theme: 'light' },
    };
  } finally {
    native.close();
  }
}, 30000);
beforeEach(async () => {
  stamp = Date.now();
  await database.batch([
    database.prepare('DROP TRIGGER IF EXISTS reject_archive'),
    database.prepare('DELETE FROM __brew_archive_jobs'),
    database.prepare('DELETE FROM __brew_archive_check'),
    database.prepare('DELETE FROM feeds'),
    database.prepare('DELETE FROM settings'),
    database.prepare(
      'UPDATE __brew_library_identity SET epoch=lower(hex(randomblob(16))) WHERE id=1',
    ),
    database.prepare(
      "INSERT INTO feeds(id,url,title) VALUES(1,'https://before.test/feed','Previous feed')",
    ),
    database.prepare(
      "INSERT INTO articles(id,feed_id,guid,title,url,raw_html,published_at,hash) VALUES(42,1,'before','Previous letter','https://before.test/letter','Before raw',100,'old')",
    ),
    database.prepare("INSERT INTO settings(key,value) VALUES('private-test','Previous')"),
    database.prepare("UPDATE sqlite_sequence SET seq=20000 WHERE name='articles'"),
  ]);
});
afterAll(() => runtime.dispose());

function statePieces(bytes: Uint8Array) {
  const pieces: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += archiveCellBytes)
    pieces.push(Buffer.from(bytes.subarray(offset, offset + archiveCellBytes)).toString('hex'));
  return pieces;
}
it('admits full browser state larger than a D1 cell in bounded native batches and recovers concurrent retries without truncation', async () => {
  const state = {
    version: 1 as const,
    entries: [['local', 'brew:saved-searches', '"'.repeat(1100000) + '\0λ😀\ud800']] as [
      'local',
      string,
      string,
    ][],
  };
  const bytes = encodeClientState(state),
    pieces = statePieces(bytes),
    nonce = id();
  expect(bytes.length).toBeGreaterThan(2 * 1024 * 1024);
  const input = { bytes: bytes.length, entries: 1, recovery: false };
  const beginnings = await Promise.all([
    call('client.begin', nonce, input),
    call('client.begin', nonce, input),
  ]);
  expect(beginnings[0]).toEqual(beginnings[1]);
  const first = await Promise.all([
    call('client.put', nonce, 0, pieces.slice(0, 8)),
    call('client.put', nonce, 0, pieces.slice(0, 8)),
  ]);
  expect(first[0]).toEqual(first[1]);
  for (let start = 8; start < pieces.length; start += 8)
    await call('client.put', nonce, start, pieces.slice(start, start + 8));
  expect(await call('client.status', nonce)).toMatchObject({
    ready: true,
    nextPart: pieces.length,
  });
  const actual: string[] = [];
  for (let start = 0; start < pieces.length; start += 8) {
    const page = await call<ClientStateSnapshot & { pieces: { part: number; hex: string }[] }>(
      'client.page',
      nonce,
      start,
    );
    expect(page.pieces.length).toBeLessThanOrEqual(8);
    actual.push(...page.pieces.map((piece) => piece.hex));
  }
  expect(decodeClientState(Buffer.from(actual.join(''), 'hex'))).toEqual(state);
  expect(
    await database
      .prepare('SELECT max(length(data)) AS maximum FROM __brew_archive_cells WHERE job_id=?')
      .bind(nonce)
      .first(),
  ).toEqual({ maximum: archiveCellBytes });
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
  await expect(
    call('client.put', nonce, 0, [pieces[0]!.replace('5c22', '5c2f'), ...pieces.slice(1, 8)]),
  ).rejects.toMatchObject({ status: 409 });
});
it('rolls native D1 browser-state pieces and admission progress back together after late failure, rejects malformed state, and preserves completed recovery across rotation', async () => {
  const bytes = encodeClientState(
      { version: 1, entries: [['session', 'brew:saved-search-undo', '{"search":"undo"}']] },
      true,
    ),
    nonce = id();
  const pieces = statePieces(bytes);
  await call('client.begin', nonce, { bytes: bytes.length, entries: 1, recovery: true });
  await database
    .prepare(
      "CREATE TRIGGER reject_archive BEFORE UPDATE ON __brew_archive_jobs BEGIN SELECT RAISE(ABORT,'late state failure'); END",
    )
    .run();
  await expect(call('client.put', nonce, 0, pieces)).rejects.toThrow(/late state failure/);
  expect(
    await database
      .prepare('SELECT count(*) AS n FROM __brew_archive_cells WHERE job_id=?')
      .bind(nonce)
      .first(),
  ).toEqual({ n: 0 });
  expect(await call('client.status', nonce)).toMatchObject({ ready: false, nextPart: 0 });
  await database.prepare('DROP TRIGGER reject_archive').run();
  await call('client.put', nonce, 0, pieces);
  await database.prepare('UPDATE __brew_library_identity SET epoch=? WHERE id=1').bind(id()).run();
  const page = await call<{ pieces: { hex: string }[] }>('client.page', nonce);
  expect(decodeClientState(Buffer.from(page.pieces[0]!.hex, 'hex'), true).entries[0]![0]).toBe(
    'session',
  );
  for (const recovery of [false, true]) {
    const data = new TextEncoder().encode('{"version":1,"entries":[["local","cookie","secret"]]}'),
      bad = id();
    await call('client.begin', bad, { bytes: data.length, entries: 1, recovery });
    await expect(call('client.put', bad, 0, statePieces(data))).rejects.toMatchObject({
      status: 400,
    });
    expect(await call('client.status', bad)).toMatchObject({ ready: false, nextPart: 0 });
  }
  const old = id();
  await call('client.begin', old, { bytes: bytes.length, entries: 1, recovery: true });
  await database.prepare('UPDATE __brew_library_identity SET epoch=? WHERE id=1').bind(id()).run();
  await expect(call('client.put', old, 0, pieces)).rejects.toMatchObject({ status: 409 });
  stamp += 86_400_000;
  await expect(call('client.page', nonce)).rejects.toMatchObject({ status: 410 });
});

it('rejects format-two import until the complete client-state owner workflow is enabled', async () => {
  const nonce = id();
  await expect(
    call('begin', nonce, {
      ...upload,
      manifest: { ...upload.manifest, version: 2, clientState: { version: 1, entries: [] } },
    }),
  ).rejects.toMatchObject({ status: 501 });
  expect(await database.prepare('SELECT count(*) AS n FROM __brew_archive_jobs').first()).toEqual({
    n: 0,
  });
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
});

it('binds complete browser state in real D1, starts Undo only after acknowledgement and restores the before snapshot across namespace changes', async () => {
  const sourceState = {
    version: 1 as const,
    entries: [
      [
        'local',
        'brew:saved-searches',
        JSON.stringify([{ id: 'private', name: '検索', query: 'λ😀'.repeat(12000) }]),
      ],
      ['local', 'brew:theme', 'dark'],
    ] as ['local', string, string][],
  };
  const beforeState = {
    version: 1 as const,
    entries: [
      ['local', 'brew:theme', 'light'],
      ['session', 'brew:saved-search-undo', '{"search":"before"}'],
    ] as ['local' | 'session', string, string][],
  };
  const incomingRef = await stageClientState(clientPort, id(), sourceState),
    beforeRef = await stageClientState(clientPort, id(), beforeState, true),
    nonce = id();
  await call(
    'stage',
    nonce,
    {
      ...upload,
      manifest: { ...upload.manifest, version: 2 },
      clientProtocol: 1,
      clientState: incomingRef,
    },
    incoming.rows,
  );
  const review = await call<ArchiveReview>('review', nonce);
  expect(review.client?.incoming).toBe(incomingRef);
  const receipt = await call<ArchiveReceipt>('confirm', nonce, true, { before: beforeRef });
  expect(receipt.clientState).toMatchObject({ ref: incomingRef, pending: true });
  stamp += 120000;
  expect(await call('confirm', nonce, true, { before: beforeRef })).toEqual(receipt);
  const bad = await stageClientState(
    clientPort,
    id(),
    { version: 1, entries: [['local', 'brew:theme', 'no']] },
    true,
  );
  await expect(call('acknowledge', nonce, bad)).rejects.toMatchObject({ status: 409 });
  const applied = await stageClientState(clientPort, id(), sourceState, true);
  await database
    .prepare(
      "CREATE TRIGGER reject_archive BEFORE UPDATE OF expires_at ON __brew_archive_jobs WHEN NEW.kind='import' BEGIN SELECT RAISE(ABORT,'late acknowledgement failure'); END",
    )
    .run();
  await expect(call('acknowledge', nonce, applied)).rejects.toThrow(/late acknowledgement failure/);
  expect(await call('status', nonce)).toEqual(receipt);
  await database.prepare('DROP TRIGGER reject_archive').run();
  const ack = await call<ArchiveReceipt>('acknowledge', nonce, applied);
  expect(ack.clientState?.pending).toBe(false);
  expect(Date.parse(ack.expiresAt)).toBe(stamp + 30000);
  expect(await call('acknowledge', nonce, applied)).toEqual(ack);
  const newerSession = await stageClientState(
    clientPort,
    id(),
    {
      version: 1,
      entries: [
        ...sourceState.entries,
        ['session', 'brew:saved-search-undo', 'newer session edit'],
      ],
    },
    true,
  );
  await expect(call('undo', nonce, newerSession)).rejects.toMatchObject({ status: 409 });
  await expect(call('undo', nonce, bad)).rejects.toMatchObject({ status: 409 });
  await call('cancel', nonce, bad);
  await call('cancel', nonce, bad);
  await expect(call('undo', nonce, bad)).rejects.toMatchObject({ status: 409 });
  const undone = await call<ArchiveReceipt>('undo', nonce, applied);
  expect(undone.clientState).toMatchObject({ ref: beforeRef, pending: true });
  expect(await readClientState(clientPort, beforeRef, true)).toEqual(beforeState);
  expect(await call('previous', nonce)).toMatchObject({
    clientState: { ref: beforeRef, recovery: true },
  });
  const restored = await stageClientState(clientPort, id(), beforeState, true);
  const completed = await call<ArchiveReceipt>('acknowledge', nonce, restored);
  expect(completed.clientState?.pending).toBe(false);
  expect(Date.parse(completed.expiresAt)).toBe(stamp);
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
}, 15000);

it('native D1 acknowledges a portable Undo projection but rejects changed locals or a foreign session, including replay', async () => {
  const sourceState = {
    version: 1 as const,
    entries: [['local', 'brew:theme', 'dark']] as ['local', string, string][],
  };
  const beforeState = {
    version: 1 as const,
    entries: [
      ['local', 'brew:saved-searches', 'x'.repeat(32714)],
      ['session', 'brew:saved-search-undo', 'private original'],
    ] as ['local' | 'session', string, string][],
  };
  const incomingRef = await stageClientState(clientPort, id(), sourceState);
  const beforeRef = await stageClientState(clientPort, id(), beforeState, true);
  const nonce = id();
  await call(
    'stage',
    nonce,
    {
      ...upload,
      manifest: { ...upload.manifest, version: 2 },
      clientProtocol: 1,
      clientState: incomingRef,
    },
    incoming.rows,
  );
  await call('review', nonce);
  await call('confirm', nonce, true, { before: beforeRef });
  const portable = {
    version: 1 as const,
    entries: beforeState.entries.filter(([scope]) => scope === 'local'),
  };
  const proof = await stageClientState(clientPort, id(), portable, true);
  await call('undo', nonce, proof);
  const changed = await stageClientState(
    clientPort,
    id(),
    { version: 1, entries: [['local', 'brew:saved-searches', 'y'.repeat(32714)]] },
    true,
  );
  const foreign = await stageClientState(
    clientPort,
    id(),
    {
      version: 1,
      entries: [...portable.entries, ['session', 'brew:saved-search-undo', 'foreign']],
    },
    true,
  );
  await expect(call('acknowledge', nonce, changed)).rejects.toMatchObject({ status: 409 });
  await expect(call('acknowledge', nonce, foreign)).rejects.toMatchObject({ status: 409 });
  const applied = await stageClientState(clientPort, id(), portable, true);
  const completed = await call<ArchiveReceipt>('acknowledge', nonce, applied);
  expect(completed.clientState?.pending).toBe(false);
  const original = await stageClientState(clientPort, id(), beforeState, true);
  expect(await call('acknowledge', nonce, original)).toEqual(completed);
  await expect(call('acknowledge', nonce, foreign)).rejects.toMatchObject({ status: 409 });
  expect(await readClientState(clientPort, beforeRef, true)).toEqual(beforeState);
});
it('native D1 manual recovery commits review tombstones and Undo closure atomically without replacing current rows', async () => {
  const state = {
    version: 1 as const,
    entries: [['local', 'brew:theme', 'dark']] as ['local', string, string][],
  };
  const before = {
    version: 1 as const,
    entries: [
      ['local', 'brew:theme', 'light'],
      ['session', 'brew:saved-search-undo', 'private before'],
    ] as ['local' | 'session', string, string][],
  };
  const originalIncoming = await stageClientState(clientPort, id(), state),
    beforeRef = await stageClientState(clientPort, id(), before, true),
    nonce = id();
  await call(
    'stage',
    nonce,
    {
      ...upload,
      manifest: { ...upload.manifest, version: 2 },
      clientProtocol: 1,
      clientState: originalIncoming,
    },
    incoming.rows,
  );
  await call('review', nonce);
  const pending = await call<ArchiveReceipt>('confirm', nonce, true, { before: beforeRef });
  const expected = { epoch: pending.clientState!.epoch, status: pending.status };
  const proof = await stageClientState(clientPort, id(), state, true),
    nextIncoming = await stageClientState(clientPort, id(), state),
    next = id();
  const nextUpload = {
    ...upload,
    manifest: { ...upload.manifest, version: 2 },
    clientProtocol: 1,
    clientState: nextIncoming,
  };
  await call('stage', next, nextUpload, incoming.rows);
  await call('review', next);
  const rows = (await database.prepare('SELECT id,title FROM articles ORDER BY id').all()).results;
  await database
    .prepare(
      `CREATE TRIGGER reject_manual_recovery BEFORE UPDATE OF manifest_json ON __brew_archive_jobs WHEN NEW.id='${nonce}' AND json_extract(NEW.manifest_json,'$.client.recoveryOnly')=1 BEGIN SELECT RAISE(ABORT,'late manual recovery failure'); END`,
    )
    .run();
  try {
    await expect(call('recover', nonce, expected)).rejects.toThrow(/late manual recovery failure/);
    expect(await call('status', next)).toBeNull();
    expect((await call<ArchiveReceipt>('status', nonce)).clientState?.recoveryOnly).toBeUndefined();
  } finally {
    await database.prepare('DROP TRIGGER reject_manual_recovery').run();
  }
  // The originating profile can acknowledge while the recovering profile saves its backup.
  await call('acknowledge', nonce, proof);
  const claim = await call<ArchiveReceipt>('recover', nonce, expected);
  expect(claim).toMatchObject({
    canUndo: false,
    clientState: { pending: false, recoveryOnly: true },
  });
  await expect(call('confirm', next, true, { before: beforeRef })).rejects.toMatchObject({
    status: 404,
  });
  await expect(call('begin', next, nextUpload)).rejects.toMatchObject({ status: 409 });
  await expect(call('undo', nonce, proof)).rejects.toMatchObject({ status: 409 });
  expect(
    (await database.prepare('SELECT id,title FROM articles ORDER BY id').all()).results,
  ).toEqual(rows);
  const applied = await stageClientState(clientPort, id(), state, true);
  const complete = await call<ArchiveReceipt>('acknowledge', nonce, applied);
  expect(complete).toMatchObject({
    canUndo: false,
    clientState: { pending: false, recoveryOnly: true },
  });
  expect(Date.parse(complete.expiresAt)).toBe(stamp);
  expect(await call('recover', nonce, expected)).toEqual(complete);
  expect(await readClientState(clientPort, beforeRef, true)).toEqual(before);
});
it('native D1 manual recovery rejects stale state and resumes a pending Undo through the portable before image', async () => {
  const state = {
    version: 1 as const,
    entries: [['local', 'brew:theme', 'dark']] as ['local', string, string][],
  };
  const before = {
    version: 1 as const,
    entries: [
      ['local', 'brew:theme', 'light'],
      ['session', 'brew:saved-search-undo', 'original session'],
    ] as ['local' | 'session', string, string][],
  };
  const source = await stageClientState(clientPort, id(), state),
    beforeRef = await stageClientState(clientPort, id(), before, true),
    nonce = id();
  await call(
    'stage',
    nonce,
    {
      ...upload,
      manifest: { ...upload.manifest, version: 2 },
      clientProtocol: 1,
      clientState: source,
    },
    incoming.rows,
  );
  await call('review', nonce);
  const pending = await call<ArchiveReceipt>('confirm', nonce, true, { before: beforeRef });
  const proof = await stageClientState(clientPort, id(), state, true);
  const undone = await call<ArchiveReceipt>('undo', nonce, proof);
  await expect(
    call('recover', nonce, { epoch: pending.clientState!.epoch, status: 'complete' }),
  ).rejects.toMatchObject({ status: 409 });
  await call('recover', nonce, { epoch: undone.clientState!.epoch, status: 'undone' });
  const portable = await stageClientState(
    clientPort,
    id(),
    { version: 1, entries: before.entries.filter(([scope]) => scope === 'local') },
    true,
  );
  expect((await call<ArchiveReceipt>('acknowledge', nonce, portable)).clientState).toMatchObject({
    pending: false,
    recoveryOnly: true,
  });
  expect(await readClientState(clientPort, beforeRef, true)).toEqual(before);
});
it('native D1 coordination repair retains cancellation and idempotence through cleanup, rejects stale scope and closes legacy Undo', async () => {
  const epoch = (await database
    .prepare('SELECT epoch FROM __brew_library_identity WHERE id=1')
    .first<{ epoch: string }>())!.epoch;
  const nonce = id(),
    old = await stage();
  await call('review', old.id);
  await database
    .prepare(
      `CREATE TRIGGER reject_repair BEFORE INSERT ON __brew_archive_jobs WHEN NEW.id='${nonce}' BEGIN SELECT RAISE(ABORT,'late repair failure'); END`,
    )
    .run();
  try {
    await expect(call('repair', nonce, epoch)).rejects.toThrow(/late repair failure/);
    expect(await call('status', old.id)).toBeNull();
  } finally {
    await database.prepare('DROP TRIGGER reject_repair').run();
  }
  const before = (await database.prepare('SELECT id,title FROM articles ORDER BY id').all())
    .results;
  await call('repair', nonce, epoch);
  expect(
    (await database.prepare('SELECT id,title FROM articles ORDER BY id').all()).results,
  ).toEqual(before);
  stamp += 3 * 86400000;
  await call('cleanup');
  await expect(call('begin', old.id, upload)).rejects.toMatchObject({ status: 410 });
  const fresh = await stage();
  await call('review', fresh.id);
  await call('repair', nonce, epoch);
  expect(await call('status', fresh.id)).toBeNull();
  await call('confirm', fresh.id, true);
  const currentEpoch = (await database
    .prepare('SELECT epoch FROM __brew_library_identity WHERE id=1')
    .first<{ epoch: string }>())!.epoch;
  await expect(call('repair', nonce, epoch)).rejects.toMatchObject({ status: 409 });
  const rows = (await database.prepare('SELECT id,title FROM articles ORDER BY id').all()).results;
  await call('repair', id(), currentEpoch);
  expect(await call('status', fresh.id)).toMatchObject({ canUndo: false });
  await expect(call('undo', fresh.id)).rejects.toMatchObject({ status: 409 });
  expect(
    (await database.prepare('SELECT id,title FROM articles ORDER BY id').all()).results,
  ).toEqual(rows);
  expect(await call('previous', fresh.id)).toBeTruthy();
});
it('cancels a pending Undo proof atomically and acknowledges client data without replacing a newer D1 write', async () => {
  const state = {
    version: 1 as const,
    entries: [['local', 'brew:theme', 'dark']] as ['local', string, string][],
  };
  const before = {
    version: 1 as const,
    entries: [
      ['local', 'brew:theme', 'light'],
      ['session', 'brew:saved-search-undo', 'before'],
    ] as ['local' | 'session', string, string][],
  };
  const incomingRef = await stageClientState(clientPort, id(), state),
    beforeRef = await stageClientState(clientPort, id(), before, true),
    nonce = id();
  await call(
    'stage',
    nonce,
    {
      ...upload,
      manifest: { ...upload.manifest, version: 2 },
      clientProtocol: 1,
      clientState: incomingRef,
    },
    incoming.rows,
  );
  await call('review', nonce);
  const pending = await call<ArchiveReceipt>('confirm', nonce, true, { before: beforeRef });
  const proof = await stageClientState(clientPort, id(), before, true);
  await database.prepare("UPDATE articles SET title='Newer write' WHERE id=42").run();
  await expect(call('undo', nonce, proof)).rejects.toMatchObject({ status: 409 });
  await expect(call('cancel', nonce, beforeRef)).rejects.toMatchObject({ status: 409 });
  await database
    .prepare(
      "CREATE TRIGGER reject_cancel BEFORE UPDATE ON __brew_archive_jobs BEGIN SELECT RAISE(ABORT,'late proof cancellation failure'); END",
    )
    .run();
  try {
    await expect(call('cancel', nonce, proof)).rejects.toThrow(/late proof cancellation failure/);
    expect(await readClientState(clientPort, proof, true)).toEqual(before);
  } finally {
    await database.prepare('DROP TRIGGER reject_cancel').run();
  }
  await call('cancel', nonce, proof);
  await call('cancel', nonce, proof);
  await expect(stageClientState(clientPort, proof, before, true)).rejects.toMatchObject({
    status: 409,
  });
  const replay = await call<ArchiveReceipt>('confirm', nonce, true, { before: beforeRef });
  expect(replay.clientState).toEqual(pending.clientState);
  const applied = await stageClientState(clientPort, id(), state, true);
  expect((await call<ArchiveReceipt>('acknowledge', nonce, applied)).clientState?.pending).toBe(
    false,
  );
  expect(await database.prepare('SELECT title FROM articles WHERE id=42').first()).toEqual({
    title: 'Newer write',
  });
  await database.prepare("UPDATE articles SET title='Imported letter' WHERE id=42").run();
  expect((await call<ArchiveReceipt>('status', nonce)).canUndo).toBe(true);
  await expect(call('undo', nonce, proof)).rejects.toMatchObject({ status: 409 });
  expect(await database.prepare('SELECT title FROM articles WHERE id=42').first()).toEqual({
    title: 'Imported letter',
  });
});
it('cancels obsolete D1 Undo proofs without changing the new namespace or its linked recovery snapshots', async () => {
  const state = {
    version: 1 as const,
    entries: [['local', 'brew:theme', 'dark']] as ['local', string, string][],
  };
  const beforeRef = await stageClientState(clientPort, id(), state, true),
    incomingRef = await stageClientState(clientPort, id(), state);
  const uploadWithClient = {
    ...upload,
    manifest: { ...upload.manifest, version: 2 as const },
    clientProtocol: 1 as const,
    clientState: incomingRef,
  };
  const first = id();
  await call('stage', first, uploadWithClient, incoming.rows);
  await call('review', first);
  await call('confirm', first, true, { before: beforeRef });
  const applied = await stageClientState(clientPort, id(), state, true);
  await call('acknowledge', first, applied);
  const oldProof = await stageClientState(clientPort, id(), state, true),
    missingProof = id();
  // Stage fresh source/before references in the currently active namespace for the next import.
  const nextIncoming = await stageClientState(clientPort, id(), state),
    nextBefore = await stageClientState(clientPort, id(), state, true),
    second = id();
  await call('stage', second, { ...uploadWithClient, clientState: nextIncoming }, incoming.rows);
  await call('review', second);
  const current = await call<ArchiveReceipt>('confirm', second, true, { before: nextBefore });
  for (const proof of [oldProof, missingProof]) {
    await call('cancel', first, proof);
    await call('cancel', first, proof);
    await expect(stageClientState(clientPort, proof, state, true)).rejects.toMatchObject({
      status: 409,
    });
    await expect(call('undo', first, proof)).rejects.toMatchObject({ status: 409 });
  }
  expect(await call('status', second)).toEqual(current);
  expect((await new CloudflareStorage(database).libraryScope.identity()).epoch).toBe(
    current.clientState!.epoch,
  );
  expect(await readClientState(clientPort, beforeRef, true)).toEqual(state);
  expect(await readClientState(clientPort, nextBefore, true)).toEqual(state);
  await expect(call('cancel', first, applied)).rejects.toMatchObject({ status: 409 });
  expect(await database.prepare('SELECT title FROM articles WHERE id=42').first()).toEqual({
    title: 'Imported letter',
  });
});

it('stages a real archive, reviews without replacing, confirms once, reopens receipts and conditionally undoes', async () => {
  const staged = await stage();
  const beforeEpoch = (await new CloudflareStorage(database).libraryScope.identity()).epoch;
  const review = await call<ArchiveReview>('review', staged.id);
  expect(review.current.articles).toBe(1);
  expect(review.incoming.articles).toBe(1);
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
  expect(await call('review', staged.id)).toEqual(review);
  await expect(call('confirm', staged.id, false)).rejects.toMatchObject({ status: 428 });
  const receipt = await call<ArchiveReceipt>('confirm', staged.id, true);
  expect(receipt).toMatchObject({
    status: 'complete',
    canUndo: true,
    preferences: { theme: 'dark' },
  });
  expect(await call('confirm', staged.id, true)).toEqual(receipt);
  expect(await call('status', staged.id)).toEqual(receipt);
  expect(await call('recent')).toEqual(receipt);
  expect(
    await database.prepare('SELECT raw_html,read_at,starred_at FROM articles').first(),
  ).toEqual({ raw_html: 'Private\0λ😀' + '🫖'.repeat(17000), read_at: 2000, starred_at: 3000 });
  expect(
    await database.prepare("SELECT seq FROM sqlite_sequence WHERE name='articles'").first(),
  ).toEqual({ seq: 9500 });
  expect(
    await database.prepare("SELECT seq FROM sqlite_sequence WHERE name='d1_migrations'").first(),
  ).toEqual({ seq: 1234 });
  expect((await new CloudflareStorage(database).libraryScope.identity()).epoch).not.toBe(
    beforeEpoch,
  );
  const undone = await call<ArchiveReceipt>('undo', staged.id);
  expect(undone).toMatchObject({
    status: 'undone',
    canUndo: false,
    preferences: { theme: 'light' },
  });
  expect(await call('undo', staged.id)).toEqual(undone);
  expect(await database.prepare('SELECT title,raw_html FROM articles').first()).toEqual({
    title: 'Previous letter',
    raw_html: 'Before raw',
  });
  expect(
    await database.prepare("SELECT seq FROM sqlite_sequence WHERE name='articles'").first(),
  ).toEqual({ seq: 20000 });
  expect(await database.prepare('SELECT * FROM d1_migrations').first()).toEqual({
    id: 1,
    name: 'keep-migration.sql',
  });
  expect(
    await database.prepare("SELECT seq FROM sqlite_sequence WHERE name='d1_migrations'").first(),
  ).toEqual({ seq: 1234 });
  expect(
    await database
      .prepare("SELECT count(*) AS n FROM articles_fts WHERE articles_fts MATCH 'Previous'")
      .first(),
  ).toEqual({ n: 1 });
});
it('rejects stale review and late Undo without overwriting newer writes; keeps the previous library downloadable', async () => {
  const staged = await stage();
  await call('review', staged.id);
  await database.prepare("UPDATE articles SET raw_html='Newer before' WHERE id=42").run();
  await expect(call('confirm', staged.id, true)).rejects.toMatchObject({ status: 409 });
  await call('cancel', staged.id);
  await expect(call('cancel', staged.id)).resolves.toBeUndefined();
  await expect(call('begin', staged.id, upload)).rejects.toMatchObject({ status: 409 });
  const next = await stage();
  await call('review', next.id);
  await call('confirm', next.id, true);
  await database.prepare("UPDATE articles SET raw_html='Newer after' WHERE id=42").run();
  expect(await call('status', next.id)).toMatchObject({ canUndo: false });
  await expect(call('undo', next.id)).rejects.toMatchObject({ status: 409 });
  expect(await database.prepare('SELECT raw_html FROM articles').first()).toEqual({
    raw_html: 'Newer after',
  });
  stamp += 30001;
  await expect(call('undo', next.id)).rejects.toMatchObject({ status: 410 });
  const previous = await call<{ id: string; preferences: Record<string, string> }>(
    'previous',
    next.id,
  );
  expect(previous.preferences).toEqual({ theme: 'light' });
  const response = await runtime.dispatchFetch('https://archive.test/', {
    method: 'POST',
    body: JSON.stringify({ kind: 'rows', args: [previous.id, 'articles'], stamp }),
  });
  expect(response.ok).toBe(true);
  stamp += 86400000;
  await expect(call('previous', next.id)).rejects.toMatchObject({ status: 410 });
  expect(await call('recent')).toBeNull();
});
it('rejects incomplete pieces and changed retries before review; seals a complete upload against further writes', async () => {
  const staged = await stage();
  const row = await database
    .prepare(
      "SELECT position,column_position,part FROM __brew_archive_cells WHERE job_id=? AND table_name='articles' AND part>0 LIMIT 1",
    )
    .bind(staged.id)
    .first<{ position: number; column_position: number; part: number }>();
  await database
    .prepare(
      'DELETE FROM __brew_archive_cells WHERE job_id=? AND table_name=? AND position=? AND column_position=? AND part=?',
    )
    .bind(staged.id, 'articles', row!.position, row!.column_position, row!.part)
    .run();
  await expect(call('review', staged.id)).rejects.toMatchObject({ status: 400 });
  expect(await call('status', staged.id)).toBeNull();
  await stage(staged.id);
  await expect(
    call('putCells', staged.id, 'articles', row!.position, row!.column_position, [
      { part: 0, hex: '41' },
    ]),
  ).rejects.toMatchObject({ status: 409 });
  await call('review', staged.id);
  await expect(
    call('putCells', staged.id, 'articles', row!.position, row!.column_position, [
      { part: 0, hex: '41' },
    ]),
  ).rejects.toMatchObject({ status: 409 });
  await call('cancel', staged.id);
  expect(
    await database
      .prepare('SELECT count(*) AS n FROM __brew_archive_cells WHERE job_id=?')
      .bind(staged.id)
      .first(),
  ).toEqual({ n: 0 });
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
});
it('rolls back a late failed confirmation, leaves its review retryable and commits the receipt with the successful retry', async () => {
  const staged = await stage();
  await call('review', staged.id);
  const epoch = (await new CloudflareStorage(database).libraryScope.identity()).epoch;
  await database
    .prepare(
      "CREATE TRIGGER reject_archive BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT,'late archive failure'); END",
    )
    .run();
  await expect(call('confirm', staged.id, true)).rejects.toThrow(/late archive failure/);
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
  expect((await new CloudflareStorage(database).libraryScope.identity()).epoch).toBe(epoch);
  expect(await call('status', staged.id)).toBeNull();
  expect(
    await database
      .prepare('SELECT state FROM __brew_archive_jobs WHERE id=?')
      .bind(staged.id)
      .first(),
  ).toEqual({ state: 'ready' });
  await database.prepare('DROP TRIGGER reject_archive').run();
  expect(await call('confirm', staged.id, true)).toMatchObject({
    status: 'complete',
    canUndo: true,
  });
});
it('coalesces concurrent review, confirmation and Undo retries by nonce without extra snapshots or replacements', async () => {
  const staged = await stage();
  const reviews = await Promise.all([call('review', staged.id), call('review', staged.id)]);
  expect(reviews[0]).toEqual(reviews[1]);
  expect(
    await database
      .prepare("SELECT count(*) AS n FROM __brew_archive_jobs WHERE kind='undo'")
      .first(),
  ).toEqual({ n: 1 });
  const receipts = await Promise.all([
    call('confirm', staged.id, true),
    call('confirm', staged.id, true),
  ]);
  expect(receipts[0]).toEqual(receipts[1]);
  const undone = await Promise.all([call('undo', staged.id), call('undo', staged.id)]);
  expect(undone[0]).toEqual(undone[1]);
  expect(await database.prepare('SELECT title FROM articles').first()).toEqual({
    title: 'Previous letter',
  });
});
