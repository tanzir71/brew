import type {
  ArchiveReceipt,
  ArchiveReview,
  ArchiveClientConfirmation,
  ArchiveRecovery,
} from '../../core/src/archive.js';
import type { ClientStatePort } from '../../core/src/archive-client-state.js';

export interface ArchiveApiPort {
  maxUploadBytes: number;
  clientState?: ClientStatePort;
  export(preferences?: Record<string, string>, clientState?: string): Promise<Uint8Array>;
  review(
    bytes: Uint8Array,
    preferences?: Record<string, string>,
    clientProtocol?: 1,
  ): Promise<ArchiveReview>;
  confirm(
    id: string,
    confirm: unknown,
    client?: ArchiveClientConfirmation,
  ): Promise<ArchiveReceipt>;
  undo(id: string, currentClientState?: string): Promise<ArchiveReceipt>;
  acknowledge?(id: string, applied: string): Promise<ArchiveReceipt>;
  recover?(id: string, expected: ArchiveRecovery): Promise<ArchiveReceipt>;
  repair?(id: string, epoch: string): Promise<void>;
  status(id: string): Promise<ArchiveReceipt | null>;
  recent(): Promise<ArchiveReceipt | null>;
  previous(id: string): Promise<Uint8Array>;
  cancel(id: string, currentClientState?: string): Promise<void>;
}
