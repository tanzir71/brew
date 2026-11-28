import type { ArchiveReceipt, ArchiveReview } from '../../core/src/archive.js';
import type {
  ArchiveUpload,
  ArchiveSnapshot,
  ArchivePart,
  ArchiveCell,
} from '../../core/src/archive-transfer.js';
export interface StagedArchivePort {
  putCellPage(id: string, table: string, cells: ArchiveCell[]): Promise<void>;
  cellPage(
    id: string,
    table: string,
    first: number,
    last: number,
    after?: number[],
  ): Promise<ArchiveCell[]>;
  export(id: string, preferences?: Record<string, string>): Promise<ArchiveSnapshot>;
  begin(id: string, input: ArchiveUpload): Promise<Pick<ArchiveSnapshot, 'id' | 'layout'>>;
  putRows(
    id: string,
    table: string,
    start: number,
    rows: Extract<ArchivePart, { kind: 'rows' }>['rows'],
  ): Promise<void>;
  putCells(
    id: string,
    table: string,
    position: number,
    column: number,
    pieces: Extract<ArchivePart, { kind: 'cells' }>['pieces'],
  ): Promise<void>;
  rows(
    id: string,
    table: string,
    after?: number,
    limit?: number,
  ): Promise<Array<{ position: number; data: string }>>;
  cells(
    id: string,
    table: string,
    position: number,
    column: number,
    after?: number,
  ): Promise<Array<{ part: number; hex: string }>>;
  sequences(id: string): Promise<Array<[string, number]>>;
  review(id: string): Promise<ArchiveReview>;
  confirm(id: string, confirmed: unknown): Promise<ArchiveReceipt>;
  undo(id: string): Promise<ArchiveReceipt>;
  status(id: string): Promise<ArchiveReceipt | null>;
  recent(): Promise<ArchiveReceipt | null>;
  previous(id: string): Promise<ArchiveSnapshot>;
  cancel(id: string): Promise<void>;
  epoch(): Promise<string>;
}
