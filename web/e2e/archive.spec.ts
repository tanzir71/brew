import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../../targets/node/src/app';
import { openDatabase } from '../../targets/node/src/db/database';
import { exportNodeArchive, inspectNodeArchive } from '../../targets/node/src/ports/archive';
import type { ArchiveClientState } from '../../packages/core/src/archive-client-state';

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
