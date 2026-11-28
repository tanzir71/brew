import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createApp } from './src/app.js';
import { openDatabase } from './src/db/database.js';
import { exportNodeArchive, inspectNodeArchive } from './src/ports/archive.js';
import {
  stageClientState,
  readClientState,
  type ArchiveClientState,
  type ClientStatePort,
} from '../../packages/core/src/archive-client-state.js';
import type { ArchiveReceipt, ArchiveReview } from '../../packages/core/src/archive.js';

const key = () => randomBytes(16).toString('hex');
const incoming: ArchiveClientState = {
  version: 1,
  entries: [
    [
      'local',
      'brew:saved-searches',
      JSON.stringify([{ id: 'saved', name: '私の検索', query: 'λ😀\0'.repeat(20000) }]),
    ],
    ['local', 'brew:theme', 'dark'],
  ],
};
const before: ArchiveClientState = {
  version: 1,
  entries: [
    ['local', 'brew:density:feed:42', 'title'],
    ['local', 'brew:saved-searches', '[{"id":"old","name":"Before","query":"title:previous"}]'],
    ['local', 'brew:theme', 'light'],
    ['session', 'brew:saved-search-undo', '{"expiresAt":123,"search":"recover"}'],
  ],
};
async function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'brew-client-workflow-')),
    filename = path.join(directory, 'library.db');
  const database = openDatabase(filename),
    source = openDatabase(':memory:');
  database.sqlite.exec(
    "INSERT INTO feeds(id,url,title) VALUES(1,'https://old.test/feed','Previous');INSERT INTO articles(id,feed_id,guid,title,url,published_at,hash) VALUES(42,1,'before','Previous story','https://old.test/story',1000,'before');",
  );
  source.sqlite.exec(
    "INSERT INTO feeds(id,url,title) VALUES(1,'https://new.test/feed','Incoming');INSERT INTO articles(id,feed_id,guid,title,url,published_at,hash) VALUES(42,1,'after','Incoming story','https://new.test/story',1000,'after');",
  );
  let stamp = Date.now();
  const bytes = await exportNodeArchive(source, {
    createdAt: new Date(stamp).toISOString(),
    clientState: incoming,
  });
  source.close();
  let app = await createApp({ database, logger: false, clock: { now: () => new Date(stamp) } });
  await app.ready();
  const request = async <T>(url: string, method = 'GET', payload?: unknown): Promise<T> => {
    const response = await app.inject({
      url,
      method: method as 'GET' | 'POST' | 'PUT' | 'DELETE',
      headers: { origin: 'http://localhost' },
      ...(payload === undefined ? {} : { payload }),
    });
    const result = response.json();
    if (response.statusCode >= 400)
      throw Object.assign(new Error(result.error), { status: response.statusCode });
    return result;
  };
  const client: ClientStatePort = {
    begin: (id, metadata) => request('/api/archive/client-state/' + id, 'POST', metadata),
    put: (id, start, pieces) =>
      request('/api/archive/client-state/' + id, 'PUT', { start, pieces }),
    status: (id) => request('/api/archive/client-state/' + id),
    page: (id, start = 0, limit = 8) =>
      request(`/api/archive/client-state/${id}/pieces?start=${start}&limit=${limit}`),
  };
  return {
    request,
    client,
    advance: (value: number) => {
      stamp += value;
    },
    now: () => stamp,
    async identity(expectedEpoch?: string) {
      const response = await app.inject({
        url: '/api/archive/client-state/identity',
        headers: expectedEpoch ? { 'x-brew-library-epoch': expectedEpoch } : {},
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.json()).toEqual({});
      return response.headers['x-brew-library-epoch'] as string;
    },
    async review() {
      const form = new FormData();
      form.set('file', new Blob([new Uint8Array(bytes)]), 'incoming.brew');
      form.set('clientProtocol', '1');
      const upload = new Request('http://localhost/api/archive/review', {
        method: 'POST',
        body: form,
      });
      const response = await app.inject({
        url: '/api/archive/review',
        method: 'POST',
        headers: {
          origin: 'http://localhost',
          'content-type': upload.headers.get('content-type')!,
        },
        payload: Buffer.from(await upload.arrayBuffer()),
      });
      expect(response.statusCode).toBe(200);
      return response.json<ArchiveReview>();
    },
    async previous(id: string) {
      const response = await app.inject('/api/archive/' + id + '/previous.brew');
      expect(response.statusCode).toBe(200);
      return inspectNodeArchive(response.rawPayload);
    },
    async export(ref: string) {
      const response = await app.inject({
        url: '/api/archive/export',
        method: 'POST',
        headers: { origin: 'http://localhost' },
        payload: { clientState: ref },
      });
      expect(response.statusCode).toBe(200);
      return inspectNodeArchive(response.rawPayload);
    },
    async reopen() {
      await app.close();
      app = await createApp({
        database: openDatabase(filename),
        logger: false,
        clock: { now: () => new Date(stamp) },
      });
      await app.ready();
    },
    raw() {
      return openDatabase(filename);
    },
    async close() {
      await app.close();
      const absolute = path.resolve(directory);
      if (
        path.dirname(absolute) !== path.resolve(tmpdir()) ||
        !path.basename(absolute).startsWith('brew-client-workflow-')
      )
        throw new Error('Unexpected client test directory.');
      rmSync(absolute, { recursive: true });
    },
  };
}
it('the actual Node API binds complete browser data, reopens pending recovery, starts Undo at acknowledgement and restores exact before data', async () => {
  const f = await fixture();
  try {
    const review = await f.review();
    expect(review.client?.incoming).toMatch(/^[a-f0-9]{32}$/);
    const exported = await f.export(review.client!.incoming!);
    expect(exported.manifest.version).toBe(2);
    expect(exported.manifest.clientState).toEqual(incoming);
    const beforeRef = await stageClientState(f.client, key(), before, true);
    const confirmation = { confirm: true, client: { before: beforeRef } };
    const receipt = await f.request<ArchiveReceipt>(
      `/api/archive/${review.id}/confirm`,
      'POST',
      confirmation,
    );
    expect(receipt.clientState).toMatchObject({ ref: review.client!.incoming, pending: true });
    await expect(
      f.client.begin(key(), {
        bytes: 26,
        entries: 0,
        recovery: true,
        expectedEpoch: '0'.repeat(32),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe('Incoming story');
    f.advance(120000);
    await f.reopen();
    expect(await f.request(`/api/archive/${review.id}/confirm`, 'POST', confirmation)).toEqual(
      receipt,
    );
    const bad = await stageClientState(
      f.client,
      key(),
      { version: 1, entries: [['local', 'brew:theme', 'wrong']] },
      true,
    );
    await expect(
      f.request(`/api/archive/${review.id}/acknowledge`, 'POST', { applied: bad }),
    ).rejects.toMatchObject({ status: 409 });
    const applied = await stageClientState(f.client, key(), incoming, true);
    const acknowledged = await f.request<ArchiveReceipt>(
      `/api/archive/${review.id}/acknowledge`,
      'POST',
      { applied },
    );
    expect(acknowledged.clientState?.pending).toBe(false);
    expect(Date.parse(acknowledged.expiresAt)).toBe(f.now() + 30000);
    expect(await f.request(`/api/archive/${review.id}/acknowledge`, 'POST', { applied })).toEqual(
      acknowledged,
    );
    const equivalent = await stageClientState(f.client, key(), incoming, true);
    expect(
      await f.request(`/api/archive/${review.id}/acknowledge`, 'POST', { applied: equivalent }),
    ).toEqual(acknowledged);
    const newerSession = await stageClientState(
      f.client,
      key(),
      {
        version: 1,
        entries: [...incoming.entries, ['session', 'brew:saved-search-undo', 'newer session edit']],
      },
      true,
    );
    await expect(
      f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: newerSession }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: bad }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      await f.request(`/api/archive/${review.id}?currentClientState=${bad}`, 'DELETE'),
    ).toEqual({ ok: true });
    expect(
      await f.request(`/api/archive/${review.id}?currentClientState=${bad}`, 'DELETE'),
    ).toEqual({ ok: true });
    await expect(
      f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: bad }),
    ).rejects.toMatchObject({ status: 409 });
    const previous = await f.previous(review.id);
    expect(previous.manifest.version).toBe(2);
    expect(previous.manifest.clientState?.entries).toEqual(
      before.entries.filter((entry) => entry[0] === 'local'),
    );
    const undone = await f.request<ArchiveReceipt>(`/api/archive/${review.id}/undo`, 'POST', {
      currentClientState: applied,
    });
    expect(undone.clientState).toMatchObject({ ref: beforeRef, pending: true });
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe('Previous story');
    expect(await readClientState(f.client, beforeRef, true)).toEqual(before);
    const restored = await stageClientState(f.client, key(), before, true);
    const finished = await f.request<ArchiveReceipt>(
      `/api/archive/${review.id}/acknowledge`,
      'POST',
      { applied: restored },
    );
    expect(finished.clientState?.pending).toBe(false);
    expect(finished.canUndo).toBe(false);
    expect(Date.parse(finished.expiresAt)).toBe(f.now());
    await f.reopen();
    expect(await f.request('/api/archive/recent')).toEqual(finished);
  } finally {
    await f.close();
  }
});
it('cancels only a pre-acknowledgement Undo proof and completes browser application without replacing newer SQL', async () => {
  const f = await fixture();
  try {
    const oldEpoch = await f.identity(),
      review = await f.review();
    const beforeRef = await stageClientState(f.client, key(), before, true);
    const confirmation = { confirm: true, client: { before: beforeRef } };
    const pending = await f.request<ArchiveReceipt>(
      `/api/archive/${review.id}/confirm`,
      'POST',
      confirmation,
    );
    expect(await f.identity(oldEpoch)).toBe(pending.clientState!.epoch);
    expect(pending.clientState!.epoch).not.toBe(oldEpoch);
    const proof = await stageClientState(f.client, key(), before, true);
    const raw = f.raw();
    raw.sqlite.exec("UPDATE articles SET title='Newer write' WHERE id=42");
    raw.close();
    await expect(
      f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: proof }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.request(`/api/archive/${review.id}?currentClientState=${beforeRef}`, 'DELETE'),
    ).rejects.toMatchObject({ status: 409 });
    await f.request(`/api/archive/${review.id}?currentClientState=${proof}`, 'DELETE');
    await f.reopen();
    await f.request(`/api/archive/${review.id}?currentClientState=${proof}`, 'DELETE');
    await expect(stageClientState(f.client, proof, before, true)).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: proof }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (await f.request<ArchiveReceipt>(`/api/archive/${review.id}/confirm`, 'POST', confirmation))
        .clientState?.pending,
    ).toBe(true);
    const applied = await stageClientState(f.client, key(), incoming, true);
    const done = await f.request<ArchiveReceipt>(`/api/archive/${review.id}/acknowledge`, 'POST', {
      applied,
    });
    expect(done.clientState?.pending).toBe(false);
    expect(done.canUndo).toBe(false);
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe('Newer write');
    const restoredRows = f.raw();
    restoredRows.sqlite.exec("UPDATE articles SET title='Incoming story' WHERE id=42");
    restoredRows.close();
    expect((await f.request<ArchiveReceipt>(`/api/archive/${review.id}`)).canUndo).toBe(true);
    await expect(
      f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: proof }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe('Incoming story');
    expect((await f.previous(review.id)).manifest.clientState?.entries).toEqual(
      before.entries.filter(([scope]) => scope === 'local'),
    );
  } finally {
    await f.close();
  }
});
it('retires obsolete Undo proofs across another import without touching either linked recovery snapshots or the current library', async () => {
  const f = await fixture();
  try {
    const first = await f.review(),
      beforeRef = await stageClientState(f.client, key(), before, true);
    await f.request(`/api/archive/${first.id}/confirm`, 'POST', {
      confirm: true,
      client: { before: beforeRef },
    });
    const applied = await stageClientState(f.client, key(), incoming, true);
    const acknowledged = await f.request<ArchiveReceipt>(
      `/api/archive/${first.id}/acknowledge`,
      'POST',
      { applied },
    );
    const oldProof = await stageClientState(f.client, key(), incoming, true),
      missingProof = key();
    const second = await f.review(),
      secondBefore = await stageClientState(f.client, key(), incoming, true);
    const current = await f.request<ArchiveReceipt>(`/api/archive/${second.id}/confirm`, 'POST', {
      confirm: true,
      client: { before: secondBefore },
    });
    expect(current.clientState!.epoch).not.toBe(acknowledged.clientState!.epoch);
    for (const proof of [oldProof, missingProof]) {
      await f.request(`/api/archive/${first.id}?currentClientState=${proof}`, 'DELETE');
      await f.reopen();
      await f.request(`/api/archive/${first.id}?currentClientState=${proof}`, 'DELETE');
      await expect(stageClientState(f.client, proof, incoming, true)).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        f.request(`/api/archive/${first.id}/undo`, 'POST', { currentClientState: proof }),
      ).rejects.toMatchObject({ status: 409 });
    }
    expect(await f.identity(acknowledged.clientState!.epoch)).toBe(current.clientState!.epoch);
    expect(await f.request(`/api/archive/${second.id}`)).toEqual(current);
    expect(await readClientState(f.client, beforeRef, true)).toEqual(before);
    expect(await readClientState(f.client, secondBefore, true)).toEqual(incoming);
    await expect(
      f.request(`/api/archive/${first.id}?currentClientState=${applied}`, 'DELETE'),
    ).rejects.toMatchObject({ status: 409 });
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe('Incoming story');
  } finally {
    await f.close();
  }
});
it('acknowledges only exact full or local-only Undo snapshots across reopen and scope-equivalent retries', async () => {
  const f = await fixture();
  try {
    const review = await f.review();
    const beforeRef = await stageClientState(f.client, key(), before, true);
    await f.request(`/api/archive/${review.id}/confirm`, 'POST', {
      confirm: true,
      client: { before: beforeRef },
    });
    const portableBefore = {
      version: 1 as const,
      entries: before.entries.filter(([scope]) => scope === 'local'),
    };
    const pendingProof = await stageClientState(f.client, key(), portableBefore, true);
    // A different tab can safely recover pending Undo without borrowing the original session value.
    await f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: pendingProof });
    const restored = await stageClientState(f.client, key(), portableBefore, true);
    const wrong = await stageClientState(
      f.client,
      key(),
      {
        version: 1,
        entries: [...portableBefore.entries, ['session', 'brew:saved-search-undo', 'foreign']],
      },
      true,
    );
    await expect(
      f.request(`/api/archive/${review.id}/acknowledge`, 'POST', { applied: wrong }),
    ).rejects.toMatchObject({ status: 409 });
    const completed = await f.request<ArchiveReceipt>(
      `/api/archive/${review.id}/acknowledge`,
      'POST',
      { applied: restored },
    );
    expect(completed.clientState?.pending).toBe(false);
    await f.reopen();
    const original = await stageClientState(f.client, key(), before, true);
    expect(
      await f.request(`/api/archive/${review.id}/acknowledge`, 'POST', { applied: original }),
    ).toEqual(completed);
    expect(await readClientState(f.client, beforeRef, true)).toEqual(before);
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe('Previous story');
    await expect(
      f.request(`/api/archive/${review.id}/acknowledge`, 'POST', { applied: wrong }),
    ).rejects.toMatchObject({ status: 409 });
  } finally {
    await f.close();
  }
});
it('browser-data acknowledgement and its Undo deadline roll back together after a late native failure', async () => {
  const f = await fixture();
  try {
    const review = await f.review(),
      beforeRef = await stageClientState(f.client, key(), before, true);
    const pending = await f.request<ArchiveReceipt>(`/api/archive/${review.id}/confirm`, 'POST', {
      confirm: true,
      client: { before: beforeRef },
    });
    const applied = await stageClientState(f.client, key(), incoming, true),
      raw = f.raw();
    try {
      raw.sqlite.exec(
        "CREATE TRIGGER reject_client_ack BEFORE UPDATE OF expires_at ON __brew_archive_jobs WHEN NEW.kind='import' BEGIN SELECT RAISE(ABORT,'late acknowledgement failure'); END",
      );
    } finally {
      raw.close();
    }
    await expect(
      f.request(`/api/archive/${review.id}/acknowledge`, 'POST', { applied }),
    ).rejects.toMatchObject({ status: 500 });
    expect(await f.request(`/api/archive/${review.id}`)).toEqual(pending);
    const cleanup = f.raw();
    try {
      cleanup.sqlite.exec('DROP TRIGGER reject_client_ack');
    } finally {
      cleanup.close();
    }
    expect(
      (
        await f.request<ArchiveReceipt>(`/api/archive/${review.id}/acknowledge`, 'POST', {
          applied,
        })
      ).clientState?.pending,
    ).toBe(false);
  } finally {
    await f.close();
  }
});
