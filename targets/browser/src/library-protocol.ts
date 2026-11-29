import type { WireError } from './errors.js';
import type { Query } from './protocol.js';
import type { RelayConfig } from './relay.js';
import type { BrowserApiOptions, BrowserHttpRequest } from './api.js';

export type LibraryOperation =
  | { kind: 'initialize'; options: BrowserApiOptions }
  | { kind: 'http'; request: BrowserHttpRequest }
  | { kind: 'configure'; config: RelayConfig | null }
  | { kind: 'refresh'; feedId?: number }
  | { kind: 'close' };
export type LibraryReply = { id: number } & (
  { ok: true; value: unknown } | { ok: false; error: WireError }
);
export type WorkerRequest =
  | { kind: 'ai'; id: number; operation: import('./ai-controller.js').AIHostOperation }
  | { kind: 'sql'; id: number; queries: Query[] }
  | { kind: 'notify'; id: number; article: { id: number; title: string; url: string } };
export type WorkerReply = { kind: 'reply'; id: number } & (
  { ok: true; value: unknown } | { ok: false; error: WireError }
);
