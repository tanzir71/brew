import Database from 'better-sqlite3';
import { brewOutputSnapshot } from '../../../packages/core/src/brew-output-snapshot.js';
import {
  publicBrewSnapshot,
  type PublicBrewProvenance,
} from '../../../packages/core/src/brew-public.js';
import type { BrewConfig, BrewIssue } from '../../../packages/core/src/types/brew.js';
import { PublishError, slugFor, type PublishedBrew } from './model.js';
import {
  privateNewsletterSql,
  newsletterPrivacyPrefix,
} from '../../../packages/db/src/feed-privacy.js';

type Row = Record<string, unknown>;
/** A read-only SQLite snapshot, with no migrations, activation or mutable services. */
export function readPublicLibrary(
  filename: string,
  brewId?: number,
  privateSections?: ReadonlySet<string>,
  imageUrl?: (url: string) => string | null,
): PublishedBrew[] {
  let database: Database.Database | undefined;
  try {
    database = new Database(filename, { readonly: true, fileMustExist: true });
    database.pragma('query_only = ON');
    database.pragma('trusted_schema = OFF');
    const db = database;
    return db.transaction(() => {
      for (const name of ['brew_configs', 'brews', 'feeds', 'articles']) {
        const table = db.prepare('SELECT type FROM sqlite_schema WHERE name=?').get(name) as
          Row | undefined;
        if (table?.type !== 'table')
          throw new PublishError('Use a current Brew SQLite library with frozen issues.');
      }
      const configs = db
        .prepare(
          'SELECT id,name,timezone,sections_json,delivery_json,created_at FROM brew_configs ORDER BY id',
        )
        .all() as Row[];
      const feeds = new Map(
        (
          db
            .prepare(
              `SELECT id,CASE WHEN ${privateNewsletterSql('feeds')} THEN 'newsletter' ELSE kind END AS kind FROM feeds`,
            )
            .all() as Row[]
        ).map((row) => [Number(row.id), String(row.kind) as 'rss' | 'newsletter']),
      );
      // A deleted subscription must not make its older frozen content public.
      for (const row of db
        .prepare('SELECT key,value FROM settings WHERE key GLOB ?')
        .all(newsletterPrivacyPrefix + '*') as Row[]) {
        const id = Number(String(row.key).slice(newsletterPrivacyPrefix.length));
        const record = JSON.parse(String(row.value));
        if (
          !Number.isSafeInteger(id) ||
          id < 1 ||
          !Array.isArray(record.urls) ||
          record.urls.some((url: unknown) => typeof url !== 'string')
        )
          throw new PublishError(
            'A source privacy record is invalid. Keep this library private and restore a valid record.',
          );
        feeds.set(id, 'newsletter');
      }
      const articles: PublicBrewProvenance['articles'] = new Map(
        (
          db
            .prepare(
              `SELECT a.id,a.feed_id,CASE WHEN ${privateNewsletterSql('f')} THEN 'newsletter' ELSE f.kind END AS kind FROM articles a JOIN feeds f ON f.id=a.feed_id`,
            )
            .all() as Row[]
        ).map((row) => [
          Number(row.id),
          { feedId: Number(row.feed_id), kind: String(row.kind) as 'rss' | 'newsletter' },
        ]),
      );
      const result: PublishedBrew[] = [];
      for (const row of configs) {
        const id = Number(row.id);
        if (!Number.isSafeInteger(id) || id < 1)
          throw new PublishError('The library contains an invalid Brew identifier.');
        if (brewId !== undefined && id !== brewId) continue;
        const delivery = JSON.parse(String(row.delivery_json));
        if (delivery?.publicCopy !== true) continue;
        const current = {
          id,
          name: String(row.name),
          timezone: String(row.timezone),
          sections: JSON.parse(String(row.sections_json)),
          delivery,
        } as BrewConfig;
        const issues: PublishedBrew['issues'] = [];
        const numbers = new Set<number>();
        for (const saved of db
          .prepare(
            'SELECT id,issue_number,generated_at,payload_json FROM brews WHERE brew_config_id=? ORDER BY generated_at DESC,id DESC',
          )
          .all(id) as Row[]) {
          const payload = JSON.parse(String(saved.payload_json));
          const issue = brewOutputSnapshot(
            {
              ...payload,
              id: Number(saved.id),
              brewConfigId: id,
              generatedAt: new Date(Number(saved.generated_at)).toISOString(),
              scrollPosition: 0,
            } as BrewIssue,
            current.timezone,
          );
          issue.issueNumber = Number(saved.issue_number);
          if (
            !Number.isSafeInteger(issue.issueNumber) ||
            issue.issueNumber < 1 ||
            numbers.has(issue.issueNumber)
          )
            throw new PublishError('The library contains duplicate or invalid issue numbers.');
          numbers.add(issue.issueNumber);
          const projected = publicBrewSnapshot(
            issue,
            current,
            { feeds, articles },
            privateSections,
            imageUrl,
          );
          if (projected) issues.push(projected);
        }
        result.push({
          id,
          name: current.name,
          slug: slugFor(current.name, id),
          updatedAt: new Date(Number(row.created_at)).toISOString(),
          issues,
        });
      }
      const counts = new Map<string, number>();
      for (const brew of result) counts.set(brew.slug, (counts.get(brew.slug) ?? 0) + 1);
      const used = new Set<string>();
      for (const brew of result) {
        if (counts.get(brew.slug)! > 1) brew.slug += `-${brew.id}`;
        while (used.has(brew.slug)) brew.slug += `-${brew.id}`;
        used.add(brew.slug);
      }
      return result;
    })();
  } catch (error) {
    if (error instanceof PublishError) throw error;
    throw new PublishError(
      'Could not read this Brew library. Keep it unchanged and use a current, valid SQLite library.',
    );
  } finally {
    database?.close();
  }
}
