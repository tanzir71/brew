import { ArchiveClientStateStore } from '../../../packages/db/src/archive-client-state.js';
import type { CloudflareStorage } from './storage.js';

/** D1 admission and byte pieces commit in one guarded native batch. */
export class CloudflareClientStateStore extends ArchiveClientStateStore {
  constructor(storage: CloudflareStorage, now = Date.now) {
    super(
      {
        all: (query, values) => storage.all(query, values),
        batch: async (statements) => {
          await storage.batch(statements.map(({ sql, values }) => storage.statement(sql, values)));
        },
      },
      now,
    );
  }
}
