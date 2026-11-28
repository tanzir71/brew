import { expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { createBrewArchive, readBrewArchive, archiveManifest } from './src/archive.js';
import { readArchiveZip, writeArchiveZip } from './src/archive-zip.js';
import {
  archiveClientState,
  encodeClientState,
  decodeClientState,
  clientStateMaxBytes,
  newClientStateStream,
  consumeClientState,
  finishClientState,
  type ArchiveClientState,
} from './src/archive-client-state.js';

const snapshot: ArchiveClientState = {
  version: 1,
  entries: [
    [
      'local',
      'brew:saved-searches',
      JSON.stringify([
        {
          id: 'saved-東京',
          name: 'Long saved search',
          query: 'café '.repeat(20000),
          href: '/search?q=caf%C3%A9',
        },
      ]),
    ],
    ['local', 'brew:calm', 'true'],
    ['local', 'brew:sidebar-collapsed', 'true'],
    ['local', 'brew:density:feed:42', 'title'],
    ['local', 'brew:last-brew', '17'],
    ['local', 'brew:reading-prefs', '{"font":"sans","width":"wide"}'],
  ],
};
const hash = {
  sha256: async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
};
function image() {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY)');
    return db.serialize();
  } finally {
    db.close();
  }
}
const metadata = {
  source: 'node' as const,
  createdAt: '2026-11-28T12:00:00.000Z',
  migrations: ['0001_initial.sql'],
};
it('round-trips the full browser snapshot in an explicit new format without the old preference-value or manifest ceiling', async () => {
  const archive = await createBrewArchive(
    image(),
    { ...metadata, preferences: { theme: 'dark' }, clientState: snapshot },
    hash,
  );
  expect(readArchiveZip(archive)['manifest.json'].length).toBeGreaterThan(65536);
  const result = await readBrewArchive(archive, hash);
  expect(result.manifest.version).toBe(2);
  expect(result.manifest.clientState).toEqual(archiveClientState(snapshot));
  expect(result.manifest.preferences).toEqual({ theme: 'dark' });
  expect(
    (await readBrewArchive(await createBrewArchive(image(), metadata, hash), hash)).manifest
      .version,
  ).toBe(1);
});
it('distinguishes an authoritative empty snapshot from a legacy archive and rejects mismatched version/payload pairs', async () => {
  const result = await readBrewArchive(
    await createBrewArchive(
      image(),
      { ...metadata, clientState: { version: 1, entries: [] } },
      hash,
    ),
    hash,
  );
  expect(result.manifest.clientState).toEqual({ version: 1, entries: [] });
  expect(() => archiveManifest({ ...result.manifest, version: 1 })).toThrow(/version/);
  expect(() => archiveManifest({ ...result.manifest, clientState: undefined })).toThrow(/version/);
});
it.each([
  'cookie',
  'brew:client-transfer',
  'brew:relay-token',
  'brew:client-library',
  'brew:density:unknown:root',
  '__proto__',
])('rejects state outside the app-owned portable keys: %s', (key) => {
  expect(() => archiveClientState({ version: 1, entries: [['local', key, 'sensitive']] })).toThrow(
    /browser data/,
  );
});
it('rejects duplicates and malformed records rather than dropping or truncating them', () => {
  for (const entries of [
    [
      ['local', 'brew:theme', 'light'],
      ['local', 'brew:theme', 'dark'],
    ],
    [['local', 'brew:theme', {}]],
    [['local', 'brew:theme']],
  ])
    expect(() => archiveClientState({ version: 1, entries })).toThrow();
  expect(() =>
    archiveClientState({
      version: 1,
      entries: [['local', 'brew:theme', 'x'.repeat(clientStateMaxBytes + 1)]],
    }),
  ).toThrow(/size limit/);
});
it('keeps raw strings, including NUL, JSON escapes and lone surrogates, exact across encoded chunks', () => {
  const state: ArchiveClientState = {
    version: 1,
    entries: [
      ['local', 'brew:saved-searches', 'NUL\0\n\\" / λ😀\ud800 separated \udfff\ud800'],
      ['local', 'brew:theme', '\udfff'],
    ],
  };
  const bytes = encodeClientState(state);
  expect(decodeClientState(bytes)).toEqual(state);
  for (const size of [1, 2, 3, 4, 7, 13, 32]) {
    let stream = newClientStateStream();
    for (let offset = 0; offset < bytes.length; offset += size)
      stream = consumeClientState(stream, bytes.subarray(offset, offset + size));
    expect(() => finishClientState(stream, { bytes: bytes.length, entries: 2 })).not.toThrow();
  }
});
it('admits session Undo only in a recovery snapshot, never in a portable file', async () => {
  const recovery: ArchiveClientState = {
    version: 1,
    entries: [['session', 'brew:saved-search-undo', '{"expiresAt":123}']],
  };
  expect(() => encodeClientState(recovery)).toThrow();
  const bytes = encodeClientState(recovery, true);
  expect(decodeClientState(bytes, true)).toEqual(recovery);
  const stream = consumeClientState(newClientStateStream(true), bytes);
  expect(() => finishClientState(stream, { bytes: bytes.length, entries: 1 })).not.toThrow();
  expect(() => consumeClientState(newClientStateStream(), bytes)).toThrow();
  await expect(
    createBrewArchive(image(), { ...metadata, clientState: recovery }, hash),
  ).rejects.toThrow();
});
it('fails closed on incomplete, non-canonical, invalid UTF-8 and extra wire data without mutating saved parser progress', () => {
  const state: ArchiveClientState = { version: 1, entries: [['local', 'brew:theme', 'dark']] };
  const bytes = encodeClientState(state),
    initial = newClientStateStream();
  const partial = consumeClientState(initial, bytes.subarray(0, bytes.length - 1));
  expect(initial.bytes).toBe(0);
  expect(() => finishClientState(partial, { bytes: bytes.length, entries: 1 })).toThrow(
    /incomplete/,
  );
  const complete = consumeClientState(initial, bytes);
  expect(() => finishClientState(complete, { bytes: bytes.length, entries: 2 })).toThrow(
    /incomplete/,
  );
  expect(() => consumeClientState(complete, new Uint8Array([32]))).toThrow();
  for (const invalid of [
    '{"version":1,"entries":[["local","brew:theme","bad\\x"]]}',
    '{"version":1,"entries":[["local","brew:theme","a"],["local","brew:theme","b"]]}',
    '{"version":1,"entries":[["local","brew:theme","a"],]}',
    '{"version":1,"entries":[["local","brew:theme","\\/"]]}',
    '{"version":1,"entries":[["local","brew:theme","\\u0061"]]}',
    '{"version":1,"entries":[["local","brew:theme","\\u000a"]]}',
    '{"version":1,"entries":[["local","brew:theme","\\uD800"]]}',
    '{"version":1,"entries":[["local","brew:theme","\\ud800\\udfff"]]}',
  ])
    expect(() => consumeClientState(initial, new TextEncoder().encode(invalid))).toThrow();
  const prefix = new TextEncoder().encode('{"version":1,"entries":[["local","brew:theme","');
  for (const invalid of [
    [0xc0, 0x80],
    [0xed, 0xa0, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
    [0xf5, 0x80, 0x80, 0x80],
  ])
    expect(() =>
      consumeClientState(consumeClientState(initial, prefix), Uint8Array.from(invalid)),
    ).toThrow();
});
it('retains the legacy manifest-size admission bound for version-one files', async () => {
  const archive = await createBrewArchive(image(), metadata, hash),
    files = readArchiveZip(archive),
    manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']));
  manifest.padding = 'x'.repeat(65536);
  await expect(
    readBrewArchive(
      writeArchiveZip(new TextEncoder().encode(JSON.stringify(manifest)), files['library.sqlite']),
      hash,
    ),
  ).rejects.toThrow(/manifest is too large/);
});
