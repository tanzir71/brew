import type { Capabilities } from './types/capabilities.js';
import { readArchiveZip, writeArchiveZip } from './archive-zip.js';
import {
  archiveClientState,
  clientStateMaxBytes,
  type ArchiveClientState,
} from './archive-client-state.js';
export const archiveManifestMaxBytes = clientStateMaxBytes + 65536;

export interface ArchiveHashPort {
  sha256(bytes: Uint8Array): Promise<string>;
}
export interface ArchiveMetadata {
  createdAt: string;
  source: Capabilities['mode'];
  migrations: string[];
  preferences?: Record<string, string>;
  clientState?: ArchiveClientState;
}
export interface ArchiveManifest extends ArchiveMetadata {
  format: 'brew';
  version: 1 | 2;
  database: { file: 'library.sqlite'; bytes: number; sha256: string };
}
export type ArchiveDescriptor = Omit<ArchiveManifest, 'clientState'>;
export interface ArchiveClientConfirmation {
  before: string;
  incoming?: string;
}
export interface ArchiveRecovery {
  epoch: string;
  status: 'complete' | 'undone';
}
export function archiveRecovery(value: ArchiveRecovery): ArchiveRecovery {
  if (
    !value ||
    typeof value.epoch !== 'string' ||
    !/^[a-f0-9]{32}$/.test(value.epoch) ||
    !['complete', 'undone'].includes(value.status)
  )
    throw new ArchiveError(400, 'Use the current library transfer identity to recover it.');
  return { epoch: value.epoch, status: value.status };
}
export interface BrewArchive {
  manifest: ArchiveManifest;
  database: Uint8Array<ArrayBuffer>;
}
export class ArchiveError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 410 | 413 | 428 | 501,
    message: string,
  ) {
    super(message);
  }
}
export interface ArchiveReview {
  id: string;
  source: ArchiveManifest['source'];
  createdAt: string;
  expiresAt: string;
  incoming: Record<string, number>;
  current: Record<string, number>;
  client?: { protocol: 1; incoming?: string; preferences?: Record<string, string> };
}
export interface ArchiveReceipt {
  id: string;
  status: 'complete' | 'undone';
  completedAt: string;
  expiresAt: string;
  canUndo: boolean;
  preferences?: Record<string, string>;
  restartRequired?: boolean;
  clientState?: {
    ref: string;
    epoch: string;
    pending: boolean;
    before: string;
    incoming: string;
    recoveryOnly?: boolean;
  };
}
const text = new TextEncoder();
function check(value: boolean, message: string): asserts value {
  if (!value) throw new Error(message);
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
export function archivePreferences(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  check(
    object(value) &&
      Object.keys(value).length <= 64 &&
      Object.entries(value).every(
        ([key, value]) =>
          /^[a-z][a-zA-Z0-9]{0,63}$/.test(key) &&
          !['constructor', 'prototype'].includes(key) &&
          typeof value === 'string' &&
          value.length <= 256,
      ),
    'The Brew archive preferences are invalid.',
  );
  return Object.fromEntries(Object.entries(value)) as Record<string, string>;
}
export function archiveManifest(value: unknown): ArchiveManifest {
  check(
    object(value) && value.format === 'brew' && (value.version === 1 || value.version === 2),
    'This Brew archive version is not supported.',
  );
  const database = value.database;
  check(
    object(database) &&
      database.file === 'library.sqlite' &&
      typeof database.bytes === 'number' &&
      Number.isSafeInteger(database.bytes) &&
      database.bytes >= 512 &&
      typeof database.sha256 === 'string' &&
      /^[a-f0-9]{64}$/.test(database.sha256),
    'The Brew archive database manifest is invalid.',
  );
  check(
    typeof value.createdAt === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.createdAt) &&
      Number.isFinite(Date.parse(value.createdAt)) &&
      new Date(value.createdAt).toISOString() === value.createdAt,
    'The Brew archive date is invalid.',
  );
  check(
    typeof value.source === 'string' &&
      ['node', 'browser', 'cloudflare', 'static', 'php-lite'].includes(value.source),
    'The Brew archive source is invalid.',
  );
  check(
    Array.isArray(value.migrations) &&
      value.migrations.length > 0 &&
      value.migrations.length <= 4096 &&
      value.migrations.every(
        (name) => typeof name === 'string' && /^\d{4}_[a-z0-9_-]+\.sql$/i.test(name),
      ) &&
      new Set(value.migrations).size === value.migrations.length,
    'The Brew archive migration list is invalid.',
  );
  const preferences = archivePreferences(value.preferences);
  check(
    value.version === 2 ? value.clientState !== undefined : value.clientState === undefined,
    'This Brew archive version does not match its browser-data payload.',
  );
  const clientState = value.version === 2 ? archiveClientState(value.clientState) : undefined;
  return {
    format: 'brew',
    version: value.version,
    createdAt: value.createdAt,
    source: value.source as Capabilities['mode'],
    migrations: [...value.migrations] as string[],
    database: { file: 'library.sqlite', bytes: database.bytes, sha256: database.sha256 },
    ...(preferences === undefined ? {} : { preferences }),
    ...(clientState === undefined ? {} : { clientState }),
  };
}
/** Staged/storage metadata references a separate admitted state image, never a large JSON cell. */
export function archiveDescriptor(value: unknown): ArchiveDescriptor {
  check(
    object(value) && value.clientState === undefined,
    'Use archive metadata without inline browser data.',
  );
  const parsed = archiveManifest({
    ...value,
    ...(value.version === 2 ? { clientState: { version: 1, entries: [] } } : {}),
  });
  const result: ArchiveDescriptor = {
    format: parsed.format,
    version: parsed.version,
    createdAt: parsed.createdAt,
    source: parsed.source,
    migrations: parsed.migrations,
    database: parsed.database,
  };
  if (parsed.preferences !== undefined) result.preferences = parsed.preferences;
  return result;
}
/** Only a cheap header check; target adapters must also validate schema, integrity and references. */
export function sqliteArchiveHeader(image: Uint8Array) {
  check(
    image.length >= 512 && new TextDecoder().decode(image.subarray(0, 16)) === 'SQLite format 3\0',
    'The archive does not contain a SQLite database.',
  );
  const header = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const encoded = header.getUint16(16);
  const pageSize = encoded === 1 ? 65536 : encoded;
  check(
    pageSize >= 512 &&
      pageSize <= 65536 &&
      (pageSize & (pageSize - 1)) === 0 &&
      image.length % pageSize === 0,
    'The SQLite archive page size or file length is invalid.',
  );
  check(
    [1, 2].includes(image[18]!) &&
      [1, 2].includes(image[19]!) &&
      image[21] === 64 &&
      image[22] === 32 &&
      image[23] === 32 &&
      header.getUint32(28) === image.length / pageSize,
    'The SQLite archive header is incomplete or invalid.',
  );
}
export async function createBrewArchive(
  database: Uint8Array,
  metadata: ArchiveMetadata,
  hash: ArchiveHashPort,
) {
  sqliteArchiveHeader(database);
  const manifest = archiveManifest({
    ...metadata,
    format: 'brew',
    version: metadata.clientState === undefined ? 1 : 2,
    database: {
      file: 'library.sqlite',
      bytes: database.length,
      sha256: await hash.sha256(database),
    },
  });
  const encoded = text.encode(JSON.stringify(manifest));
  check(
    encoded.length <= (manifest.version === 1 ? 65536 : archiveManifestMaxBytes),
    'The Brew archive manifest is too large.',
  );
  return writeArchiveZip(encoded, database);
}
export async function readBrewArchive(
  bytes: Uint8Array,
  hash: ArchiveHashPort,
): Promise<BrewArchive> {
  const files = readArchiveZip(bytes);
  check(
    files['manifest.json'].length <= archiveManifestMaxBytes,
    'The Brew archive manifest is too large.',
  );
  const manifest = archiveManifest(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files['manifest.json'])),
  );
  check(
    files['manifest.json'].length <= (manifest.version === 1 ? 65536 : archiveManifestMaxBytes),
    'The Brew archive manifest is too large.',
  );
  const database = files['library.sqlite'];
  check(
    database.length === manifest.database.bytes &&
      (await hash.sha256(database)) === manifest.database.sha256,
    'The Brew archive failed its database checksum. Your current library has not been changed.',
  );
  sqliteArchiveHeader(database);
  return { manifest, database: database.slice() };
}
