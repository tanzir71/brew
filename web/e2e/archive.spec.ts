import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../../targets/node/src/app';
import { openDatabase } from '../../targets/node/src/db/database';
import { exportNodeArchive, inspectNodeArchive } from '../../targets/node/src/ports/archive';
import {
  stageClientState,
  type ArchiveClientState,
  type ClientStatePort,
} from '../../packages/core/src/archive-client-state';
import type { ArchiveReceipt, ArchiveReview } from '../../packages/core/src/archive';

async function instance(clientState?: ArchiveClientState) {
  const directory = await mkdtemp(path.join(tmpdir(), 'brew-archive-ui-'));
  const filename = path.join(directory, 'library.db'),
    database = openDatabase(filename),
    source = openDatabase(':memory:');
  database.sqlite.exec(
    "INSERT INTO feeds(id,url,title) VALUES(1,'https://previous.test','Previous feed');INSERT INTO articles(id,feed_id,guid,url,title,content_html,published_at,hash) VALUES(42,1,'previous','https://previous.test/story','Previous story','<p>Previous text</p>',1000,'previous');",
  );
  const unsafe =
    '<p>Kept story text.</p><img src="/figma/read/lead-light.svg" onload="globalThis.__archiveExecuted=true"><a href="javascript:globalThis.__archiveExecuted=true">Unsafe link</a><svg onload="globalThis.__archiveExecuted=true"><script>globalThis.__archiveExecuted=true</script></svg>';
  source.sqlite
    .prepare('INSERT INTO feeds(id,url,title,kind) VALUES(?,?,?,?)')
    .run(1, 'https://source.test', 'Imported feed', 'rss');
  source.sqlite
    .prepare('INSERT INTO feeds(id,url,title,kind) VALUES(?,?,?,?)')
    .run(2, 'mailto:private@example.test', 'Private sender', 'newsletter');
  const insert = source.sqlite.prepare(
    'INSERT INTO articles(id,feed_id,guid,url,title,summary_html,content_html,raw_html,published_at,hash) VALUES(?,?,?,?,?,?,?,?,?,?)',
  );
  insert.run(
    42,
    1,
    'imported',
    'javascript:globalThis.__archiveExecuted=true',
    'Imported story',
    unsafe,
    unsafe,
    '<p>Exact original story</p>',
    Date.now(),
    'imported',
  );
  insert.run(
    43,
    2,
    'letter',
    'https://source.test/letter',
    'Private letter',
    unsafe,
    unsafe,
    '<p>Exact private original</p><script>not executed</script>',
    Date.now(),
    'letter',
  );
  const bytes = Buffer.from(
    await exportNodeArchive(source, {
      createdAt: new Date().toISOString(),
      preferences: { theme: 'dark' },
      clientState,
    }),
  );
  source.close();
  const app = await createApp({ database, serveWeb: true, logger: false });
  const origin = await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    origin,
    filename,
    bytes,
    unsafe,
    close: async () => {
      await app.close();
      const absolute = path.resolve(directory);
      if (
        path.dirname(absolute) !== path.resolve(tmpdir()) ||
        !path.basename(absolute).startsWith('brew-archive-ui-')
      )
        throw new Error('Unexpected archive directory.');
      await rm(absolute, { recursive: true });
    },
  };
}
async function replaceThroughOwnerApi(
  page: Page,
  origin: string,
  buffer: Buffer,
  state: ArchiveClientState,
) {
  let epoch = (await page.request.get(origin + '/api/archive/client-state/identity')).headers()[
    'x-brew-library-epoch'
  ]!;
  const headers = () => ({ origin, 'x-brew-library-epoch': epoch });
  const request = async (url: string, data?: unknown) => {
    const response =
      data === undefined
        ? await page.request.get(origin + url, { headers: headers() })
        : await page.request.post(origin + url, { headers: headers(), data });
    expect(response.status()).toBe(200);
    return response.json();
  };
  const port: ClientStatePort = {
    begin: (id, metadata) => request('/api/archive/client-state/' + id, metadata),
    put: async (id, start, pieces) => {
      const response = await page.request.put(origin + '/api/archive/client-state/' + id, {
        headers: headers(),
        data: { start, pieces },
      });
      expect(response.status()).toBe(200);
      return response.json();
    },
    status: (id) => request('/api/archive/client-state/' + id),
    page: (id, start = 0, limit = 8) =>
      request(`/api/archive/client-state/${id}/pieces?start=${start}&limit=${limit}`),
  };
  const uploaded = await page.request.post(origin + '/api/archive/review', {
    headers: headers(),
    multipart: {
      clientProtocol: '1',
      file: { name: 'next.brew', mimeType: 'application/vnd.brew+zip', buffer },
    },
  });
  expect(uploaded.status()).toBe(200);
  const review = (await uploaded.json()) as ArchiveReview;
  const before = await stageClientState(
    port,
    crypto.randomUUID().replaceAll('-', ''),
    { version: 1, entries: [] },
    true,
  );
  const receipt = (await request(`/api/archive/${review.id}/confirm`, {
    confirm: true,
    client: { before },
  })) as ArchiveReceipt;
  epoch = receipt.clientState!.epoch;
  const applied = await stageClientState(
    port,
    crypto.randomUUID().replaceAll('-', ''),
    state,
    true,
  );
  await request(`/api/archive/${review.id}/acknowledge`, { applied });
  const changed = await page.request.patch(origin + '/api/articles/42', {
    headers: headers(),
    data: { read: true },
  });
  expect(changed.status()).toBe(200);
  return receipt;
}
for (const action of ['confirm', 'undo'] as const)
  test(`an obsolete ${action} recovery preserves browser data and cannot replace a newer library`, async ({
    page,
  }) => {
    const incoming: ArchiveClientState = {
      version: 1,
      entries: [
        ['local', 'brew:saved-searches', '[{"id":"incoming","name":"Incoming","query":"after"}]'],
        ['local', 'brew:theme', 'dark'],
      ],
    };
    const f = await instance(incoming);
    try {
      await page.goto(f.origin + '/settings/runs');
      await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
      await page.evaluate(() => {
        localStorage.setItem(
          'brew:saved-searches',
          '[{"id":"before","name":"Before","query":"private before"}]',
        );
        localStorage.setItem('brew:theme', 'light');
      });
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      await page.getByLabel('Brew archive', { exact: true }).setInputFiles({
        name: 'first.brew',
        mimeType: 'application/vnd.brew+zip',
        buffer: f.bytes,
      });
      await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
      await page.evaluate((action) => {
        const delegate = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (action === 'undo' && /\/api\/archive\/[^/]+\/undo$/.test(url)) {
            sessionStorage.setItem('paused-old-transfer', 'yes');
            return new Promise<Response>(() => {});
          }
          const response = await delegate(input, init);
          if (action === 'confirm' && /\/api\/archive\/[^/]+\/confirm$/.test(url)) {
            sessionStorage.setItem('paused-old-transfer', 'yes');
            return new Promise<Response>(() => {});
          }
          return response;
        };
      }, action);
      await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
      if (action === 'undo') {
        await expect(page.getByRole('button', { name: 'Undo import', exact: true })).toBeVisible();
        // Confirmation reloaded the document; install the Undo pause in this current view.
        await page.evaluate(() => {
          const delegate = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const url = input instanceof Request ? input.url : String(input);
            if (/\/api\/archive\/[^/]+\/undo$/.test(url)) {
              sessionStorage.setItem('paused-old-transfer', 'yes');
              return new Promise<Response>(() => {});
            }
            return delegate(input, init);
          };
        });
        await page.getByRole('button', { name: 'Undo import', exact: true }).click();
      }
      await page.waitForFunction(() => sessionStorage.getItem('paused-old-transfer') === 'yes');
      const intent = (await page.evaluate(() =>
        JSON.parse(localStorage.getItem('brew:client-transfer')!),
      )) as { id: string; before?: string; incoming?: string; current?: string };
      const raw = await page.evaluate(() => [
        localStorage.getItem('brew:saved-searches'),
        localStorage.getItem('brew:theme'),
      ]);
      const newer = await replaceThroughOwnerApi(page, f.origin, f.bytes, incoming);
      if (action === 'undo') {
        // Retention cleanup can remove the old receipt while its originating tab is still open.
        const cleanup = openDatabase(f.filename);
        try {
          cleanup.sqlite.prepare('DELETE FROM __brew_archive_jobs WHERE id=?').run(intent.id);
        } finally {
          cleanup.close();
        }
      }
      await page.reload();
      await expect(page.getByRole('alert')).toContainText('library state changed');
      expect(
        await page.evaluate(() => [
          localStorage.getItem('brew:saved-searches'),
          localStorage.getItem('brew:theme'),
        ]),
      ).toEqual(raw);
      await expect(page.getByRole('button', { name: 'Import', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: 'Open current library', exact: true }).click();
      await expect(
        page.getByRole('heading', { name: 'This library has changed', exact: true }),
      ).toBeVisible();
      expect(await page.evaluate(() => localStorage.getItem('brew:client-transfer'))).toBeNull();
      expect(
        await page.evaluate(() => [
          localStorage.getItem('brew:saved-searches'),
          localStorage.getItem('brew:theme'),
        ]),
      ).toEqual(raw);
      const late = await page.request.post(`${f.origin}/api/archive/${intent.id}/${action}`, {
        headers: { origin: f.origin },
        data:
          action === 'undo'
            ? { currentClientState: intent.current }
            : { confirm: true, client: { before: intent.before, incoming: intent.incoming } },
      });
      expect(late.status()).toBe(action === 'undo' ? 404 : 200);
      expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
        title: 'Imported story',
        readAt: expect.any(String),
      });
      expect(
        (await (await page.request.get(`${f.origin}/api/archive/${newer.id}`)).json()).clientState
          .pending,
      ).toBe(false);
      await page.getByRole('button', { name: 'Keep my display preferences', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
      expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
        title: 'Imported story',
        readAt: expect.any(String),
      });
    } finally {
      await f.close();
    }
  });
test('a rejected pre-acknowledgement Undo returns to client application while retaining newer SQL', async ({
  page,
}) => {
  const incoming: ArchiveClientState = {
    version: 1,
    entries: [
      ['local', 'brew:saved-searches', '[{"id":"incoming","name":"Incoming","query":"after"}]'],
      ['local', 'brew:theme', 'dark'],
    ],
  };
  const f = await instance(incoming);
  try {
    await page.addInitScript(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (
          this === localStorage &&
          key === 'brew:saved-searches' &&
          sessionStorage.getItem('fail-application') === 'yes'
        ) {
          write.call(sessionStorage, 'fail-application', 'consumed');
          throw new DOMException('Injected application failure', 'QuotaExceededError');
        }
        return write.call(this, key, value);
      };
    });
    await page.goto(f.origin + '/settings/runs');
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    await page.evaluate(() => {
      localStorage.setItem(
        'brew:saved-searches',
        '[{"id":"before","name":"Before","query":"previous"}]',
      );
      localStorage.setItem('brew:theme', 'light');
    });
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page.getByLabel('Brew archive', { exact: true }).setInputFiles({
      name: 'incoming.brew',
      mimeType: 'application/vnd.brew+zip',
      buffer: f.bytes,
    });
    await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
    await page.evaluate(() => sessionStorage.setItem('fail-application', 'yes'));
    await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('previous browser data was restored');
    const pendingIntent = (await page.evaluate(() =>
      JSON.parse(localStorage.getItem('brew:client-transfer')!),
    )) as { id: string };
    await page.route(`${f.origin}/api/archive/${pendingIntent.id}`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), restartRequired: true },
      });
    });
    await page.getByRole('button', { name: 'Retry recovery', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('could not reopen');
    await expect(
      page.getByRole('button', { name: 'Open current library', exact: true }),
    ).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('brew:client-transfer'))).not.toBeNull();
    await page.unroute(`${f.origin}/api/archive/${pendingIntent.id}`);
    const epoch = (
      await page.request.get(f.origin + '/api/archive/client-state/identity')
    ).headers()['x-brew-library-epoch']!;
    expect(
      (
        await page.request.patch(f.origin + '/api/articles/42', {
          headers: { origin: f.origin, 'x-brew-library-epoch': epoch },
          data: { read: true },
        })
      ).status(),
    ).toBe(200);
    await page.getByRole('button', { name: 'Undo import', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('library changed after import');
    const intent = (await page.evaluate(() =>
      JSON.parse(localStorage.getItem('brew:client-transfer')!),
    )) as { id: string; current: string };
    await page.getByRole('button', { name: 'Keep current library', exact: true }).click();
    const result = page.getByRole('region', { name: 'Library transfer result', exact: true });
    await expect(result).toContainText('Library imported.');
    expect(await page.evaluate(() => localStorage.getItem('brew:saved-searches'))).toBe(
      incoming.entries[0]![2],
    );
    expect(await page.evaluate(() => localStorage.getItem('brew:client-transfer'))).toBeNull();
    expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
      title: 'Imported story',
      readAt: expect.any(String),
    });
    await expect(result.getByRole('button', { name: 'Undo import', exact: true })).toHaveCount(0);
    const late = await page.request.post(`${f.origin}/api/archive/${intent.id}/undo`, {
      headers: { origin: f.origin },
      data: { currentClientState: intent.current },
    });
    expect(late.status()).toBe(409);
  } finally {
    await f.close();
  }
});

test('a lost review-cancellation response can be retried without reviving its old confirmation', async ({
  page,
}) => {
  const f = await instance({ version: 1, entries: [['local', 'brew:theme', 'dark']] });
  try {
    await page.goto(f.origin + '/settings/runs');
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page.getByLabel('Brew archive', { exact: true }).setInputFiles({
      name: 'cancel.brew',
      mimeType: 'application/vnd.brew+zip',
      buffer: f.bytes,
    });
    await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
    expect(
      (await page.request.patch(f.origin + '/api/articles/42', { data: { read: true } })).status(),
    ).toBe(200);
    await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('library changed after this review');
    const intent = (await page.evaluate(() =>
      JSON.parse(localStorage.getItem('brew:client-transfer')!),
    )) as { id: string; before: string; incoming: string };
    let cancellations = 0;
    await page.route(`${f.origin}/api/archive/${intent.id}`, async (route) => {
      if (route.request().method() === 'DELETE' && cancellations++ === 0) {
        const result = await route.fetch();
        expect(result.status()).toBe(200);
        await route.abort('failed');
      } else await route.continue();
    });
    const cancellationFailed = page.waitForEvent('requestfailed', {
      predicate: (request) =>
        request.method() === 'DELETE' && request.url() === `${f.origin}/api/archive/${intent.id}`,
    });
    await page.getByRole('button', { name: 'Cancel import', exact: true }).click();
    await cancellationFailed;
    await expect(page.getByRole('alert')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('brew:client-transfer'))).not.toBeNull();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Cancel import', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel import', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    expect(await page.evaluate(() => localStorage.getItem('brew:client-transfer'))).toBeNull();
    expect(cancellations).toBe(2);
    const late = await page.request.post(`${f.origin}/api/archive/${intent.id}/confirm`, {
      headers: { origin: f.origin },
      data: { confirm: true, client: { before: intent.before, incoming: intent.incoming } },
    });
    expect(late.status()).toBe(404);
    expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
      title: 'Previous story',
      readAt: expect.any(String),
    });
  } finally {
    await f.close();
  }
});

for (const choice of ['imported', 'preferences'] as const)
  test(`a separate profile adopts ${choice} browser data without stale IDs or losing its recovery copy`, async ({
    page,
  }) => {
    const incoming: ArchiveClientState = {
      version: 1,
      entries: [
        [
          'local',
          'brew:saved-searches',
          '[{"id":"source","name":"Imported search","query":"feed:1 imported"}]',
        ],
        ['local', 'brew:theme', 'dark'],
        ['local', 'brew:density:feed:1', 'title'],
        ['local', 'brew:reading-prefs', '{"font":"sans","future":"imported"}'],
      ],
    };
    const f = await instance(incoming);
    const profile = await page.context().browser()!.newContext();
    try {
      const other = await profile.newPage();
      await other.addInitScript(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          if (localStorage.getItem('fail-profile-backup') === 'yes')
            throw new DOMException('Injected browser recovery quota failure', 'QuotaExceededError');
          return put.apply(this, args);
        };
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (
            this === localStorage &&
            key === 'brew:saved-searches' &&
            sessionStorage.getItem('fail-profile-apply') === 'yes'
          ) {
            write.call(sessionStorage, 'fail-profile-apply', 'consumed');
            throw new DOMException(
              'Injected profile application quota failure',
              'QuotaExceededError',
            );
          }
          return write.call(this, key, value);
        };
      });
      await other.goto(f.origin + '/settings/runs');
      await expect(other.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
      const oldEpoch = await other.evaluate(() => localStorage.getItem('brew:client-library'));
      expect(oldEpoch).toMatch(/^[a-f0-9]{32}$/);
      const oldSearch = JSON.stringify([
        { id: 'old', name: 'Previous profile search', query: 'feed:1 old\0 λ😀 ' + '\ud800' },
      ]);
      const session = JSON.stringify({
        search: { id: 'old-deleted', name: 'Deleted here', query: 'old private' },
        index: 0,
        expiresAt: Date.now() + 86400000,
      });
      const before = [
        ['brew:saved-searches', oldSearch],
        ['brew:theme', 'light'],
        ['brew:reading-prefs', '{"font":"serif","future":"keep raw"}'],
        ['brew:density:feed:1', 'card'],
        ['brew:last-brew', '1'],
        ['brew:last-export', '2026-11-01T00:00:00.000Z'],
      ];
      await other.evaluate(
        ({ before, session }) => {
          for (const [key, value] of before) localStorage.setItem(key!, value!);
          sessionStorage.setItem('brew:saved-search-undo', session);
          localStorage.setItem('brew:relay-token', 'private-profile-token');
          localStorage.setItem('unrelated', 'keep unrelated');
        },
        { before, session },
      );
      await page.goto(f.origin + '/settings/runs');
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      await page.getByLabel('Brew archive', { exact: true }).setInputFiles({
        name: 'profile.brew',
        mimeType: 'application/vnd.brew+zip',
        buffer: f.bytes,
      });
      await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
      await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
      const result = page.getByRole('region', { name: 'Library transfer result', exact: true });
      await expect(result.getByRole('button', { name: 'Undo import', exact: true })).toBeEnabled();
      if (choice === 'preferences') {
        await other.route('**/api/capabilities', (route) =>
          route.fulfill({ status: 503, json: { error: 'Injected capability failure' } }),
        );
        await other.reload();
        await expect(
          other.getByRole('heading', { name: 'Could not open Brew', exact: true }),
        ).toBeVisible();
        await expect(other.getByRole('button', { name: 'Import', exact: true })).toHaveCount(0);
        expect(await other.evaluate(() => localStorage.getItem('brew:saved-searches'))).toBe(
          oldSearch,
        );
        await other.unroute('**/api/capabilities');
        await other.getByRole('button', { name: 'Try again', exact: true }).click();
      } else await other.reload();
      await expect(
        other.getByRole('heading', { name: 'This library has changed', exact: true }),
      ).toBeVisible();
      expect(await other.evaluate(() => localStorage.getItem('brew:saved-searches'))).toBe(
        oldSearch,
      );
      await expect(other.getByRole('button', { name: 'Import', exact: true })).toHaveCount(0);
      expect(
        (await new AxeBuilder({ page: other }).analyze()).violations.filter((item) =>
          ['serious', 'critical'].includes(item.impact ?? ''),
        ),
      ).toEqual([]);
      const adopt = other.getByRole('button', {
        name: choice === 'imported' ? 'Use imported browser data' : 'Keep my display preferences',
        exact: true,
      });
      if (choice === 'preferences') {
        await other.evaluate(() => localStorage.setItem('fail-profile-backup', 'yes'));
        await adopt.click();
        await expect(other.getByRole('alert')).toContainText(
          'Injected browser recovery quota failure',
        );
        expect(
          await other.evaluate(() => [
            localStorage.getItem('brew:client-library'),
            localStorage.getItem('brew:saved-searches'),
            localStorage.getItem('brew:client-transfer'),
          ]),
        ).toEqual([oldEpoch, oldSearch, null]);
        await other.evaluate(() => localStorage.removeItem('fail-profile-backup'));
      } else {
        await other.evaluate(() => sessionStorage.setItem('fail-profile-apply', 'yes'));
      }
      await adopt.click();
      if (choice === 'imported') {
        await expect(other.getByRole('alert')).toContainText('previous browser data was restored');
        expect(
          await other.evaluate(
            () => JSON.parse(localStorage.getItem('brew:client-transfer')!).kind,
          ),
        ).toBe('adopt');
        await other.reload();
      }
      await expect(other.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
      const applied = await other.evaluate(() => ({
        epoch: localStorage.getItem('brew:client-library'),
        theme: localStorage.getItem('brew:theme'),
        searches: localStorage.getItem('brew:saved-searches'),
        reading: localStorage.getItem('brew:reading-prefs'),
        density: localStorage.getItem('brew:density:feed:1'),
        lastBrew: localStorage.getItem('brew:last-brew'),
        lastExport: localStorage.getItem('brew:last-export'),
        session: sessionStorage.getItem('brew:saved-search-undo'),
        token: localStorage.getItem('brew:relay-token'),
        unrelated: localStorage.getItem('unrelated'),
        intent: localStorage.getItem('brew:client-transfer'),
      }));
      expect(applied.epoch).toMatch(/^[a-f0-9]{32}$/);
      expect(applied.epoch).not.toBe(oldEpoch);
      expect(applied).toMatchObject({
        theme: choice === 'imported' ? 'dark' : 'light',
        searches: choice === 'imported' ? incoming.entries[0]![2] : null,
        reading: choice === 'imported' ? incoming.entries[3]![2] : before[2]![1],
        density: choice === 'imported' ? 'title' : null,
        lastBrew: null,
        lastExport: null,
        session: null,
        token: 'private-profile-token',
        unrelated: 'keep unrelated',
        intent: null,
      });
      const [download] = await Promise.all([
        other.waitForEvent('download'),
        other.getByRole('button', { name: 'Download previous browser data', exact: true }).click(),
      ]);
      const chunks: Buffer[] = [];
      for await (const chunk of (await download.createReadStream())!) chunks.push(chunk);
      const backup = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      expect(backup).toMatchObject({ format: 'brew-browser-recovery', version: 1 });
      expect(backup.copies).toHaveLength(1);
      expect(backup.copies[0]).toMatchObject({ previousEpoch: oldEpoch, epoch: applied.epoch });
      for (const [key, value] of before)
        expect(backup.copies[0].before.entries).toContainEqual(['local', key, value]);
      expect(backup.copies[0].before.entries).toContainEqual([
        'session',
        'brew:saved-search-undo',
        session,
      ]);
      expect(JSON.stringify(backup)).not.toContain('private-profile-token');
      expect(JSON.stringify(backup)).not.toContain('keep unrelated');
      await other.reload();
      await expect(other.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
      // Profile adoption does not replace SQL or consume the original import's Undo.
      await expect(result.getByRole('button', { name: 'Undo import', exact: true })).toBeEnabled();
      const response = await page.request.get(f.origin + '/api/articles/42');
      expect(await response.json()).toMatchObject({ title: 'Imported story' });
    } finally {
      await profile.close();
      await f.close();
    }
  });
for (const destination of ['profile', 'tab'] as const)
  test(`ordinary Undo in another ${destination} never applies the original tab's session, including failed application and reload`, async ({
    page,
  }) => {
    const incoming: ArchiveClientState = {
      version: 1,
      entries: [
        ['local', 'brew:theme', 'dark'],
        ['local', 'brew:saved-searches', '[{"id":"incoming","name":"Imported","query":"feed:1"}]'],
      ],
    };
    const ownerSession = '{"private":"original tab only","expiresAt":9999999999999}';
    const originalSearches = '[{"id":"before","name":"Before","query":"title:previous"}]';
    const f = await instance(incoming);
    const context =
      destination === 'profile' ? await page.context().browser()!.newContext() : page.context();
    const other = await context.newPage();
    try {
      await other.addInitScript((ownerSession) => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (this === sessionStorage && key === 'brew:saved-search-undo' && value === ownerSession)
            write.call(sessionStorage, 'foreign-session-copy', 'yes');
          if (
            this === localStorage &&
            key === 'brew:theme' &&
            value === 'light' &&
            sessionStorage.getItem('undo-apply-fault') === 'yes'
          ) {
            write.call(sessionStorage, 'undo-apply-fault', 'consumed');
            throw new DOMException('Injected Undo application fault', 'QuotaExceededError');
          }
          return write.call(this, key, value);
        };
      }, ownerSession);
      await other.goto(f.origin + '/settings/runs');
      await expect(other.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
      await page.goto(f.origin + '/settings/runs');
      await page.evaluate(
        ({ ownerSession, originalSearches }) => {
          localStorage.setItem('brew:theme', 'light');
          localStorage.setItem('brew:saved-searches', originalSearches);
          sessionStorage.setItem('brew:saved-search-undo', ownerSession);
        },
        { ownerSession, originalSearches },
      );
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      await page
        .getByLabel('Brew archive', { exact: true })
        .setInputFiles({
          name: 'session.brew',
          mimeType: 'application/vnd.brew+zip',
          buffer: f.bytes,
        });
      await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
      await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Undo import', exact: true })).toBeEnabled();
      await other.reload();
      if (destination === 'profile') {
        await expect(
          other.getByRole('heading', { name: 'This library has changed', exact: true }),
        ).toBeVisible();
        await other.getByRole('button', { name: 'Use imported browser data', exact: true }).click();
      }
      await expect(other.getByRole('button', { name: 'Undo import', exact: true })).toBeEnabled();
      expect(
        await other.evaluate(() => sessionStorage.getItem('brew:saved-search-undo')),
      ).toBeNull();
      await other.evaluate(() => sessionStorage.setItem('undo-apply-fault', 'yes'));
      await other.getByRole('button', { name: 'Undo import', exact: true }).click();
      await expect(other.getByRole('alert')).toContainText('previous browser data was restored');
      expect(await other.evaluate(() => sessionStorage.getItem('foreign-session-copy'))).toBeNull();
      await other.reload();
      await expect(
        other.getByRole('region', { name: 'Library transfer result', exact: true }),
      ).toContainText('Library import undone.');
      expect(
        await other.evaluate(() => ({
          searches: localStorage.getItem('brew:saved-searches'),
          theme: localStorage.getItem('brew:theme'),
          session: sessionStorage.getItem('brew:saved-search-undo'),
          copied: sessionStorage.getItem('foreign-session-copy'),
          intent: localStorage.getItem('brew:client-transfer'),
        })),
      ).toEqual({
        searches: originalSearches,
        theme: 'light',
        session: null,
        copied: null,
        intent: null,
      });
      expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
        title: 'Previous story',
      });
    } finally {
      if (destination === 'profile') await context.close();
      else await other.close();
      await f.close();
    }
  });
for (const theme of ['light', 'dark'] as const)
  test(`real Node archive review, Cancel, download, replacement and reload Undo work in ${theme}`, async ({
    page,
  }, testInfo) => {
    const f = await instance();
    try {
      await page.addInitScript((theme) => {
        if (!localStorage.getItem('archive-test-theme')) {
          localStorage.setItem('brew:theme', theme);
          localStorage.setItem('archive-test-theme', 'set');
        }
      }, theme);
      await page.goto(f.origin + '/settings/runs');
      await expect(
        page.getByRole('button', { name: 'Export .brew file', exact: true }),
      ).toBeEnabled();
      await page.evaluate(() => document.fonts.ready);
      await page
        .locator('#library-transfer > button img')
        .evaluateAll((images) =>
          Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
        );
      const controls = await page.locator('#library-transfer > button').evaluateAll((buttons) =>
        buttons.map((button) => {
          const box = button.getBoundingClientRect(),
            image = button.querySelector('img')!,
            icon = image.getBoundingClientRect();
          return {
            left: box.left,
            right: box.right,
            height: box.height,
            width: icon.width,
            iconHeight: icon.height,
            naturalWidth: image.naturalWidth,
          };
        }),
      );
      expect(controls).toHaveLength(2);
      expect(controls[1]!.left - controls[0]!.right).toBe(8);
      for (const control of controls)
        expect(control).toMatchObject({ height: 36, width: 16, iconHeight: 16, naturalWidth: 16 });
      const exported = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Export .brew file', exact: true }).click();
      const download = await exported;
      expect(download.suggestedFilename()).toBe('brew.brew');
      const stream = await download.createReadStream();
      const chunks: Buffer[] = [];
      for await (const chunk of stream!) chunks.push(chunk);
      expect((await inspectNodeArchive(Buffer.concat(chunks))).counts.articles).toBe(1);
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Import .brew file', exact: true });
      await dialog.getByLabel('Brew archive', { exact: true }).setInputFiles({
        name: 'private.brew',
        mimeType: 'application/vnd.brew+zip',
        buffer: f.bytes,
      });
      await expect(dialog.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
      const findings = (await new AxeBuilder({ page }).analyze()).violations.filter((item) =>
        ['serious', 'critical'].includes(item.impact ?? ''),
      );
      expect(findings).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath('archive-review-' + theme + '.png'),
        fullPage: false,
      });
      const desktop = page.viewportSize()!;
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(
        dialog.getByRole('button', { name: 'Replace my library', exact: true }),
      ).toBeVisible();
      expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      expect(
        (await new AxeBuilder({ page }).analyze()).violations.filter((item) =>
          ['serious', 'critical'].includes(item.impact ?? ''),
        ),
      ).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath('archive-review-phone-' + theme + '.png'),
        fullPage: false,
      });
      await page.setViewportSize(desktop);
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeFocused();
      await expect(
        (await page.request.get(f.origin + '/api/articles/42')).json(),
      ).resolves.toMatchObject({ title: 'Previous story' });
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      await dialog.getByLabel('Brew archive', { exact: true }).setInputFiles({
        name: 'private.brew',
        mimeType: 'application/vnd.brew+zip',
        buffer: f.bytes,
      });
      await expect(
        dialog.getByRole('button', { name: 'Replace my library', exact: true }),
      ).toBeEnabled();
      await dialog.getByRole('button', { name: 'Replace my library', exact: true }).click();
      const result = page.getByRole('region', { name: 'Library transfer result', exact: true });
      await expect(result.getByRole('button', { name: 'Undo import', exact: true })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(
        (await page.request.get(f.origin + '/api/articles/42')).json(),
      ).resolves.toMatchObject({ title: 'Imported story' });
      await page.reload();
      await expect(result.getByRole('button', { name: 'Undo import', exact: true })).toBeEnabled();
      await result.getByRole('button', { name: 'Undo import', exact: true }).click();
      await expect(result).toContainText('Library import undone.');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(
        (await page.request.get(f.origin + '/api/articles/42')).json(),
      ).resolves.toMatchObject({ title: 'Previous story' });
    } finally {
      await f.close();
    }
  });
test('restored article and newsletter HTML is safe to render while exact raw originals remain in the archive', async ({
  page,
}) => {
  const f = await instance();
  try {
    await page.goto(f.origin + '/settings/runs');
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import .brew file', exact: true });
    await dialog.getByLabel('Brew archive', { exact: true }).setInputFiles({
      name: 'private.brew',
      mimeType: 'application/vnd.brew+zip',
      buffer: f.bytes,
    });
    await expect(
      dialog.getByRole('button', { name: 'Replace my library', exact: true }),
    ).toBeEnabled();
    await dialog.getByRole('button', { name: 'Replace my library', exact: true }).click();
    await expect(
      page.getByRole('region', { name: 'Library transfer result', exact: true }),
    ).toBeVisible();
    await page.goto(f.origin + '/all?density=magazine');
    await page.getByRole('button', { name: 'Open article · Imported story', exact: true }).click();
    const article = page.getByRole('dialog', { name: 'Article reader', exact: true });
    await expect(article).toContainText('Kept story text.');
    await expect(
      article.locator('a[data-brew-action="view-original"]').first(),
    ).not.toHaveAttribute('href');
    await expect(article.locator('a[data-brew-action="view-original"]').first()).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(
      await article.locator('[onload],[onerror],script,svg[onload],a[href^="javascript:"]').count(),
    ).toBe(0);
    await page.keyboard.press('Escape');
    await page.goto(f.origin + '/letters');
    await expect(page.getByRole('heading', { name: 'Private letter', exact: true })).toBeVisible();
    const letter = page.locator('.letters-html');
    await expect(letter).toContainText('Kept story text.');
    expect(
      await letter.locator('[onload],[onerror],script,svg,a[href^="javascript:"]').count(),
    ).toBe(0);
    expect(
      await page.evaluate(() =>
        Boolean((globalThis as unknown as { __archiveExecuted?: boolean }).__archiveExecuted),
      ),
    ).toBe(false);
    const check = openDatabase(f.filename);
    try {
      expect(check.sqlite.prepare('SELECT url FROM articles WHERE id=42').get()).toEqual({
        url: 'javascript:globalThis.__archiveExecuted=true',
      });
      expect(
        check.sqlite.prepare('SELECT content_html,raw_html FROM articles WHERE id=43').get(),
      ).toEqual({
        content_html: f.unsafe,
        raw_html: '<p>Exact private original</p><script>not executed</script>',
      });
    } finally {
      check.close();
    }
  } finally {
    await f.close();
  }
});

test('archive review rejects stale data and recovers a lost import acknowledgement without repeating replacement', async ({
  page,
}) => {
  const f = await instance();
  try {
    await page.goto(f.origin + '/settings/runs');
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import .brew file', exact: true });
    const picker = dialog.getByLabel('Brew archive', { exact: true });
    await picker.setInputFiles({
      name: 'bad.brew',
      mimeType: 'application/vnd.brew+zip',
      buffer: Buffer.from('not a Brew archive'),
    });
    await expect(dialog.getByRole('alert')).toContainText('supported Brew ZIP');
    await picker.setInputFiles({
      name: 'private.brew',
      mimeType: 'application/vnd.brew+zip',
      buffer: f.bytes,
    });
    await expect(dialog.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
    const changed = await page.request.patch(f.origin + '/api/articles/42', {
      data: { read: true },
    });
    expect(changed.status()).toBe(200);
    await dialog.getByRole('button', { name: 'Replace my library', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('library changed after this review');
    await page.getByRole('button', { name: 'Cancel import', exact: true }).click();
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await picker.setInputFiles({
      name: 'private.brew',
      mimeType: 'application/vnd.brew+zip',
      buffer: f.bytes,
    });
    await expect(dialog.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
    let confirmations = 0;
    await page.route('**/api/archive/*/confirm', async (route) => {
      confirmations++;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort('failed');
    });
    await dialog.getByRole('button', { name: 'Replace my library', exact: true }).click();
    const result = page.getByRole('region', { name: 'Library transfer result', exact: true });
    await expect(result.getByRole('button', { name: 'Undo import', exact: true })).toBeVisible();
    expect(confirmations).toBe(1);
    await result.getByRole('button', { name: 'Undo import', exact: true }).click();
    await expect(result).toContainText('Library import undone.');
    const restored = await page.request.get(f.origin + '/api/articles/42');
    expect(await restored.json()).toMatchObject({
      title: 'Previous story',
      readAt: expect.any(String),
    });
  } finally {
    await f.close();
  }
});

test('pending client application survives reload and a changed browser snapshot can safely abandon Undo', async ({
  page,
}) => {
  const incoming: ArchiveClientState = {
    version: 1,
    entries: [
      [
        'local',
        'brew:saved-searches',
        JSON.stringify([{ id: 'portable', name: 'Portable search', query: 'λ😀 '.repeat(20000) }]),
      ],
      ['local', 'brew:theme', 'dark'],
    ],
  };
  const f = await instance(incoming);
  try {
    await page.addInitScript(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (
          this === localStorage &&
          key === 'brew:saved-searches' &&
          sessionStorage.getItem('fail-client-apply') === 'yes'
        ) {
          write.call(sessionStorage, 'fail-client-apply', 'consumed');
          throw new DOMException('Injected partial-write quota failure', 'QuotaExceededError');
        }
        return write.call(this, key, value);
      };
    });
    await page.goto(f.origin + '/settings/runs');
    const before = JSON.stringify([{ id: 'before', name: 'Before import', query: 'before query' }]);
    await page.evaluate((before) => {
      localStorage.setItem('brew:saved-searches', before);
      localStorage.setItem('brew:theme', 'light');
    }, before);
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page
      .getByLabel('Brew archive', { exact: true })
      .setInputFiles({ name: 'full.brew', mimeType: 'application/vnd.brew+zip', buffer: f.bytes });
    await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
    await page.evaluate(() => sessionStorage.setItem('fail-client-apply', 'yes'));
    await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('previous browser data was restored');
    expect(await page.evaluate(() => localStorage.getItem('brew:saved-searches'))).toBe(before);
    await expect(
      page.getByRole('region', { name: 'Library transfer result', exact: true }),
    ).toHaveCount(0);
    const otherProfile = await page.context().browser()!.newContext();
    try {
      const other = await otherProfile.newPage();
      await other.addInitScript(() =>
        localStorage.setItem(
          'brew:saved-searches',
          '[{"id":"other","name":"Other profile","query":"keep me"}]',
        ),
      );
      await other.goto(f.origin + '/settings/runs');
      await expect(other.getByRole('alert')).toContainText('browser that started it');
      expect(await other.evaluate(() => localStorage.getItem('brew:saved-searches'))).toBe(
        '[{"id":"other","name":"Other profile","query":"keep me"}]',
      );
      expect(await other.evaluate(() => localStorage.getItem('brew:client-transfer'))).toBeNull();
    } finally {
      await otherProfile.close();
    }
    const backupWait = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download previous library', exact: true }).click();
    const backup = await backupWait,
      chunks: Buffer[] = [];
    for await (const chunk of (await backup.createReadStream())!) chunks.push(chunk);
    expect(
      (await inspectNodeArchive(Buffer.concat(chunks))).manifest.clientState?.entries,
    ).toContainEqual(['local', 'brew:saved-searches', before]);
    await expect(page.getByRole('button', { name: 'Retry recovery', exact: true })).toBeVisible();
    await page.reload();
    const result = page.getByRole('region', { name: 'Library transfer result', exact: true });
    await expect(result.getByRole('button', { name: 'Undo import', exact: true })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('brew:saved-searches'))).toBe(
      incoming.entries[0]![2],
    );
    const changed = JSON.stringify([
      { id: 'newer', name: 'A newer search', query: 'keep this edit' },
    ]);
    await page.evaluate((changed) => localStorage.setItem('brew:saved-searches', changed), changed);
    await result.getByRole('button', { name: 'Undo import', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Browser data changed');
    await page.getByRole('button', { name: 'Keep current library', exact: true }).click();
    await expect(result).toContainText('Library imported.');
    expect(await page.evaluate(() => localStorage.getItem('brew:saved-searches'))).toBe(changed);
    expect(await page.evaluate(() => localStorage.getItem('brew:client-transfer'))).toBeNull();
    expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
      title: 'Imported story',
    });
  } finally {
    await f.close();
  }
});

test('Undo restores durable browser data when both application and its local rollback fail', async ({
  page,
}) => {
  const f = await instance({
    version: 1,
    entries: [
      ['local', 'brew:saved-searches', '[{"id":"incoming","name":"Incoming","query":"after"}]'],
    ],
  });
  try {
    await page.addInitScript(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        const remaining = Number(sessionStorage.getItem('fail-two-writes') ?? 0);
        if (this === localStorage && key === 'brew:saved-searches' && remaining > 0) {
          write.call(sessionStorage, 'fail-two-writes', String(remaining - 1));
          throw new DOMException('Injected application and rollback failure', 'QuotaExceededError');
        }
        return write.call(this, key, value);
      };
    });
    await page.goto(f.origin + '/settings/runs');
    const before = '[{"id":"before","name":"Before","query":"private before"}]';
    await page.evaluate((before) => {
      localStorage.setItem('brew:saved-searches', before);
      localStorage.setItem('brew:theme', 'light');
    }, before);
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page
      .getByLabel('Brew archive', { exact: true })
      .setInputFiles({ name: 'full.brew', mimeType: 'application/vnd.brew+zip', buffer: f.bytes });
    await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
    await page.evaluate(() => sessionStorage.setItem('fail-two-writes', '2'));
    await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Browser data could not be restored');
    expect(await page.evaluate(() => localStorage.getItem('brew:saved-searches'))).toBeNull();
    await page.getByRole('button', { name: 'Undo import', exact: true }).click();
    await expect(
      page.getByRole('region', { name: 'Library transfer result', exact: true }),
    ).toContainText('Library import undone.');
    expect(await page.evaluate(() => localStorage.getItem('brew:saved-searches'))).toBe(before);
    expect(await page.evaluate(() => localStorage.getItem('brew:theme'))).toBe('light');
    expect(await page.evaluate(() => localStorage.getItem('brew:client-transfer'))).toBeNull();
    expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
      title: 'Previous story',
    });
  } finally {
    await f.close();
  }
});
