import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { CloudflareQueryBudget } from './query-budget.js';

export class CloudflareLibraryReplaced extends Error {
  constructor(readonly epoch?: string) {
    super('The library was replaced. Reload Brew before continuing.');
  }
}
export class CloudflareArchiveQuiet extends Error {}
export interface CloudflareLibraryIdentity {
  epoch: string;
  requireLibraryEpoch: boolean;
  undoUntil: number;
}
/** One immutable identity for every adapter in an invocation, including work across awaits. */
export class CloudflareLibraryScope {
  private captured?: Promise<CloudflareLibraryIdentity>;
  private preparedGuard?: Promise<D1PreparedStatement>;
  constructor(
    private readonly database: D1Database,
    private readonly budget?: CloudflareQueryBudget,
  ) {}
  identity() {
    return (this.captured ??= (async () => {
      this.budget?.record();
      const row = await this.database
        .prepare(
          "SELECT epoch,EXISTS(SELECT 1 FROM __brew_archive_check WHERE id=1) OR EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE kind='import' AND state IN ('complete','undone') AND epoch=__brew_library_identity.epoch) AS required,coalesce((SELECT max(expires_at) FROM __brew_archive_jobs WHERE kind='import' AND state IN ('complete','undone') AND epoch=__brew_library_identity.epoch),0) AS undoUntil FROM __brew_library_identity WHERE id=1",
        )
        .first<{ epoch: string; required: number; undoUntil: number }>();
      if (!row || !/^[a-f0-9]{32}$/.test(row.epoch))
        throw new Error('The library identity is missing or invalid.');
      return {
        epoch: row.epoch,
        requireLibraryEpoch: Boolean(row.required),
        undoUntil: row.undoUntil,
      };
    })());
  }
  guard(): Promise<D1PreparedStatement> {
    // A read-only failing JSON-path expression gives D1 batch a transaction-wide
    // precondition without mutating a library just to read it.
    return (this.preparedGuard ??= this.identity().then(({ epoch }) =>
      this.database
        .prepare(
          "SELECT json_extract('[]',CASE WHEN (SELECT epoch FROM __brew_library_identity WHERE id=1)=? THEN '$' ELSE 'brew_library_replaced_'||coalesce((SELECT epoch FROM __brew_library_identity WHERE id=1),'missing') END)",
        )
        .bind(epoch),
    ));
  }
}
export function cloudflareScopeError(error: unknown): never {
  const text = error instanceof Error ? error.message : String(error);
  const replaced = /brew_library_replaced_([a-f0-9]{32}|missing)/.exec(text);
  if (replaced)
    throw new CloudflareLibraryReplaced(replaced[1] === 'missing' ? undefined : replaced[1]);
  throw error;
}
