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
async function fixture(incomingState: ArchiveClientState | null = incoming) {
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
    clientState: incomingState ?? undefined,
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
    async review(expectedEpoch?: string, legacy = false) {
      const form = new FormData();
      form.set('file', new Blob([new Uint8Array(bytes)]), 'incoming.brew');
      if (!legacy) form.set('clientProtocol', '1');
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
          ...(expectedEpoch ? { 'x-brew-library-epoch': expectedEpoch } : {}),
        },
        payload: Buffer.from(await upload.arrayBuffer()),
      });
      if (response.statusCode >= 400)
        throw Object.assign(new Error(response.json().error), { status: response.statusCode });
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
it('manual owner recovery atomically retires pending reviews and Undo while preserving newer personal rows and exact backups', async () => {
  const state: ArchiveClientState = { version: 1, entries: [['local', 'brew:theme', 'dark']] };
  const f = await fixture(state);
  try {
    const review = await f.review(),
      beforeRef = await stageClientState(f.client, key(), before, true);
    const pending = await f.request<ArchiveReceipt>(`/api/archive/${review.id}/confirm`, 'POST', {
      confirm: true,
      client: { before: beforeRef },
    });
    const expected = { epoch: pending.clientState!.epoch, status: pending.status };
    const delayedProof = await stageClientState(f.client, key(), state, true);
    const other = await f.review();
    await expect(
      f.request(`/api/archive/${review.id}/recover`, 'POST', {
        ...expected,
        epoch: '0'.repeat(32),
      }),
    ).rejects.toMatchObject({ status: 409 });
    const raw = f.raw();
    try {
      raw.sqlite.prepare('UPDATE articles SET title=? WHERE id=42').run('Newer owner write');
      raw.sqlite.exec(
        `CREATE TRIGGER reject_manual_recovery BEFORE UPDATE OF manifest_json ON __brew_archive_jobs WHEN NEW.id='${review.id}' AND json_extract(NEW.manifest_json,'$.client.recoveryOnly')=1 BEGIN SELECT RAISE(ABORT,'late manual recovery failure'); END`,
      );
      try {
        await expect(
          f.request(`/api/archive/${review.id}/recover`, 'POST', expected),
        ).rejects.toMatchObject({ status: 500 });
        expect(await f.request(`/api/archive/${other.id}`)).toBeNull();
        expect(
          (await f.request<ArchiveReceipt>(`/api/archive/${review.id}`)).clientState?.recoveryOnly,
        ).toBeUndefined();
      } finally {
        raw.sqlite.exec('DROP TRIGGER reject_manual_recovery');
      }
    } finally {
      raw.close();
    }
    const claimed = await f.request<ArchiveReceipt>(
      `/api/archive/${review.id}/recover`,
      'POST',
      expected,
    );
    expect(claimed).toMatchObject({
      canUndo: false,
      clientState: { pending: true, recoveryOnly: true },
    });
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe(
      'Newer owner write',
    );
    await expect(
      f.request(`/api/archive/${other.id}/confirm`, 'POST', {
        confirm: true,
        client: { before: beforeRef },
      }),
    ).rejects.toMatchObject({ status: 404 });
    const fresh = await f.review();
    expect(await f.request(`/api/archive/${review.id}/recover`, 'POST', expected)).toEqual(claimed);
    expect(await f.request(`/api/archive/${fresh.id}`)).toBeNull();
    await f.request(`/api/archive/${fresh.id}`, 'DELETE');
    const restoredRows = f.raw();
    try {
      restoredRows.sqlite.prepare('UPDATE articles SET title=? WHERE id=42').run('Incoming story');
    } finally {
      restoredRows.close();
    }
    await expect(
      f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: delayedProof }),
    ).rejects.toMatchObject({ status: 409 });
    const applied = await stageClientState(f.client, key(), state, true);
    const completed = await f.request<ArchiveReceipt>(
      `/api/archive/${review.id}/acknowledge`,
      'POST',
      { applied },
    );
    expect(completed).toMatchObject({
      canUndo: false,
      clientState: { pending: false, recoveryOnly: true },
    });
    expect(Date.parse(completed.expiresAt)).toBe(f.now());
    await f.reopen();
    expect(await f.request(`/api/archive/${review.id}/recover`, 'POST', expected)).toEqual(
      completed,
    );
    await expect(
      f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: delayedProof }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await readClientState(f.client, beforeRef, true)).toEqual(before);
    expect((await f.previous(review.id)).manifest.clientState?.entries).toEqual(
      before.entries.filter(([scope]) => scope === 'local'),
    );
  } finally {
    await f.close();
  }
});
it('manual recovery rejects stale claims but resumes an interrupted Undo without copying session state', async () => {
  const state: ArchiveClientState = { version: 1, entries: [['local', 'brew:theme', 'dark']] };
  const f = await fixture(state);
  try {
    const review = await f.review(),
      beforeRef = await stageClientState(f.client, key(), before, true);
    await f.request(`/api/archive/${review.id}/confirm`, 'POST', {
      confirm: true,
      client: { before: beforeRef },
    });
    const applied = await stageClientState(f.client, key(), state, true);
    const completed = await f.request<ArchiveReceipt>(
      `/api/archive/${review.id}/acknowledge`,
      'POST',
      { applied },
    );
    const old = { epoch: completed.clientState!.epoch, status: completed.status };
    const undone = await f.request<ArchiveReceipt>(`/api/archive/${review.id}/undo`, 'POST', {
      currentClientState: applied,
    });
    await expect(f.request(`/api/archive/${review.id}/recover`, 'POST', old)).rejects.toMatchObject(
      { status: 409 },
    );
    const claim = await f.request<ArchiveReceipt>(`/api/archive/${review.id}/recover`, 'POST', {
      epoch: undone.clientState!.epoch,
      status: undone.status,
    });
    expect(claim.clientState).toMatchObject({ pending: true, recoveryOnly: true });
    const portable = await stageClientState(
      f.client,
      key(),
      { version: 1, entries: before.entries.filter(([scope]) => scope === 'local') },
      true,
    );
    expect(
      (
        await f.request<ArchiveReceipt>(`/api/archive/${review.id}/acknowledge`, 'POST', {
          applied: portable,
        })
      ).clientState?.pending,
    ).toBe(false);
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe('Previous story');
    expect(await readClientState(f.client, beforeRef, true)).toEqual(before);
  } finally {
    await f.close();
  }
});
it('manual recovery handles the original acknowledgement racing the browser backup without opening Undo again', async () => {
  const state: ArchiveClientState = { version: 1, entries: [['local', 'brew:theme', 'dark']] };
  const f = await fixture(state);
  try {
    const review = await f.review(),
      beforeRef = await stageClientState(f.client, key(), before, true);
    const pending = await f.request<ArchiveReceipt>(`/api/archive/${review.id}/confirm`, 'POST', {
      confirm: true,
      client: { before: beforeRef },
    });
    const applied = await stageClientState(f.client, key(), state, true);
    await f.request(`/api/archive/${review.id}/acknowledge`, 'POST', { applied });
    const claim = await f.request<ArchiveReceipt>(`/api/archive/${review.id}/recover`, 'POST', {
      epoch: pending.clientState!.epoch,
      status: pending.status,
    });
    expect(claim).toMatchObject({
      canUndo: false,
      clientState: { pending: false, recoveryOnly: true },
    });
    expect(Date.parse(claim.expiresAt)).toBe(f.now());
    await expect(
      f.request(`/api/archive/${review.id}/undo`, 'POST', { currentClientState: applied }),
    ).rejects.toMatchObject({ status: 409 });
  } finally {
    await f.close();
  }
});
it('explicit coordination repair rolls back on failure, retains its nonce through cleanup and preserves current browser-library SQL', async () => {
  const state: ArchiveClientState = { version: 1, entries: [['local', 'brew:theme', 'dark']] };
  const f = await fixture(state);
  try {
    const epoch = await f.identity(),
      old = await f.review(),
      nonce = key();
    const raw = f.raw();
    try {
      raw.sqlite.exec(
        `CREATE TRIGGER reject_repair BEFORE INSERT ON __brew_archive_jobs WHEN NEW.id='${nonce}' BEGIN SELECT RAISE(ABORT,'late repair failure'); END`,
      );
      try {
        await expect(
          f.request('/api/archive/repair', 'POST', { id: nonce, epoch }),
        ).rejects.toMatchObject({ status: 500 });
        expect(await f.request(`/api/archive/${old.id}`)).toBeNull();
      } finally {
        raw.sqlite.exec('DROP TRIGGER reject_repair');
      }
    } finally {
      raw.close();
    }
    expect(await f.request('/api/archive/repair', 'POST', { id: nonce, epoch })).toEqual({
      ok: true,
    });
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe('Previous story');
    expect(await f.identity()).toBe(epoch);
    f.advance(3 * 86400000);
    await f.reopen();
    const reopened = f.raw();
    try {
      expect(
        reopened.sqlite.prepare('SELECT kind FROM __brew_archive_jobs WHERE id=?').get(nonce),
      ).toEqual({ kind: 'export' });
    } finally {
      reopened.close();
    }
    await expect(
      f.request(`/api/archive/${old.id}/confirm`, 'POST', { confirm: true }),
    ).rejects.toMatchObject({ status: 404 });
    const fresh = await f.review();
    await f.request('/api/archive/repair', 'POST', { id: nonce, epoch });
    expect(await f.request(`/api/archive/${fresh.id}`)).toBeNull();
    const beforeRef = await stageClientState(f.client, key(), before, true);
    const pending = await f.request<ArchiveReceipt>(`/api/archive/${fresh.id}/confirm`, 'POST', {
      confirm: true,
      client: { before: beforeRef },
    });
    await expect(f.review(epoch)).rejects.toMatchObject({ status: 409 });
    await expect(
      f.request('/api/archive/repair', 'POST', { id: nonce, epoch }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.request('/api/archive/repair', 'POST', { id: key(), epoch: pending.clientState!.epoch }),
    ).rejects.toMatchObject({ status: 409 });
    const applied = await stageClientState(f.client, key(), state, true);
    await f.request(`/api/archive/${fresh.id}/acknowledge`, 'POST', { applied });
    await f.request('/api/archive/repair', 'POST', {
      id: key(),
      epoch: pending.clientState!.epoch,
    });
    expect(
      (await f.request<ArchiveReceipt>(`/api/archive/${fresh.id}`)).clientState?.recoveryOnly,
    ).toBe(true);
    await expect(
      f.request(`/api/archive/${fresh.id}/undo`, 'POST', { currentClientState: applied }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await readClientState(f.client, beforeRef, true)).toEqual(before);
  } finally {
    await f.close();
  }
});
it('coordination repair closes a legacy transfer Undo without changing its rows or losing the previous SQL download', async () => {
  const f = await fixture(null);
  try {
    const review = await f.review(undefined, true);
    const receipt = await f.request<ArchiveReceipt>(`/api/archive/${review.id}/confirm`, 'POST', {
      confirm: true,
    });
    expect(receipt.clientState).toBeUndefined();
    await f.request('/api/archive/repair', 'POST', { id: key(), epoch: await f.identity() });
    expect(await f.request(`/api/archive/${review.id}`)).toMatchObject({ canUndo: false });
    await expect(f.request(`/api/archive/${review.id}/undo`, 'POST', {})).rejects.toMatchObject({
      status: 409,
    });
    expect((await f.request<{ title: string }>('/api/articles/42')).title).toBe('Incoming story');
    expect((await f.previous(review.id)).manifest.version).toBe(1);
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
