import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { CloudflareQueryBudget } from './query-budget.js';
import { CloudflareLibraryScope, cloudflareScopeError } from './library-scope.js';

const prepared = new WeakMap<
  D1PreparedStatement,
  { native: D1PreparedStatement; scope: CloudflareLibraryScope }
>();

/** The default binding targets primary; one atomic batch checks identity and executes its work. */
export class CloudflareStorage {
  readonly libraryScope: CloudflareLibraryScope;
  constructor(
    readonly database: D1Database,
    readonly queryBudget?: CloudflareQueryBudget,
    libraryScope?: CloudflareLibraryScope,
  ) {
    this.libraryScope = libraryScope ?? new CloudflareLibraryScope(database, queryBudget);
  }
  statement(sql: string, values: unknown[] = []): D1PreparedStatement {
    return this.wrap(this.database.prepare(sql).bind(...values));
  }
  private wrap(native: D1PreparedStatement): D1PreparedStatement {
    const proxy = new Proxy(native, {
      get: (target, key) => {
        if (key === 'bind') return (...values: unknown[]) => this.wrap(target.bind(...values));
        if (key === 'all' || key === 'run') return async () => (await this.execute([proxy]))[0]!;
        if (key === 'first')
          return async (column?: string) => {
            const row = (await this.execute([proxy]))[0]!.results[0];
            if (!row) return null;
            if (column === undefined) return row;
            if (!Object.hasOwn(row, column))
              throw new Error('The requested query column does not exist.');
            return row[column];
          };
        if (key === 'raw')
          return () => Promise.reject(new Error('Use CloudflareStorage.all() for guarded reads.'));
        const member: unknown = Reflect.get(target, key, target);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    prepared.set(proxy, { native, scope: this.libraryScope });
    return proxy;
  }
  async first<T>(sql: string, values: unknown[] = []): Promise<T | null> {
    return (await this.execute<T>([this.statement(sql, values)]))[0]!.results[0] ?? null;
  }
  async all<T>(sql: string, values: unknown[] = []): Promise<T[]> {
    return (await this.execute<T>([this.statement(sql, values)]))[0]!.results;
  }
  async run(sql: string, values: unknown[] = []) {
    return (await this.execute([this.statement(sql, values)]))[0]!;
  }
  async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]) {
    return this.execute<T>(statements);
  }
  private async execute<T = Record<string, unknown>>(statements: D1PreparedStatement[]) {
    if (!statements.length) return [];
    const bound = statements.map((statement) => {
      const entry = prepared.get(statement);
      if (!entry) throw new Error('Prepare this batch through CloudflareStorage.statement().');
      return entry;
    });
    const scopes = [...new Set([this.libraryScope, ...bound.map((entry) => entry.scope)])];
    const guards = await Promise.all(scopes.map((scope) => scope.guard()));
    this.queryBudget?.record();
    // D1 batch is an atomic SQL transaction, unlike awaiting separate writes.
    try {
      return (
        await this.database.batch<T>([...guards, ...bound.map((entry) => entry.native)])
      ).slice(guards.length);
    } catch (error) {
      return cloudflareScopeError(error);
    }
  }
}
