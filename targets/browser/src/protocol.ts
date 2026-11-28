import type { WireError } from './errors.js';
import type { SqlValue } from '@sqlite.org/sqlite-wasm';
import type { ArchiveRows } from '../../../packages/db/src/archive-sql.js';
import type { ArchiveManifest } from '../../../packages/core/src/archive.js';

export type ArchiveJournalOperation =
  | {
      kind: 'review';
      rows: ArchiveRows;
      manifest: ArchiveManifest;
      preferences?: Record<string, string>;
    }
  | { kind: 'confirm'; id: string; confirmed: unknown }
  | { kind: 'undo' | 'status' | 'previous' | 'cancel'; id: string }
  | { kind: 'recent' };
export interface ArchiveScope {
  epoch: string;
  requireLibraryEpoch: boolean;
  undoUntil: number;
}

export type Persistence = 'opfs' | 'indexeddb';
export interface OpenOptions {
  name?: string;
  persistence?: 'auto' | Persistence;
}
export interface Query {
  sql: string;
  params?: SqlValue[];
}
export interface QueryResult {
  columns: string[];
  rows: SqlValue[][];
  changes: number;
}
export type Operation =
  | { kind: 'open'; options: OpenOptions }
  | { kind: 'execute'; queries: Query[] }
  | { kind: 'archive-replace'; rows: ArchiveRows }
  | { kind: 'archive-journal'; operation: ArchiveJournalOperation }
  | { kind: 'archive-renew' }
  | { kind: 'begin' | 'commit' | 'rollback' | 'export' | 'archive-snapshot' | 'close' };
export interface Request {
  id: number;
  operation: Operation;
}
export type Response =
  { id: number; ok: true; value: unknown } | { id: number; ok: false; error: WireError };
