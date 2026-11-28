import { expect, it } from 'vitest';
import { libraryEpochRequired } from '../../packages/db/src/library-fence.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from './src/db/database.js';
import { withArchiveWrite } from './src/db/library-fence.js';
import { exportNodeArchive, inspectNodeArchive, nativeArchiveSql } from './src/ports/archive.js';
import { ArchiveJournal } from '../../packages/db/src/archive-journal.js';
import { captureArchiveRows } from '../../packages/db/src/archive-sql.js';

async function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'brew-archive-journal-'));
  const filename = path.join(directory, 'library.db');
  let database = openDatabase(filename);
  const source = openDatabase(':memory:');
  let stamp = Date.parse('2026-11-28T12:00:00.000Z'),
    sequence = 0;
  const journal = () =>
    new ArchiveJournal(
      nativeArchiveSql(database.sqlite),
      () => stamp,
      () => (++sequence).toString(16).padStart(32, '0'),
    );
  try {
    database.sqlite.exec(
      "INSERT INTO feeds(id,url,title) VALUES(7,'https://old.test','Previous source');INSERT INTO articles(id,feed_id,guid,url,title,content_html,published_at,hash) VALUES(42,7,'old','https://old.test/story','Previous story','<p>Before import</p>',1000,'old');INSERT INTO settings(key,value) VALUES('private_setting','previous value');",
    );
    source.sqlite.exec(
      "INSERT INTO feeds(id,url,title,kind) VALUES(9,'mailto:private@example.test','Private letter','newsletter');INSERT INTO articles(id,feed_id,guid,url,title,content_html,raw_html,published_at,hash,read_at,starred_at) VALUES(99,9,'new','https://private.test/story','Imported letter','<p>After import</p>','<p>Private original</p>',2000,'new',3000,4000);INSERT INTO settings(key,value) VALUES('private_setting','imported value');",
    );
    const imported = await inspectNodeArchive(
      await exportNodeArchive(source, {
        createdAt: '2026-11-28T12:00:00.000Z',
        preferences: { theme: 'dark' },
      }),
    );
    return {
      imported,
      journal,
      get db() {
        return database;
      },
      snapshot: () =>
        captureArchiveRows(nativeArchiveSql(database.sqlite), nativeArchiveSql(database.sqlite)),
      privileged: <T>(work: () => T) => withArchiveWrite(database.sqlite, work),
      reopen: () => {
        database.close();
        database = openDatabase(filename);
      },
      advance: (ms: number) => {
        stamp += ms;
      },
      close: () => {
        source.close();
        database.close();
        const absolute = path.resolve(directory);
        if (
          path.dirname(absolute) !== path.resolve(tmpdir()) ||
          !path.basename(absolute).startsWith('brew-archive-journal-')
        )
          throw new Error('Unexpected archive directory.');
        rmSync(absolute, { recursive: true });
      },
    };
  } catch (error) {
    source.close();
    database.close();
    throw error;
  }
}

it('reviews without changing personal rows, cancels durably, and refuses an unconfirmed replacement', async () => {
  const f = await fixture();
  try {
    const before = f.snapshot();
    const review = f.journal().review(f.imported.rows, f.imported.manifest);
    expect(review.current.articles).toBe(1);
    expect(review.incoming.articles).toBe(1);
    expect(f.snapshot()).toEqual(before);
    expect(() => f.privileged(() => f.journal().confirm(review.id, false))).toThrow(/confirm/);
    f.journal().cancel(review.id);
    f.reopen();
    expect(() => f.journal().cancel(review.id)).not.toThrow();
    expect(
      f.db.sqlite
        .prepare('SELECT count(*) AS n FROM __brew_archive_rows WHERE job_id=?')
        .get(review.id),
    ).toEqual({ n: 0 });
    expect(() => f.privileged(() => f.journal().confirm(review.id, true))).toThrow(
      /no longer available/,
    );
    expect(f.snapshot()).toEqual(before);
  } finally {
    f.close();
  }
});
it('keeps exact before/after snapshots and idempotent import/Undo receipts across native process reopen', async () => {
  const f = await fixture();
  try {
    const before = f.snapshot();
    const review = f.journal().review(f.imported.rows, f.imported.manifest);
    const receipt = f.privileged(() => f.journal().confirm(review.id, true));
    expect(receipt.canUndo).toBe(true);
    expect(receipt.preferences).toEqual({ theme: 'dark' });
    expect(() => f.db.sqlite.prepare('SELECT title FROM articles').all()).toThrow(/Reopen/);
    f.reopen();
    expect(f.snapshot()).toEqual(f.imported.rows);
    expect(f.privileged(() => f.journal().confirm(review.id, true))).toEqual(receipt);
    expect(f.journal().status(review.id)).toEqual(receipt);
    expect(f.journal().previous(review.id)).toEqual(before);
    f.reopen();
    const undone = f.privileged(() => f.journal().undo(review.id));
    expect(undone.status).toBe('undone');
    expect(undone.canUndo).toBe(false);
    f.reopen();
    expect(f.snapshot()).toEqual(before);
    expect(f.privileged(() => f.journal().undo(review.id))).toEqual(undone);
    expect(f.privileged(() => f.journal().confirm(review.id, true))).toEqual(undone);
    expect(
      f.db.sqlite
        .prepare("SELECT rowid FROM articles_fts WHERE articles_fts MATCH 'Previous'")
        .all(),
    ).toEqual([{ rowid: 42 }]);
  } finally {
    f.close();
  }
});
it('rejects a changed review and an expired review before replacing anything', async () => {
  const f = await fixture();
  try {
    const review = f.journal().review(f.imported.rows, f.imported.manifest);
    f.db.sqlite.exec("UPDATE articles SET title='Newer owner edit' WHERE id=42");
    const edited = f.snapshot();
    expect(() => f.privileged(() => f.journal().confirm(review.id, true))).toThrow(
      /changed after this review/,
    );
    expect(f.snapshot()).toEqual(edited);
    const expired = f.journal().review(f.imported.rows, f.imported.manifest);
    f.advance(300_000);
    expect(() => f.privileged(() => f.journal().confirm(expired.id, true))).toThrow(/expired/);
    expect(f.snapshot()).toEqual(edited);
  } finally {
    f.close();
  }
});
it('refuses conflicting or expired Undo while retaining a downloadable exact previous library', async () => {
  const f = await fixture();
  try {
    const before = f.snapshot(),
      review = f.journal().review(f.imported.rows, f.imported.manifest);
    f.privileged(() => f.journal().confirm(review.id, true));
    f.reopen();
    f.db.sqlite.exec('UPDATE articles SET read_at=5555 WHERE id=99');
    const edited = f.snapshot();
    expect(() => f.privileged(() => f.journal().undo(review.id))).toThrow(/changed after import/);
    expect(f.snapshot()).toEqual(edited);
    expect(f.journal().previous(review.id)).toEqual(before);
    f.advance(30_000);
    expect(() => f.privileged(() => f.journal().undo(review.id))).toThrow(/expired/);
    expect(f.journal().status(review.id)?.canUndo).toBe(false);
    expect(f.journal().previous(review.id)).toEqual(before);
    f.advance(86_400_001);
    // Also cover upgrading a receipt from before the permanent guard existed.
    f.db.sqlite.exec('DELETE FROM __brew_archive_check');
    f.journal().cleanup();
    expect(() => f.journal().previous(review.id)).toThrow(/no longer available/);
    expect(libraryEpochRequired(nativeArchiveSql(f.db.sqlite))).toBe(true);
  } finally {
    f.close();
  }
});
it('rolls a late import failure back with its data, search, identity and durable review', async () => {
  const f = await fixture();
  try {
    const before = f.snapshot();
    const review = f.journal().review(f.imported.rows, f.imported.manifest);
    f.db.sqlite.exec(
      "CREATE TEMP TRIGGER fail_archive BEFORE INSERT ON settings WHEN NEW.key='private_setting' BEGIN SELECT RAISE(ABORT,'failed archive fixture'); END",
    );
    expect(() => f.privileged(() => f.journal().confirm(review.id, true))).toThrow(
      /failed archive fixture/,
    );
    expect(f.snapshot()).toEqual(before);
    expect(f.journal().status(review.id)).toBeNull();
    f.db.sqlite.exec('DROP TRIGGER temp.fail_archive');
    f.privileged(() => f.journal().confirm(review.id, true));
    f.reopen();
    expect(f.snapshot()).toEqual(f.imported.rows);
  } finally {
    f.close();
  }
});
