import type { ArchiveManifest, ArchiveDescriptor as ArchiveHeader } from './archive.js';

export const archiveCellBytes = 32768;
export type ArchiveValue = string | number | null;
export interface ArchiveTable {
  name: string;
  columns: string[];
  rows: ArchiveValue[][];
}
export interface ArchiveRows {
  tables: ArchiveTable[];
  sequences: Array<{ name: string; seq: number }>;
}
export interface SnapshotColumn {
  name: string;
  type: 'INTEGER' | 'TEXT';
  nullable: boolean;
  primary: number;
}
export interface SnapshotTable {
  name: string;
  columns: SnapshotColumn[];
  autoincrement: boolean;
}
export interface SnapshotLayout {
  version: 1;
  tables: SnapshotTable[];
}
export interface ArchiveSnapshot {
  id: string;
  source: ArchiveManifest['source'];
  layout: SnapshotLayout;
  createdAt: string;
  preferences?: Record<string, string>;
  clientState?: { ref: string; recovery: boolean };
}
export interface ArchiveUpload {
  manifest: ArchiveHeader;
  counts: Record<string, number>;
  sequences: Array<[string, number]>;
  preferences?: Record<string, string>;
  clientProtocol?: 1;
  clientState?: string;
}
export type ArchiveDescriptor = number | null | ['text', number];
export interface ArchiveCell {
  position: number;
  column: number;
  part: number;
  hex: string;
}
export type ArchivePart =
  | { kind: 'rows'; table: string; start: number; rows: ArchiveDescriptor[][] }
  | { kind: 'cell-page'; table: string; cells: ArchiveCell[] }
  | {
      kind: 'cells';
      table: string;
      position: number;
      column: number;
      pieces: Array<{ part: number; hex: string }>;
    };

/** Bounded transport pieces; the source rows came from canonical SQLite admission. */
export function* archiveParts(rows: ArchiveRows): Generator<ArchivePart> {
  const text = new TextEncoder();
  for (const table of rows.tables) {
    for (let start = 0; start < table.rows.length; start += 64) {
      const page = table.rows.slice(start, start + 64);
      yield {
        kind: 'rows',
        table: table.name,
        start,
        rows: page.map((row) =>
          row.map((value) =>
            typeof value === 'string' ? ['text', text.encode(value).length] : value,
          ),
        ),
      };
      let cells: ArchiveCell[] = [],
        size = 0;
      for (const [offset, row] of page.entries())
        for (const [column, value] of row.entries()) {
          if (typeof value !== 'string' || !value.length) continue;
          const bytes = text.encode(value);
          for (let index = 0; index < bytes.length; index += archiveCellBytes) {
            const chunk = bytes.subarray(index, index + archiveCellBytes);
            if (
              cells.length &&
              (cells.length >= 512 || size + chunk.length > archiveCellBytes * 8)
            ) {
              yield { kind: 'cell-page', table: table.name, cells };
              cells = [];
              size = 0;
            }
            cells.push({
              position: start + offset,
              column,
              part: index / archiveCellBytes,
              hex: Array.from(chunk, (byte) => byte.toString(16).padStart(2, '0')).join(''),
            });
            size += chunk.length;
          }
        }
      if (cells.length) yield { kind: 'cell-page', table: table.name, cells };
    }
  }
}
