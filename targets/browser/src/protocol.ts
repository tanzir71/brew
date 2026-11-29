import type { WireError } from './errors.js';
import type { SqlValue } from '@sqlite.org/sqlite-wasm';
import type { ArchiveRows } from '../../../packages/db/src/archive-sql.js';
import type {
  ArchiveDescriptor,
  ArchiveClientConfirmation,
  ArchiveRecovery,
} from '../../../packages/core/src/archive.js';
import type { ClientStateMetadata } from '../../../packages/core/src/archive-client-state.js';
export type ClientStateOperation =
  | { kind: 'begin'; id: string; metadata: ClientStateMetadata }
  | { kind: 'put'; id: string; start: number; pieces: string[] }
  | { kind: 'status'; id: string }
  | { kind: 'page'; id: string; start?: number; limit?: number };

export type ArchiveJournalOperation =
  | {
      kind: 'review';
      rows: ArchiveRows;
      manifest: ArchiveDescriptor;
      preferences?: Record<string, string>;
      client?: { protocol: 1; incoming?: string };
    }
  | { kind: 'confirm'; id: string; confirmed: unknown; client?: ArchiveClientConfirmation }
  | { kind: 'undo'; id: string; currentClientState?: string }
  | { kind: 'acknowledge'; id: string; applied: string }
  | { kind: 'recover'; id: string; expected: ArchiveRecovery }
  | { kind: 'repair'; id: string; epoch: string }
  | { kind: 'status' | 'previous'; id: string }
  | { kind: 'cancel'; id: string; currentClientState?: string }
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
  | { kind: 'archive-snapshot'; stateRef?: string }
  | { kind: 'archive-journal'; operation: ArchiveJournalOperation }
  | { kind: 'archive-client-state'; operation: ClientStateOperation }
  | { kind: 'archive-renew'; renew?: boolean }
  | { kind: 'begin' | 'commit' | 'rollback' | 'export' | 'close' };
export interface Request {
  id: number;
  operation: Operation;
}
export type Response =
  { id: number; ok: true; value: unknown } | { id: number; ok: false; error: WireError };
