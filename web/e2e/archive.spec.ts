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
function ownerStatePort(page: Page, origin: string, epoch: string): ClientStatePort {
  const request = async (path: string, method = 'GET', data?: unknown) => {
    const response = await page.request.fetch(origin + path, {
      method,
      headers: { origin, 'x-brew-library-epoch': epoch },
      ...(data === undefined ? {} : { data }),
    });
    expect(response.status()).toBe(200);
    return response.json();
  };
  return {
    begin: (id, meta) => request('/api/archive/client-state/' + id, 'POST', meta),
    put: (id, start, pieces) =>
      request('/api/archive/client-state/' + id, 'PUT', { start, pieces }),
    status: (id) => request('/api/archive/client-state/' + id),
    page: (id, start = 0, limit = 8) =>
      request(`/api/archive/client-state/${id}/pieces?start=${start}&limit=${limit}`),
  };
}
async function ownerReview(page: Page, origin: string, buffer: Buffer, epoch: string) {
  const response = await page.request.post(origin + '/api/archive/review', {
    headers: { origin, 'x-brew-library-epoch': epoch },
    multipart: {
      clientProtocol: '1',
      file: { name: 'manual.brew', mimeType: 'application/vnd.brew+zip', buffer },
    },
  });
  expect(response.status()).toBe(200);
  return response.json() as Promise<ArchiveReview>;
}
async function ownerPending(
  page: Page,
  origin: string,
  buffer: Buffer,
  before: ArchiveClientState,
) {
  const epoch = (await page.request.get(origin + '/api/archive/client-state/identity')).headers()[
    'x-brew-library-epoch'
  ]!;
  const review = await ownerReview(page, origin, buffer, epoch),
    ref = await stageClientState(
      ownerStatePort(page, origin, epoch),
      crypto.randomUUID().replaceAll('-', ''),
      before,
      true,
    );
  const response = await page.request.post(origin + `/api/archive/${review.id}/confirm`, {
    headers: { origin, 'x-brew-library-epoch': epoch },
    data: { confirm: true, client: { before: ref } },
  });
  expect(response.status()).toBe(200);
  return response.json() as Promise<ArchiveReceipt>;
}
async function recoveryFaults(
  page: Page,
  incomingSearch: string,
  foreignSession = 'foreign original session',
) {
  await page.addInitScript(
    ({ incomingSearch, foreignSession }) => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === sessionStorage && key === 'brew:saved-search-undo' && value === foreignSession)
          write.call(sessionStorage, 'foreign-session-written', 'yes');
        if (
          this === localStorage &&
          key === 'brew:saved-searches' &&
          value === incomingSearch &&
          sessionStorage.getItem('fail-first-application') === 'yes'
        ) {
          write.call(sessionStorage, 'fail-first-application', 'consumed');
          throw new DOMException('Injected application quota', 'QuotaExceededError');
        }
        if (
          this === localStorage &&
          key === 'brew:theme' &&
          value === 'light' &&
          sessionStorage.getItem('fail-manual-application') === 'yes'
        ) {
          write.call(sessionStorage, 'fail-manual-application', 'consumed');
          throw new DOMException('Injected manual application quota', 'QuotaExceededError');
        }
        if (
          this === localStorage &&
          key === 'brew:client-transfer' &&
          value.includes('"kind":"repair"') &&
          sessionStorage.getItem('fail-repair-intent') === 'yes'
        )
          throw new DOMException('Injected intent quota', 'QuotaExceededError');
        return write.call(this, key, value);
      };
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'recovery' && sessionStorage.getItem('fail-recovery-backup') === 'yes')
          throw new DOMException('Injected backup quota', 'QuotaExceededError');
        return put.apply(this, args);
      };
    },
    { incomingSearch, foreignSession },
  );
}
async function downloadedBytes(page: Page, name: string) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name, exact: true }).click(),
  ]);
  const chunks: Buffer[] = [];
  for await (const chunk of (await download.createReadStream())!) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function downloadedJson(page: Page, name: string) {
  return JSON.parse((await downloadedBytes(page, name)).toString('utf8'));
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
test('manual recovery: a lost origin intent keeps a verified local backup, survives a lost claim response and rejects delayed Undo and confirmation', async ({
  page,
}) => {
  const searches = JSON.stringify([{ id: 'incoming', name: 'Imported', query: 'feed:1' }]);
  const state: ArchiveClientState = {
    version: 1,
    entries: [
      ['local', 'brew:theme', 'dark'],
      ['local', 'brew:saved-searches', searches],
    ],
  };
  const f = await instance(state);
  const ownSearch = JSON.stringify([
      { id: 'before', name: '私\ud800', query: 'title:previous\0λ' },
    ]),
    ownSession = '{"private":"this tab","expiresAt":9999999999999}';
  let claims = 0;
  try {
    await recoveryFaults(page, searches);
    await page.goto(f.origin + '/settings/runs');
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    await page.evaluate(
      ({ ownSearch, ownSession }) => {
        localStorage.setItem('brew:theme', 'light');
        localStorage.setItem('brew:saved-searches', ownSearch);
        sessionStorage.setItem('brew:saved-search-undo', ownSession);
        localStorage.setItem('brew:relay-token', 'do-not-export-secret');
        localStorage.setItem('unrelated', 'keep-unrelated');
        sessionStorage.setItem('fail-first-application', 'yes');
      },
      { ownSearch, ownSession },
    );
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page
      .getByLabel('Brew archive', { exact: true })
      .setInputFiles({ name: 'lost.brew', mimeType: 'application/vnd.brew+zip', buffer: f.bytes });
    await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
    await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('previous browser data was restored');
    const pending = (await (
      await page.request.get(f.origin + '/api/archive/recent')
    ).json()) as ArchiveReceipt;
    const epoch = pending.clientState!.epoch,
      port = ownerStatePort(page, f.origin, epoch);
    const delayedProof = await stageClientState(
      port,
      crypto.randomUUID().replaceAll('-', ''),
      state,
      true,
    );
    const oldReview = await ownerReview(page, f.origin, f.bytes, epoch);
    await page.evaluate(() => localStorage.removeItem('brew:client-transfer'));
    await page.reload();
    const recover = page.getByRole('button', { name: 'Recover in this browser', exact: true });
    await expect(recover).toBeEnabled();
    const downloaded = await downloadedJson(page, 'Download this browser’s data');
    expect(downloaded.state.entries).toContainEqual(['local', 'brew:saved-searches', ownSearch]);
    expect(downloaded.state.entries).toContainEqual([
      'session',
      'brew:saved-search-undo',
      ownSession,
    ]);
    expect(JSON.stringify(downloaded)).not.toContain('do-not-export-secret');
    await page.route('**/api/archive/*/recover', async (route) => {
      claims++;
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort('failed');
    });
    await page.evaluate(() => sessionStorage.setItem('fail-recovery-backup', 'yes'));
    await recover.click();
    await expect(page.getByRole('alert')).toContainText('quota');
    expect(claims).toBe(0);
    expect(
      await page.evaluate(() => ({
        search: localStorage.getItem('brew:saved-searches'),
        intent: localStorage.getItem('brew:client-transfer'),
      })),
    ).toEqual({ search: ownSearch, intent: null });
    await page.evaluate(() => sessionStorage.setItem('fail-recovery-backup', 'no'));
    await recover.click();
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    expect(claims).toBe(1);
    expect(
      await page.evaluate(() => ({
        search: localStorage.getItem('brew:saved-searches'),
        session: sessionStorage.getItem('brew:saved-search-undo'),
        token: localStorage.getItem('brew:relay-token'),
        unrelated: localStorage.getItem('unrelated'),
        intent: localStorage.getItem('brew:client-transfer'),
      })),
    ).toEqual({
      search: searches,
      session: null,
      token: 'do-not-export-secret',
      unrelated: 'keep-unrelated',
      intent: null,
    });
    const backup = await downloadedJson(page, 'Download previous browser data');
    expect(backup.copies).toHaveLength(1);
    expect(backup.copies[0]).toMatchObject({ transferIntent: null });
    expect(backup.copies[0].before.entries).toContainEqual([
      'local',
      'brew:saved-searches',
      ownSearch,
    ]);
    expect(backup.copies[0].before.entries).toContainEqual([
      'session',
      'brew:saved-search-undo',
      ownSession,
    ]);
    expect(JSON.stringify(backup)).not.toContain('do-not-export-secret');
    const headers = { origin: f.origin, 'x-brew-library-epoch': epoch };
    expect(
      (
        await page.request.post(f.origin + `/api/archive/${pending.id}/undo`, {
          headers,
          data: { currentClientState: delayedProof },
        })
      ).status(),
    ).toBe(409);
    expect(
      (
        await page.request.post(f.origin + `/api/archive/${oldReview.id}/confirm`, {
          headers,
          data: { confirm: true, client: { before: delayedProof } },
        })
      ).status(),
    ).toBe(404);
    const current = await (await page.request.get(f.origin + '/api/archive/recent')).json();
    expect(current).toMatchObject({
      canUndo: false,
      clientState: { epoch, pending: false, recoveryOnly: true },
    });
    expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
      title: 'Imported story',
    });
  } finally {
    await f.close();
  }
});
test('manual recovery: corrupt intent is backed up before a racing acknowledgement and newer SQL are retained', async ({
  page,
}, testInfo) => {
  const searches = '[{"id":"new","name":"Imported","query":"feed:1"}]';
  const state: ArchiveClientState = {
    version: 1,
    entries: [
      ['local', 'brew:theme', 'dark'],
      ['local', 'brew:saved-searches', searches],
    ],
  };
  const before: ArchiveClientState = {
    version: 1,
    entries: [
      ['local', 'brew:theme', 'light'],
      ['session', 'brew:saved-search-undo', 'foreign original session'],
    ],
  };
  const f = await instance(state),
    corrupt = '{"version":1,"kind":';
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(f.origin + '/settings/runs');
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    const own = '[{"id":"mine","name":"Mine","query":"title:mine"}]';
    await page.evaluate(
      ({ own, corrupt }) => {
        localStorage.setItem('brew:saved-searches', own);
        localStorage.setItem('brew:theme', 'system');
        sessionStorage.setItem('brew:saved-search-undo', 'own receiver session');
        localStorage.setItem('brew:client-transfer', corrupt);
      },
      { own, corrupt },
    );
    const pending = await ownerPending(page, f.origin, f.bytes, before),
      epoch = pending.clientState!.epoch;
    await page.reload();
    await expect(
      page.getByRole('button', { name: 'Recover in this browser', exact: true }),
    ).toBeEnabled();
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'system');
      await expect(page.locator('html')).toHaveAttribute('data-resolved-theme', theme);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      expect(
        (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
          ['serious', 'critical'].includes(v.impact ?? ''),
        ),
      ).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(`manual-recovery-${theme}-phone.png`),
        fullPage: true,
      });
    }
    let raced = false;
    await page.route('**/api/archive/*/recover', async (route) => {
      if (!raced) {
        raced = true;
        const applied = await stageClientState(
          ownerStatePort(page, f.origin, epoch),
          crypto.randomUUID().replaceAll('-', ''),
          state,
          true,
        );
        expect(
          (
            await page.request.post(f.origin + `/api/archive/${pending.id}/acknowledge`, {
              headers: { origin: f.origin, 'x-brew-library-epoch': epoch },
              data: { applied },
            })
          ).status(),
        ).toBe(200);
        expect(
          (
            await page.request.patch(f.origin + '/api/articles/42', {
              headers: { origin: f.origin, 'x-brew-library-epoch': epoch },
              data: { read: true },
            })
          ).status(),
        ).toBe(200);
      }
      await route.continue();
    });
    await page.getByRole('button', { name: 'Recover in this browser', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    expect(raced).toBe(true);
    expect(
      await page.evaluate(() => ({
        search: localStorage.getItem('brew:saved-searches'),
        session: sessionStorage.getItem('brew:saved-search-undo'),
        intent: localStorage.getItem('brew:client-transfer'),
      })),
    ).toEqual({ search: searches, session: null, intent: null });
    const backup = await downloadedJson(page, 'Download previous browser data');
    expect(backup.copies[0].transferIntent).toBe(corrupt);
    expect(backup.copies[0].before.entries).toContainEqual(['local', 'brew:saved-searches', own]);
    expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
      title: 'Imported story',
      readAt: expect.any(String),
    });
  } finally {
    await f.close();
  }
});
test('manual recovery: an interrupted Undo resumes from this profile backup without applying the originating session', async ({
  page,
}) => {
  const searches = '[{"id":"new","name":"Imported","query":"feed:1"}]';
  const state: ArchiveClientState = {
    version: 1,
    entries: [
      ['local', 'brew:theme', 'dark'],
      ['local', 'brew:saved-searches', searches],
    ],
  };
  const before: ArchiveClientState = {
    version: 1,
    entries: [
      ['local', 'brew:theme', 'light'],
      ['local', 'brew:saved-searches', '[{"id":"old","name":"Previous","query":"title:previous"}]'],
      ['session', 'brew:saved-search-undo', 'foreign original session'],
    ],
  };
  const f = await instance(state);
  try {
    await recoveryFaults(page, searches);
    await page.goto(f.origin + '/settings/runs');
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    await page.evaluate(() => {
      localStorage.setItem('brew:theme', 'dark');
      localStorage.setItem('brew:saved-searches', 'own profile searches');
      sessionStorage.setItem('brew:saved-search-undo', 'own receiver session');
    });
    const pending = await ownerPending(page, f.origin, f.bytes, before),
      epoch = pending.clientState!.epoch;
    const proof = await stageClientState(
      ownerStatePort(page, f.origin, epoch),
      crypto.randomUUID().replaceAll('-', ''),
      state,
      true,
    );
    const undoneResponse = await page.request.post(f.origin + `/api/archive/${pending.id}/undo`, {
      headers: { origin: f.origin, 'x-brew-library-epoch': epoch },
      data: { currentClientState: proof },
    });
    expect(undoneResponse.status()).toBe(200);
    const undone = (await undoneResponse.json()) as ArchiveReceipt;
    await page.reload();
    await expect(
      page.getByRole('button', { name: 'Recover in this browser', exact: true }),
    ).toBeEnabled();
    await page.evaluate(() => sessionStorage.setItem('fail-manual-application', 'yes'));
    await page.getByRole('button', { name: 'Recover in this browser', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('previous browser data was restored');
    expect(await page.evaluate(() => sessionStorage.getItem('foreign-session-written'))).toBeNull();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    expect(
      await page.evaluate(() => ({
        theme: localStorage.getItem('brew:theme'),
        session: sessionStorage.getItem('brew:saved-search-undo'),
        foreign: sessionStorage.getItem('foreign-session-written'),
        intent: localStorage.getItem('brew:client-transfer'),
      })),
    ).toEqual({ theme: 'light', session: null, foreign: null, intent: null });
    const current = await (await page.request.get(f.origin + '/api/archive/recent')).json();
    expect(current).toMatchObject({
      status: 'undone',
      clientState: { epoch: undone.clientState!.epoch, pending: false, recoveryOnly: true },
    });
    const backup = await downloadedJson(page, 'Download previous browser data');
    expect(backup.copies[0].before.entries).toContainEqual([
      'session',
      'brew:saved-search-undo',
      'own receiver session',
    ]);
    expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
      title: 'Previous story',
    });
  } finally {
    await f.close();
  }
});
for (const details of ['corrupt', 'missing receipt'] as const)
  test(`coordination repair: ${details} keeps browser values, preserves failed intent writes and replays a lost response without cancelling fresh reviews`, async ({
    page,
  }) => {
    const state: ArchiveClientState = { version: 1, entries: [['local', 'brew:theme', 'dark']] },
      f = await instance(state);
    try {
      await recoveryFaults(page, 'unused');
      await page.goto(f.origin + '/settings/runs');
      await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
      const epoch = (
        await page.request.get(f.origin + '/api/archive/client-state/identity')
      ).headers()['x-brew-library-epoch']!;
      const corrupt =
        details === 'corrupt'
          ? 'null'
          : JSON.stringify({
              version: 1,
              base: '/api/archive',
              id: crypto.randomUUID().replaceAll('-', ''),
              kind: 'confirm',
              tab: crypto.randomUUID().replaceAll('-', ''),
              before: crypto.randomUUID().replaceAll('-', ''),
              incoming: crypto.randomUUID().replaceAll('-', ''),
              epoch,
              requested: true,
            });
      const old = await ownerReview(page, f.origin, f.bytes, epoch);
      await page.evaluate((corrupt) => {
        localStorage.setItem('brew:saved-searches', 'own raw searches\0\ud800');
        sessionStorage.setItem('brew:saved-search-undo', 'own raw session');
        localStorage.setItem('brew:client-transfer', corrupt);
      }, corrupt);
      await page.reload();
      const recover = page.getByRole('button', { name: 'Recover in this browser', exact: true });
      await expect(recover).toBeEnabled();
      let calls = 0;
      await page.route('**/api/archive/repair', async (route) => {
        calls++;
        if (calls === 1) {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          await route.abort('failed');
        } else await route.continue();
      });
      await page.evaluate(() => sessionStorage.setItem('fail-repair-intent', 'yes'));
      await recover.click();
      await expect(page.getByRole('alert')).toContainText('quota');
      expect(calls).toBe(0);
      expect(await page.evaluate(() => localStorage.getItem('brew:client-transfer'))).toBe(corrupt);
      await page.evaluate(() => sessionStorage.setItem('fail-repair-intent', 'no'));
      const lost = page.waitForEvent('requestfailed', {
        predicate: (request) => request.url().endsWith('/api/archive/repair'),
      });
      await recover.click();
      await lost;
      await expect(page.getByRole('button', { name: 'Retry recovery', exact: true })).toBeEnabled();
      const fresh = await ownerReview(page, f.origin, f.bytes, epoch);
      await page.reload();
      await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
      expect(calls).toBe(2);
      expect(
        await page.evaluate(() => ({
          search: localStorage.getItem('brew:saved-searches'),
          session: sessionStorage.getItem('brew:saved-search-undo'),
          intent: localStorage.getItem('brew:client-transfer'),
        })),
      ).toEqual({ search: 'own raw searches\0\ud800', session: 'own raw session', intent: null });
      const freshStatus = await page.request.get(f.origin + `/api/archive/${fresh.id}`);
      expect(freshStatus.status()).toBe(200);
      expect(await freshStatus.json()).toBeNull();
      expect(
        (
          await page.request.post(f.origin + `/api/archive/${old.id}/confirm`, {
            headers: { origin: f.origin, 'x-brew-library-epoch': epoch },
            data: { confirm: true },
          })
        ).status(),
      ).toBe(404);
      const backup = await downloadedJson(page, 'Download previous browser data');
      expect(backup.copies.length).toBeGreaterThanOrEqual(1);
      for (const copy of backup.copies) expect(copy.transferIntent).toBe(corrupt);
      expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
        title: 'Previous story',
      });
    } finally {
      await f.close();
    }
  });
test('quota recovery: real origin pressure preserves unrelated data, offers both backups and resumes the same import after space is freed', async ({
  page,
}) => {
  const beforeReading = JSON.stringify({ font: 'serif', future: 'x'.repeat(1024 * 1024) }),
    afterReading = JSON.stringify({ font: 'sans', future: 'y'.repeat(1024 * 1024 + 32768) });
  const state: ArchiveClientState = {
    version: 1,
    entries: [
      ['local', 'brew:theme', 'dark'],
      ['local', 'brew:reading-prefs', afterReading],
    ],
  };
  const f = await instance(state);
  try {
    await page.goto(f.origin + '/settings/runs');
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    const padding = await page.evaluate((beforeReading) => {
      localStorage.setItem('brew:theme', 'light');
      localStorage.setItem('brew:reading-prefs', beforeReading);
      localStorage.setItem('brew:relay-token', 'quota-private-token');
      let low = 0,
        high = 8 * 1024 * 1024;
      while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2);
        try {
          localStorage.setItem('quota-test-padding', 'p'.repeat(middle));
          low = middle;
        } catch (error) {
          if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error;
          high = middle;
        }
      }
      const reserved = low - 8192;
      if (reserved < 65536) throw new Error('Expected real browser quota headroom');
      localStorage.setItem('quota-test-padding', 'p'.repeat(reserved));
      return reserved;
    }, beforeReading);
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page
      .getByLabel('Brew archive', { exact: true })
      .setInputFiles({ name: 'quota.brew', mimeType: 'application/vnd.brew+zip', buffer: f.bytes });
    await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
    await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('previous browser data was restored');
    expect(
      await page.evaluate(
        (before) => localStorage.getItem('brew:reading-prefs') === before,
        beforeReading,
      ),
    ).toBe(true);
    const current = await downloadedJson(page, 'Download this browser’s data');
    expect(
      current.state.entries.find((entry: string[]) => entry[1] === 'brew:reading-prefs')[2] ===
        beforeReading,
    ).toBe(true);
    expect(JSON.stringify(current)).not.toContain('quota-private-token');
    await page.getByRole('button', { name: 'Recover in this browser', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('previous browser data was restored');
    await expect(
      page.getByRole('button', { name: 'Download previous browser data', exact: true }),
    ).toBeEnabled();
    const backup = await downloadedJson(page, 'Download previous browser data');
    expect(
      backup.copies[0].before.entries.find(
        (entry: string[]) => entry[1] === 'brew:reading-prefs',
      )[2] === beforeReading,
    ).toBe(true);
    const previous = await inspectNodeArchive(
      await downloadedBytes(page, 'Download previous library'),
    );
    expect(previous.counts.articles).toBe(1);
    expect(
      previous.manifest.clientState!.entries.find(
        (entry) => entry[1] === 'brew:reading-prefs',
      )![2] === beforeReading,
    ).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem('quota-test-padding')!.length)).toBe(
      padding,
    );
    const pending = await (await page.request.get(f.origin + '/api/archive/recent')).json();
    expect(pending).toMatchObject({
      canUndo: false,
      clientState: { pending: true, recoveryOnly: true },
    });
    await page.evaluate(
      (padding) => localStorage.setItem('quota-test-padding', 'p'.repeat(padding - 65536)),
      padding,
    );
    await page.getByRole('button', { name: 'Retry recovery', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    expect(
      await page.evaluate(
        (after) => localStorage.getItem('brew:reading-prefs') === after,
        afterReading,
      ),
    ).toBe(true);
    expect(
      await page.evaluate(() => ({
        padding: localStorage.getItem('quota-test-padding')!.length,
        token: localStorage.getItem('brew:relay-token'),
        intent: localStorage.getItem('brew:client-transfer'),
      })),
    ).toEqual({ padding: padding - 65536, token: 'quota-private-token', intent: null });
    const completed = await (await page.request.get(f.origin + '/api/archive/recent')).json();
    expect(completed).toMatchObject({
      id: pending.id,
      clientState: { epoch: pending.clientState.epoch, pending: false, recoveryOnly: true },
    });
    expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
      title: 'Imported story',
    });
  } finally {
    await f.close();
  }
});
test('storage denial: unavailable session access keeps pending recovery unchanged and leaves the previous portable library downloadable', async ({
  page,
}) => {
  const state: ArchiveClientState = { version: 1, entries: [['local', 'brew:theme', 'dark']] },
    before: ArchiveClientState = {
      version: 1,
      entries: [
        ['local', 'brew:theme', 'light'],
        ['session', 'brew:saved-search-undo', 'own session'],
      ],
    };
  const f = await instance(state);
  try {
    await page.addInitScript(() => {
      const storage = window.sessionStorage;
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        get() {
          if (localStorage.getItem('deny-session-access') === 'yes')
            throw new DOMException('Session storage unavailable', 'SecurityError');
          return storage;
        },
      });
    });
    await page.goto(f.origin + '/settings/runs');
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    await page.evaluate(() => {
      localStorage.setItem('brew:theme', 'light');
      sessionStorage.setItem('brew:saved-search-undo', 'own session');
    });
    const pending = await ownerPending(page, f.origin, f.bytes, before);
    await page.evaluate(() => localStorage.setItem('deny-session-access', 'yes'));
    await page.reload();
    await expect(
      page.getByRole('button', { name: 'Recover in this browser', exact: true }),
    ).toBeEnabled();
    await page.getByRole('button', { name: 'Recover in this browser', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Session storage unavailable');
    expect(await page.evaluate(() => localStorage.getItem('brew:client-transfer'))).toBeNull();
    expect(await page.evaluate(() => localStorage.getItem('brew:theme'))).toBe('light');
    const unchanged = await (await page.request.get(f.origin + '/api/archive/recent')).json();
    expect(unchanged.clientState.pending).toBe(true);
    expect(unchanged.clientState.recoveryOnly).toBeUndefined();
    const previous = await inspectNodeArchive(
      await downloadedBytes(page, 'Download previous library'),
    );
    expect(previous.counts.articles).toBe(1);
    expect(previous.manifest.clientState?.entries).toContainEqual(['local', 'brew:theme', 'light']);
    await page.evaluate(() => localStorage.setItem('deny-session-access', 'no'));
    expect(await page.evaluate(() => sessionStorage.getItem('brew:saved-search-undo'))).toBe(
      'own session',
    );
    await page.getByRole('button', { name: 'Recover in this browser', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    expect(
      await page.evaluate(() => ({
        theme: localStorage.getItem('brew:theme'),
        session: sessionStorage.getItem('brew:saved-search-undo'),
      })),
    ).toEqual({ theme: 'dark', session: null });
    expect((await (await page.request.get(f.origin + '/api/archive/recent')).json()).id).toBe(
      pending.id,
    );
  } finally {
    await f.close();
  }
});
test('storage denial: permanent session writes prevent confirmation and explicit repair returns to the unchanged library', async ({
  page,
}) => {
  const state: ArchiveClientState = { version: 1, entries: [['local', 'brew:theme', 'dark']] },
    f = await instance(state);
  let confirms = 0;
  try {
    await page.addInitScript(() => {
      const write = Storage.prototype.setItem,
        remove = Storage.prototype.removeItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === sessionStorage && localStorage.getItem('deny-session-writes') === 'yes')
          throw new DOMException('Permanent session write denied', 'SecurityError');
        return write.call(this, key, value);
      };
      Storage.prototype.removeItem = function (key) {
        if (this === sessionStorage && localStorage.getItem('deny-session-writes') === 'yes')
          throw new DOMException('Permanent session write denied', 'SecurityError');
        return remove.call(this, key);
      };
    });
    await page.goto(f.origin + '/settings/runs');
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    await page.evaluate(() => {
      sessionStorage.setItem('brew:client-transfer-tab', crypto.randomUUID().replaceAll('-', ''));
      sessionStorage.setItem('brew:saved-search-undo', 'own current session');
      localStorage.setItem('brew:theme', 'light');
      localStorage.setItem('deny-session-writes', 'yes');
    });
    await page.route('**/api/archive/*/confirm', async (route) => {
      confirms++;
      await route.continue();
    });
    await page.getByRole('button', { name: 'Import', exact: true }).click();
    await page.getByLabel('Brew archive', { exact: true }).setInputFiles({
      name: 'denied.brew',
      mimeType: 'application/vnd.brew+zip',
      buffer: f.bytes,
    });
    await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible();
    await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Permanent session write denied');
    expect(confirms).toBe(0);
    const current = await downloadedJson(page, 'Download this browser’s data');
    expect(current.state.entries).toContainEqual([
      'session',
      'brew:saved-search-undo',
      'own current session',
    ]);
    await page.getByRole('button', { name: 'Recover in this browser', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    expect(confirms).toBe(0);
    expect(
      await page.evaluate(() => ({
        theme: localStorage.getItem('brew:theme'),
        session: sessionStorage.getItem('brew:saved-search-undo'),
        intent: localStorage.getItem('brew:client-transfer'),
        denied: localStorage.getItem('deny-session-writes'),
      })),
    ).toEqual({ theme: 'light', session: 'own current session', intent: null, denied: 'yes' });
    expect(await (await page.request.get(f.origin + '/api/articles/42')).json()).toMatchObject({
      title: 'Previous story',
    });
  } finally {
    await f.close();
  }
});
for (const destination of ['profile', 'tab', 'live tab'] as const)
  test(`ordinary Undo in another ${destination} never applies the original tab's session, including failed application and reload`, async ({
    page,
  }, testInfo) => {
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
      await page.getByLabel('Brew archive', { exact: true }).setInputFiles({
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
      if (destination === 'tab') await page.close();
      await other.evaluate(() => sessionStorage.setItem('undo-apply-fault', 'yes'));
      await other.getByRole('button', { name: 'Undo import', exact: true }).click();
      if (destination === 'live tab') {
        // The other live tab can finish the shared intent and navigate this tab first.
        await expect(
          other.getByRole('region', { name: 'Library transfer result', exact: true }),
        ).toContainText('Library import undone.');
        await other.waitForLoadState('load');
      } else {
        await expect(other.getByRole('alert')).toContainText('previous browser data was restored');
        expect(await other.evaluate(() => sessionStorage.getItem('foreign-session-copy'))).toBeNull();
      }
      await other.reload();
      await expect(
        other.getByRole('region', { name: 'Library transfer result', exact: true }),
      ).toContainText('Library import undone.');
      expect(await other.evaluate(() => sessionStorage.getItem('undo-apply-fault'))).toBe('consumed');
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
    } catch (error) {
      const diagnostics = await Promise.all(
        [page, other].map(async (tab) => ({
          url: tab.url(),
          state: await tab
            .evaluate(async () => ({
              intent: localStorage.getItem('brew:client-transfer'),
              tab: sessionStorage.getItem('brew:client-transfer-tab'),
              locks: await navigator.locks.query(),
              scripts: [...document.scripts].map((script) => script.src),
              text: document.body.innerText,
            }))
            .catch((error) => String(error)),
        })),
      );
      await testInfo.attach('transfer-tabs', {
        body: JSON.stringify(diagnostics, null, 2),
        contentType: 'application/json',
      });
      throw error;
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
      await expect(other.getByRole('alert')).toContainText('waiting for browser recovery');
      await expect(
        other.getByRole('button', { name: 'Recover in this browser', exact: true }),
      ).toBeEnabled();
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
