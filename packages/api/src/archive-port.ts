import type { ArchiveReceipt, ArchiveReview } from '../../core/src/archive.js';

export interface ArchiveApiPort {
  maxUploadBytes: number;
  export(preferences?: Record<string, string>): Promise<Uint8Array>;
  review(bytes: Uint8Array, preferences?: Record<string, string>): Promise<ArchiveReview>;
  confirm(id: string, confirm: unknown): Promise<ArchiveReceipt>;
  undo(id: string): Promise<ArchiveReceipt>;
  status(id: string): Promise<ArchiveReceipt | null>;
  recent(): Promise<ArchiveReceipt | null>;
  previous(id: string): Promise<Uint8Array>;
  cancel(id: string): Promise<void>;
}
