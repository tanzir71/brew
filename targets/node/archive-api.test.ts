import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp, nodeServices } from './src/app.js';
import { openDatabase } from './src/db/database.js';
import { exportNodeArchive, inspectNodeArchive } from './src/ports/archive.js';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { createBrewArchive, readBrewArchive } from '../../packages/core/src/archive.js';

async function fixture(limit?: number, configured = false) {
  const directory = mkdtempSync(path.join(tmpdir(), 'brew-archive-api-'));
  const filename = path.join(directory, 'library.db');
  const database = openDatabase(filename),
    source = openDatabase(':memory:');
  database.sqlite.exec(
    "INSERT INTO feeds(id,url,title) VALUES(7,'https://old.test','Previous source');INSERT INTO articles(id,feed_id,guid,url,title,content_html,published_at,hash) VALUES(42,7,'old','https://old.test/story','Previous story','<p>Before import</p>',1000,'old');",
  );
  source.sqlite.exec(
    "INSERT INTO feeds(id,url,title,kind) VALUES(9,'mailto:private@example.test','Private letter','newsletter');INSERT INTO articles(id,feed_id,guid,url,title,content_html,raw_html,published_at,hash,read_at,starred_at) VALUES(99,9,'new','https://private.test/story','Imported letter','<p>After import</p>','<p>Private original</p>',2000,'new',3000,4000);",
  );
  if (configured)
    source.sqlite.exec(
      "INSERT INTO inbound_addresses(address,mechanism,active) VALUES('source@letters.example.test','webhook',1)",
    );
  const hostOptions = configured
    ? {
        publicUrl: 'https://brew.example.test',
        inbound: {
          kind: 'mailgun' as const,
          address: 'owner@letters.example.test',
          signingKey: 'archive-fixture-private-signing-key',
        },
      }
    : {};
  const headers: Record<string, string> = configured
    ? { origin: 'https://brew.example.test', host: 'brew.example.test' }
    : { origin: 'http://localhost' };
  const bytes = await exportNodeArchive(source, {
    createdAt: '2026-11-28T12:00:00.000Z',
    preferences: { theme: 'dark' },
  });
  source.close();
  let app = await createApp({
    ...hostOptions,
    database,
    logger: false,
    archiveMaxUploadBytes: limit,
  });
  await app.ready();
  const upload = async (ownerHeaders: Record<string, string> = headers, file = bytes) => {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(file)]), 'private-library.brew');
    form.set('preferences', JSON.stringify({ theme: 'light' }));
    const request = new Request('http://localhost/api/archive/review', {
      method: 'POST',
      body: form,
    });
    return app.inject({
      method: 'POST',
      url: '/api/archive/review',
      headers: { 'content-type': request.headers.get('content-type')!, ...ownerHeaders },
      payload: Buffer.from(await request.arrayBuffer()),
    });
  };
  return {
    get app() {
      return app;
    },
    bytes,
    database,
    filename,
    headers,
    upload,
    get: (url: string) => app.inject({ url, headers }),
    post: (url: string, payload: unknown = {}) =>
      app.inject({ method: 'POST', url, headers, payload }),
    restart: async () => {
      await app.close();
      app = await createApp({
        ...hostOptions,
        database: openDatabase(filename),
        logger: false,
        archiveMaxUploadBytes: limit,
        startPoller: true,
        fetcher: async () => {
          throw new Error('Unexpected network request in archive restart verification.');
        },
      });
      await app.ready();
    },
    close: async () => {
      await app.close();
      const absolute = path.resolve(directory);
      if (
        path.dirname(absolute) !== path.resolve(tmpdir()) ||
        !path.basename(absolute).startsWith('brew-archive-api-')
      )
        throw new Error('Unexpected archive test directory.');
      rmSync(absolute, { recursive: true });
    },
  };
}
async function archive(response: Awaited<ReturnType<FastifyInstance['inject']>>) {
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toBe('application/vnd.brew+zip');
  expect(response.headers['cache-control']).toBe('private, no-store');
  return inspectNodeArchive(response.rawPayload);
}
it('refuses format-two import before changing data until complete browser-state application and recovery is enabled', async () => {
  const f = await fixture();
  try {
    const hash = {
      sha256: async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
    };
    const source = await readBrewArchive(f.bytes, hash);
    const bytes = await createBrewArchive(
      source.database,
      {
        ...source.manifest,
        clientState: { version: 1, entries: [['local', 'brew:saved-searches', '[]']] },
      },
      hash,
    );
    const response = await f.upload({ origin: 'http://localhost' }, bytes);
    expect(response.statusCode).toBe(501);
    expect(response.json().error).toMatch(/Client-state archive import/);
    expect((await f.app.inject('/api/articles/42')).json().title).toBe('Previous story');
    expect(
      f.database.sqlite.prepare('SELECT count(*) AS n FROM __brew_archive_jobs').get(),
    ).toEqual({ n: 0 });
  } finally {
    await f.close();
  }
});
it('exports, reviews, confirms and reopens the actual Node API graph, then restores it with durable Undo after restart', async () => {
  const f = await fixture();
  try {
    const before = await archive(
      await f.post('/api/archive/export', { preferences: { theme: 'light' } }),
    );
    const oldServices = nodeServices(f.app);
    const oldEpoch = (await f.app.inject('/api/health')).headers['x-brew-library-epoch'];
    const response = await f.upload();
    expect(response.statusCode).toBe(200);
    const review = response.json();
    expect(review.current.articles).toBe(1);
    expect(review.incoming.articles).toBe(1);
    expect((await f.app.inject('/api/articles/42')).statusCode).toBe(200);
    expect((await f.post(`/api/archive/${review.id}/confirm`)).statusCode).toBe(428);
    const imported = await f.post(`/api/archive/${review.id}/confirm`, { confirm: true });
    expect(imported.statusCode).toBe(200);
    const receipt = imported.json();
    expect(receipt.canUndo).toBe(true);
    expect(receipt.preferences).toEqual({ theme: 'dark' });
    expect(receipt.restartRequired).toBeUndefined();
    expect((await f.app.inject('/api/articles/99')).json().title).toBe('Imported letter');
    expect((await f.app.inject('/api/articles/42')).statusCode).toBe(404);
    expect(() => oldServices.articles.get(99)).toThrow(/Reopen|not open/);
    expect(nodeServices(f.app)).not.toBe(oldServices);
    const stale = await f.app.inject({
      method: 'PATCH',
      url: '/api/articles/99',
      headers: {
        origin: 'http://localhost',
        'sec-fetch-site': 'same-origin',
        'x-brew-library-epoch': String(oldEpoch),
      },
      payload: { read: false },
    });
    expect(stale.statusCode).toBe(409);
    expect(
      (
        await f.app.inject({
          method: 'PATCH',
          url: '/api/articles/99',
          headers: { origin: 'http://localhost', 'sec-fetch-site': 'same-origin' },
          payload: { read: false },
        })
      ).statusCode,
    ).toBe(409);
    await f.restart();
    // The imported letter is old enough for retention to remove its raw original.
    // Restarting the normal scheduler must leave it intact until Undo expires.
    expect(
      (await archive(await f.post('/api/archive/export'))).rows.tables.find(
        (table) => table.name === 'articles',
      )?.rows[0],
    ).toContain('<p>Private original</p>');
    expect((await f.app.inject(`/api/archive/${review.id}`)).json()).toEqual(receipt);
    expect((await f.app.inject('/api/archive/recent')).json()).toEqual(receipt);
    expect((await f.post(`/api/archive/${review.id}/confirm`, { confirm: true })).json()).toEqual(
      receipt,
    );
    const previous = await archive(await f.app.inject(`/api/archive/${review.id}/previous.brew`));
    expect(previous.rows).toEqual(before.rows);
    expect(previous.manifest.preferences).toEqual({ theme: 'light' });
    const undone = await f.post(`/api/archive/${review.id}/undo`);
    expect(undone.statusCode).toBe(200);
    expect(undone.json()).toMatchObject({
      status: 'undone',
      canUndo: false,
      preferences: { theme: 'light' },
    });
    expect((await f.app.inject('/api/articles/42')).json().title).toBe('Previous story');
    expect((await f.app.inject('/api/articles/99')).statusCode).toBe(404);
    expect((await archive(await f.post('/api/archive/export'))).rows).toEqual(before.rows);
  } finally {
    await f.close();
  }
});
it('rejects cross-site, missing-origin, rebound-host and scoped-credential archive operations before parsing uploads', async () => {
  const f = await fixture();
  try {
    for (const headers of [
      {},
      { origin: 'https://attacker.test' },
      { origin: 'http://localhost', 'sec-fetch-site': 'cross-site' },
      { origin: 'http://evil.test', host: 'evil.test' },
      { origin: 'http://localhost', authorization: 'Bearer secret' },
      { origin: 'http://localhost', authorization: 'Basic secret' },
    ]) {
      const response = await f.upload(headers);
      expect(response.statusCode).toBe(403);
    }
    const cross = await f.app.inject({
      url: '/api/archive/export',
      method: 'POST',
      headers: { origin: 'https://attacker.test', 'content-type': 'application/octet-stream' },
      payload: Buffer.alloc(2_000_000),
    });
    expect(cross.statusCode).toBe(403);
    expect((await f.app.inject('/api/articles/42')).json().title).toBe('Previous story');
  } finally {
    await f.close();
  }
});

it('keeps configured host activation in the imported snapshot and preserves exact Undo across process restart', async () => {
  const f = await fixture(undefined, true);
  try {
    const before = await archive(await f.post('/api/archive/export'));
    const review = (await f.upload()).json();
    const response = await f.post(`/api/archive/${review.id}/confirm`, { confirm: true });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'complete', canUndo: true });
    expect(response.json().restartRequired).toBeUndefined();
    const imported = await archive(await f.post('/api/archive/export'));
    const addresses = imported.rows.tables.find((table) => table.name === 'inbound_addresses')!;
    const addressIndex = addresses.columns.indexOf('address'),
      activeIndex = addresses.columns.indexOf('active');
    expect(addresses.rows.map((row) => [row[addressIndex], row[activeIndex]]).sort()).toEqual([
      ['owner@letters.example.test', 1],
      ['source@letters.example.test', 0],
    ]);
    await f.restart();
    expect((await f.get(`/api/archive/${review.id}`)).json().canUndo).toBe(true);
    expect((await archive(await f.post('/api/archive/export'))).rows).toEqual(imported.rows);
    expect((await f.post(`/api/archive/${review.id}/undo`)).json()).toMatchObject({
      status: 'undone',
    });
    expect((await archive(await f.post('/api/archive/export'))).rows).toEqual(before.rows);
  } finally {
    await f.close();
  }
});

const failConfiguredActivation = (database: ReturnType<typeof openDatabase>) =>
  database.sqlite.exec(
    "CREATE TRIGGER fail_archive_activation BEFORE UPDATE OF active ON inbound_addresses WHEN OLD.address='source@letters.example.test' BEGIN SELECT RAISE(ABORT,'injected host activation failure'); END",
  );

it('reports a committed failed activation honestly, gates normal services and manual claims, and keeps owner download and Undo usable', async () => {
  const f = await fixture(undefined, true);
  try {
    const before = await archive(await f.post('/api/archive/export'));
    const review = (await f.upload()).json();
    failConfiguredActivation(f.database);
    const response = await f.post(`/api/archive/${review.id}/confirm`, { confirm: true });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'complete', restartRequired: true });
    expect((await f.get('/api/articles/99')).statusCode).toBe(503);
    expect((await f.get('/api/capabilities')).statusCode).toBe(503);
    const receipt = await f.get(`/api/archive/${review.id}`);
    const identity = await f.get('/api/archive/client-state/identity');
    expect(identity.statusCode).toBe(200);
    const epoch = String(identity.headers['x-brew-library-epoch']);
    expect(receipt.json()).toMatchObject({
      status: 'complete',
      canUndo: true,
      restartRequired: true,
    });
    expect((await f.get('/api/archive/recent')).json()).toEqual(receipt.json());
    expect((await f.post(`/api/archive/${review.id}/confirm`, { confirm: true })).json()).toEqual(
      receipt.json(),
    );
    for (const [url, payload] of [
      [`/api/archive/${review.id}/recover`, { epoch, status: 'complete' }],
      ['/api/archive/repair', { epoch, id: 'a'.repeat(32) }],
    ] as const) {
      const blocked = await f.post(url, payload);
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error).toMatch(/Restart Brew/);
    }
    expect((await archive(await f.get(`/api/archive/${review.id}/previous.brew`))).rows).toEqual(
      before.rows,
    );
    const restored = await f.post(`/api/archive/${review.id}/undo`);
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ status: 'undone' });
    expect(restored.json().restartRequired).toBeUndefined();
    expect((await f.get('/api/articles/42')).json().title).toBe('Previous story');
    expect((await archive(await f.post('/api/archive/export'))).rows).toEqual(before.rows);
    expect(JSON.stringify(receipt.json())).not.toContain('archive-fixture-private-signing-key');
  } finally {
    await f.close();
  }
});

for (const newerWrite of [false, true])
  it(`restarts after failed host activation and ${newerWrite ? 'protects a newer personal write' : 'retains conditional Undo'}`, async () => {
    const f = await fixture(undefined, true);
    try {
      const before = await archive(await f.post('/api/archive/export'));
      const review = (await f.upload()).json();
      failConfiguredActivation(f.database);
      const failed = (await f.post(`/api/archive/${review.id}/confirm`, { confirm: true })).json();
      expect(failed.restartRequired).toBe(true);
      const current = openDatabase(f.filename);
      try {
        current.sqlite.exec('DROP TRIGGER fail_archive_activation');
        if (newerWrite) current.sqlite.exec('UPDATE articles SET read_at=5555 WHERE id=99');
      } finally {
        current.close();
      }
      await f.restart();
      const receipt = (await f.get(`/api/archive/${review.id}`)).json();
      expect(receipt.restartRequired).toBeUndefined();
      expect(receipt.canUndo).toBe(!newerWrite);
      expect(receipt.expiresAt).toBe(failed.expiresAt);
      expect((await f.get('/api/articles/99')).json().title).toBe('Imported letter');
      expect((await archive(await f.get(`/api/archive/${review.id}/previous.brew`))).rows).toEqual(
        before.rows,
      );
      const undo = await f.post(`/api/archive/${review.id}/undo`);
      expect(undo.statusCode).toBe(newerWrite ? 409 : 200);
      if (!newerWrite)
        expect((await archive(await f.post('/api/archive/export'))).rows).toEqual(before.rows);
      else
        expect((await f.get('/api/articles/99')).json().readAt).toBe(new Date(5555).toISOString());
    } finally {
      await f.close();
    }
  });
it('reports invalid files, upload limits, bad preferences, cancellation and stale reviews without replacing the live library', async () => {
  const f = await fixture();
  try {
    expect(
      (await f.post('/api/archive/export', { preferences: { constructor: 'unsafe' } })).statusCode,
    ).toBe(400);
    const empty = await f.post('/api/archive/review', {});
    expect(empty.statusCode).toBe(400);
    const review = (await f.upload()).json();
    const cancelled = await f.app.inject({
      method: 'DELETE',
      url: `/api/archive/${review.id}`,
      headers: { origin: 'http://localhost' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect((await f.post(`/api/archive/${review.id}/confirm`, { confirm: true })).statusCode).toBe(
      404,
    );
    const next = (await f.upload()).json();
    expect(
      (await f.app.inject({ method: 'PATCH', url: '/api/articles/42', payload: { read: true } }))
        .statusCode,
    ).toBe(200);
    expect((await f.post(`/api/archive/${next.id}/confirm`, { confirm: true })).statusCode).toBe(
      409,
    );
    expect((await f.app.inject('/api/articles/42')).json().title).toBe('Previous story');
  } finally {
    await f.close();
  }
  const limited = await fixture(512);
  try {
    expect((await limited.upload()).statusCode).toBe(413);
    expect((await limited.app.inject('/api/articles/42')).statusCode).toBe(200);
  } finally {
    await limited.close();
  }
});
