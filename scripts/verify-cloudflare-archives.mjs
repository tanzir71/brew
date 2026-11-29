/* global window,document,localStorage,sessionStorage,Headers,Event */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createTestHarness } from 'wrangler';
import { chromium, firefox, expect } from '@playwright/test';
import SwaggerParser from '@apidevtools/swagger-parser';
import { browserLaunchOptions } from './lib/browser-launch.mjs';
import { openDatabase } from '../dist/targets/node/src/db/database.js';
import { exportNodeArchive, inspectNodeArchive } from '../dist/targets/node/src/ports/archive.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = process.env.BREW_CLOUDFLARE_ARCHIVE_REPORT_DIR ?? 'test-results/cloudflare-archives';
await mkdir(output, { recursive: true });
const canonical = 'https://brew.example.test',
  issuer = 'https://brew-test.cloudflareaccess.com',
  stamp = Date.now();
const pair = await generateKeyPair('RS256', { extractable: true });
const jwks = {
  keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'archive', alg: 'RS256', use: 'sig' }],
};
const owner = await new SignJWT({
  sub: 'owner',
  iss: issuer,
  aud: 'owner-audience',
  iat: Math.floor(stamp / 1000) - 60,
  exp: Math.floor(stamp / 1000) + 3600,
})
  .setProtectedHeader({ alg: 'RS256', kid: 'archive' })
  .sign(pair.privateKey);
const native = createTestHarness({
  workers: [
    {
      config: {
        name: 'brew-archive-product',
        main: path.join(root, 'targets/cloudflare/test/archive-product-worker.ts'),
        compatibility_date: '2026-07-01',
        compatibility_flags: ['nodejs_compat'],
        workers_dev: false,
        rules: [{ type: 'CompiledWasm', globs: ['**/*.wasm', '**/wasm'], fallthrough: true }],
        assets: {
          directory: path.join(root, 'packages/web/dist'),
          binding: 'ASSETS',
          run_worker_first: true,
          not_found_handling: 'single-page-application',
        },
        d1_databases: [
          {
            binding: 'DB',
            database_name: 'archive-product',
            database_id: '00000000-0000-0000-0000-000000000001',
            migrations_dir: path.join(root, 'packages/db/migrations'),
          },
        ],
        r2_buckets: [{ binding: 'IMAGES', bucket_name: 'archive-images' }],
        services: [{ binding: 'UPSTREAM', service: 'brew-archive-upstream' }],
        vars: {
          BREW_PUBLIC_URL: canonical,
          BREW_ACCESS_TEAM_DOMAIN: issuer,
          BREW_ACCESS_AUD: 'owner-audience',
          BREW_INBOUND_ADDRESS: 'brew@letters.example.test',
        },
      },
    },
    {
      config: {
        name: 'brew-archive-upstream',
        main: path.join(root, 'targets/cloudflare/test/product-upstream.ts'),
        compatibility_date: '2026-07-01',
        workers_dev: false,
        vars: { JWKS: JSON.stringify(jwks) },
      },
    },
  ],
});
const worker = native.getWorker('brew-archive-product');
let env;
const calls = [],
  failures = [],
  reports = [];
const server = createServer(async (request, response) => {
  try {
    const started = performance.now();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (value !== undefined && !['host', 'content-length', 'connection'].includes(name))
        headers.set(name, Array.isArray(value) ? value.join(',') : value);
    const localOrigin = 'http://' + request.headers.host;
    if (headers.get('origin') === localOrigin) headers.set('origin', canonical);
    headers.set('cf-access-jwt-assertion', owner);
    headers.set('x-review-time', String(stamp));
    const result = await worker.fetch(canonical + request.url, {
      method: request.method,
      headers,
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
    });
    const count = Number(result.headers.get('X-Review-D1-Calls') ?? 0);
    calls.push({
      path: request.url,
      method: request.method,
      status: result.status,
      count,
      milliseconds: performance.now() - started,
    });
    assert(count <= 50, 'Each real product request stays within fifty D1 calls');
    response.writeHead(result.status, Object.fromEntries(result.headers));
    if (result.body) {
      const stream = Readable.fromWeb(result.body);
      stream.on('error', () => response.destroy());
      response.on('close', () => stream.destroy());
      stream.pipe(response);
    } else response.end();
  } catch (error) {
    failures.push(String(error));
    response.writeHead(500);
    response.end('Native archive verification failed');
  }
});
const incomingRaw = 'Private original\0λ😀\n' + '🫖'.repeat(17000);
let archivePath;
try {
  await native.listen();
  await worker.applyD1Migrations('DB');
  env = await worker.getEnv();
  const source = openDatabase(':memory:');
  try {
    source.sqlite
      .prepare(
        "INSERT INTO feeds(id,url,title,kind) VALUES(1,'mailto:private@incoming.test','Private incoming sender','newsletter')",
      )
      .run();
    source.sqlite
      .prepare(
        "INSERT INTO articles(id,feed_id,guid,url,title,content_html,raw_html,published_at,hash,read_at,starred_at) VALUES(42,1,'incoming','https://incoming.test/letter','Incoming private letter',?,?,1000,'incoming',2000,3000)",
      )
      .run('<p>Incoming private reading.</p>', incomingRaw);
    const story = source.sqlite.prepare(
      'INSERT INTO articles(id,feed_id,guid,url,title,content_html,raw_html,published_at,hash) VALUES(?,1,?,?,?,?,?,1000,?)',
    );
    source.sqlite.transaction(() => {
      for (let index = 0; index < 1000; index++)
        story.run(
          43 + index,
          'story-' + index,
          'https://incoming.test/story/' + index,
          'Story ' + index,
          '<p>Reading entry ' + index + '</p>',
          'Original ' + index,
          'hash-' + index,
        );
    })();
    source.sqlite.prepare("UPDATE sqlite_sequence SET seq=9500 WHERE name='articles'").run();
    const bytes = await exportNodeArchive(source, {
      createdAt: new Date(stamp).toISOString(),
      preferences: { theme: 'dark' },
    });
    archivePath = path.join(output, 'incoming.brew');
    await writeFile(archivePath, bytes);
  } finally {
    source.close();
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  for (const name of ['chromium', 'firefox']) {
    if (process.env.BREW_BROWSER_TEST_BROWSER && process.env.BREW_BROWSER_TEST_BROWSER !== name)
      continue;
    const tables = (
      await env.DB.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
    ).results
      .map((row) => row.name)
      .filter(
        (name) =>
          /^[a-z][a-z0-9_]*$/.test(name) &&
          name !== 'd1_migrations' &&
          name !== 'articles_fts' &&
          !name.startsWith('articles_fts_') &&
          !name.startsWith('sqlite_'),
      );
    await env.DB.batch([
      env.DB.prepare('PRAGMA defer_foreign_keys=ON'),
      ...tables.map((name) => env.DB.prepare('DELETE FROM "' + name + '"')),
      env.DB.prepare('DELETE FROM __brew_archive_jobs'),
      env.DB.prepare('DELETE FROM __brew_archive_check'),
      env.DB.prepare('DELETE FROM sqlite_sequence'),
      env.DB.prepare(
        'UPDATE __brew_library_identity SET epoch=lower(hex(randomblob(16))) WHERE id=1',
      ),
      env.DB.prepare(
        "INSERT INTO feeds(id,url,title) VALUES(1,'https://before.test/feed','Previous feed')",
      ),
      env.DB.prepare(
        "INSERT INTO articles(id,feed_id,guid,url,title,raw_html,published_at,hash) VALUES(42,1,'previous','https://before.test/letter','Previous letter','Previous private original',100,'previous')",
      ),
      env.DB.prepare("UPDATE sqlite_sequence SET seq=20000 WHERE name='articles'"),
    ]);
    const beforeEpoch = (await env.DB.prepare('SELECT epoch FROM __brew_library_identity').first())
      .epoch;
    const browser = await { chromium, firefox }[name].launch(browserLaunchOptions(name));
    let page, context;
    const errors = [],
      consoleErrors = [],
      requestFailures = [];
    try {
      context = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
        acceptDownloads: true,
      });
      await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
      context.on('request', (request) => {
        const url = new URL(request.url());
        if (['http:', 'https:'].includes(url.protocol) && url.origin !== origin)
          failures.push('Unexpected browser request: ' + url.origin + url.pathname);
      });
      page = await context.newPage();
      await page.clock.setFixedTime(new Date(stamp));
      page.on('pageerror', (error) => errors.push(String(error)));
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text());
      });
      page.on('requestfailed', (request) =>
        requestFailures.push({ url: request.url(), failure: request.failure() }),
      );
      await page.goto(origin + '/settings/runs');
      const exported = page.getByRole('button', { name: 'Export .brew file', exact: true });
      await expect(exported).toBeEnabled();
      await page.evaluate(() => {
        window.__archiveExportEvents = [];
        const original = document.querySelector('[data-brew-action="export-library"]');
        for (const type of ['pointerdown', 'pointerup', 'click'])
          document.addEventListener(
            type,
            (event) => {
              const button = event.target?.closest?.('button');
              if (button || window.__archiveExportEvents.length)
                window.__archiveExportEvents.push({
                  type,
                  text: button?.textContent,
                  target: event.target?.tagName,
                  x: event.clientX,
                  y: event.clientY,
                  scrollY: window.scrollY,
                  at: performance.now(),
                  originalConnected: original?.isConnected,
                  currentRect: document
                    .querySelector('[data-brew-action="export-library"]')
                    ?.getBoundingClientRect()
                    .toJSON(),
                  disabled: button?.disabled,
                  fonts: document.fonts.status,
                  rect: button?.getBoundingClientRect().toJSON(),
                });
            },
            true,
          );
      });
      const [download] = await Promise.all([page.waitForEvent('download'), exported.click()]);
      const exportPath = path.join(output, name + '-export.brew');
      await download.saveAs(exportPath);
      const inspected = await inspectNodeArchive(new Uint8Array(await readFile(exportPath)));
      assert.equal(inspected.manifest.source, 'cloudflare');
      assert.equal(inspected.manifest.version, 2);
      assert(inspected.manifest.clientState);
      assert.equal(inspected.manifest.migrations.length, 23);
      const articles = inspected.rows.tables.find((table) => table.name === 'articles');
      assert.equal(articles.rows[0][articles.columns.indexOf('title')], 'Previous letter');
      const open = page.getByRole('button', { name: 'Import', exact: true });
      const corrupted = Buffer.from(await readFile(archivePath));
      corrupted[128] ^= 1;
      const uploadsBefore = calls.filter(
        (call) => call.path === '/api/archive/staged/upload',
      ).length;
      await open.click();
      await page.getByLabel('Brew archive', { exact: true }).setInputFiles({
        name: 'corrupted.brew',
        mimeType: 'application/vnd.brew+zip',
        buffer: corrupted,
      });
      await expect(page.getByRole('alert')).toContainText(/archive|SQLite|checksum|ZIP|Brew/i);
      assert.equal(
        calls.filter((call) => call.path === '/api/archive/staged/upload').length,
        uploadsBefore,
      );
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await open.click();
      await page.getByLabel('Brew archive', { exact: true }).setInputFiles(archivePath);
      await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible({
        timeout: 30000,
      });
      assert.equal(
        (await env.DB.prepare('SELECT title FROM articles').first()).title,
        'Previous letter',
      );
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(open).toBeFocused();
      await open.click();
      await page.getByLabel('Brew archive', { exact: true }).setInputFiles(archivePath);
      await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible({
        timeout: 30000,
      });
      await page.screenshot({ path: path.join(output, name + '-review-light.png') });
      await page.evaluate(() => {
        localStorage.setItem('brew:theme', 'dark');
        window.dispatchEvent(new Event('brew:preferences-changed'));
      });
      await expect(page.locator('html')).toHaveAttribute('data-resolved-theme', 'dark');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: path.join(output, name + '-review-phone.png') });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      await page.setViewportSize({ width: 1440, height: 1000 });
      const beforeClient = [
        ['brew:theme', 'system'],
        [
          'brew:saved-searches',
          JSON.stringify([
            { id: 'previous', name: 'Before confirmation', query: 'λ😀 '.repeat(18000) },
          ]),
        ],
        ['brew:reading-prefs', '{"font":"sans","width":"wide","unknown":"before"}'],
        ['brew:density:all:root', 'title'],
      ];
      const beforeSession = JSON.stringify({
        search: { id: 'deleted', name: 'Previous deletion', query: 'before' },
        index: 0,
        expiresAt: stamp + 86400000,
      });
      await page.evaluate(
        ({ entries, undo }) => {
          for (const [key, value] of entries) localStorage.setItem(key, value);
          sessionStorage.setItem('brew:saved-search-undo', undo);
          localStorage.setItem('brew:relay-token', 'keep-local');
        },
        { entries: beforeClient, undo: beforeSession },
      );
      let confirmCount = 0,
        reviewId;
      await page.route('**/api/archive/staged/*/confirm', async (route) => {
        confirmCount++;
        reviewId = new URL(route.request().url()).pathname.split('/').at(-2);
        try {
          await route.fetch();
          await route.abort('failed');
        } catch (error) {
          failures.push('Confirmation interception: ' + String(error));
        }
      });
      await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Undo import', exact: true })).toBeVisible();
      assert.equal(confirmCount, 1);
      assert(reviewId);
      const queryPlan = await worker.fetch(canonical + '/__review/plan?id=' + reviewId);
      await writeFile(
        path.join(output, name + '-query-plan.json'),
        JSON.stringify(await queryPlan.json(), null, 2) + '\n',
      );
      assert(
        calls.filter(
          (call) =>
            call.path.includes('/api/archive/staged/' + reviewId + '/') && call.method === 'PUT',
        ).length < 100,
        'One thousand stories use fewer than one hundred bounded upload requests',
      );
      assert.deepEqual(
        await env.DB.prepare('SELECT title,raw_html,read_at,starred_at FROM articles').first(),
        {
          title: 'Incoming private letter',
          raw_html: incomingRaw,
          read_at: 2000,
          starred_at: 3000,
        },
      );
      const stale = await worker.fetch(canonical + '/api/articles/42', {
        method: 'PATCH',
        headers: {
          origin: canonical,
          'sec-fetch-site': 'same-origin',
          'cf-access-jwt-assertion': owner,
          'x-brew-library-epoch': beforeEpoch,
          'Content-Type': 'application/json',
        },
        body: '{"starred":false}',
      });
      assert.equal(stale.status, 409);
      const staleUpload = await page.request.post(origin + '/api/archive/staged/upload', {
        headers: { origin, 'x-brew-library-epoch': beforeEpoch },
        data: {},
      });
      assert.equal(staleUpload.status(), 409, 'An old view cannot admit a new archive upload');
      await stale.body?.cancel();
      const missing = await worker.fetch(canonical + '/api/articles/42', {
        method: 'PATCH',
        headers: {
          origin: canonical,
          'sec-fetch-site': 'same-origin',
          'cf-access-jwt-assertion': owner,
          'Content-Type': 'application/json',
        },
        body: '{"starred":false}',
      });
      assert.equal(missing.status, 409);
      await missing.body?.cancel();
      assert.equal(
        (await env.DB.prepare('SELECT starred_at FROM articles WHERE id=42').first()).starred_at,
        3000,
      );
      assert.equal(
        (
          await env.DB.prepare(
            "SELECT count(*) AS n FROM articles_fts WHERE articles_fts MATCH 'Incoming'",
          ).first()
        ).n,
        1,
      );
      assert.equal(await page.evaluate(() => localStorage.getItem('brew:theme')), 'dark');
      assert.deepEqual(
        await page.evaluate(() => [
          localStorage.getItem('brew:saved-searches'),
          localStorage.getItem('brew:density:all:root'),
          sessionStorage.getItem('brew:saved-search-undo'),
        ]),
        [null, null, null],
      );
      assert.equal(
        await page.evaluate(() => localStorage.getItem('brew:reading-prefs')),
        beforeClient[2][1],
      );
      const settingsBefore = (await env.DB.prepare('SELECT * FROM settings ORDER BY key').all())
        .results;
      const quiet = await worker.fetch(canonical + '/__review/scheduled');
      assert.deepEqual(await quiet.json(), { calls: 1 });
      assert.deepEqual(
        (await env.DB.prepare('SELECT * FROM settings ORDER BY key').all()).results,
        settingsBefore,
      );
      const [previousDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download previous library', exact: true }).click(),
      ]);
      const previousPath = path.join(output, name + '-previous.brew');
      await previousDownload.saveAs(previousPath);
      const previous = await inspectNodeArchive(new Uint8Array(await readFile(previousPath)));
      assert.equal(previous.manifest.version, 2);
      for (const [key, value] of beforeClient)
        assert(
          previous.manifest.clientState.entries.some(
            ([scope, k, v]) => scope === 'local' && k === key && v === value,
          ),
          key,
        );
      assert(previous.manifest.clientState.entries.every(([scope]) => scope === 'local'));
      const previousArticles = previous.rows.tables.find((table) => table.name === 'articles');
      assert.equal(
        previousArticles.rows[0][previousArticles.columns.indexOf('title')],
        'Previous letter',
      );
      await page.reload();
      await page.getByRole('button', { name: 'Undo import', exact: true }).click();
      await expect(page.getByText('Library import undone.', { exact: true })).toBeVisible();
      assert.equal(await page.evaluate(() => localStorage.getItem('brew:theme')), 'system');
      assert.deepEqual(
        await page.evaluate(
          (keys) => keys.map((key) => localStorage.getItem(key)),
          beforeClient.map(([key]) => key),
        ),
        beforeClient.map(([, value]) => value),
      );
      assert.equal(
        await page.evaluate(() => sessionStorage.getItem('brew:saved-search-undo')),
        beforeSession,
      );
      await page.unroute('**/api/archive/staged/*/confirm');
      // Reimport the real full-state export as well as the legacy Node file above.
      await open.click();
      await page.getByLabel('Brew archive', { exact: true }).setInputFiles(exportPath);
      await expect(page.getByRole('table', { name: 'Library replacement review' })).toBeVisible({
        timeout: 30000,
      });
      await page.getByRole('button', { name: 'Replace my library', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Undo import', exact: true })).toBeVisible();
      const incomingClient = new Map(
        inspected.manifest.clientState.entries.map(([, key, value]) => [key, value]),
      );
      const clientKeys = [
        ...new Set([
          ...beforeClient.map(([key]) => key),
          ...incomingClient.keys(),
          'brew:last-export',
        ]),
      ];
      assert.deepEqual(
        await page.evaluate((keys) => keys.map((key) => localStorage.getItem(key)), clientKeys),
        clientKeys.map((key) => incomingClient.get(key) ?? null),
      );
      assert.equal(
        await page.evaluate(() => sessionStorage.getItem('brew:saved-search-undo')),
        null,
      );
      assert.equal(
        await page.evaluate(() => localStorage.getItem('brew:relay-token')),
        'keep-local',
      );
      await page.getByRole('button', { name: 'Undo import', exact: true }).click();
      await expect(page.getByText('Library import undone.', { exact: true })).toBeVisible();
      assert.deepEqual(
        await page.evaluate(
          (keys) => keys.map((key) => localStorage.getItem(key)),
          beforeClient.map(([key]) => key),
        ),
        beforeClient.map(([, value]) => value),
      );
      assert.equal(
        await page.evaluate(() => sessionStorage.getItem('brew:saved-search-undo')),
        beforeSession,
      );
      assert.equal(
        (
          await env.DB.prepare(
            "SELECT count(*) AS n FROM articles_fts WHERE articles_fts MATCH 'Previous'",
          ).first()
        ).n,
        1,
      );
      assert.equal(
        (await env.DB.prepare('SELECT title FROM articles').first()).title,
        'Previous letter',
      );
      assert.equal(
        (await env.DB.prepare("SELECT seq FROM sqlite_sequence WHERE name='articles'").first()).seq,
        20000,
      );
      const specResponse = await page.request.get(origin + '/api/openapi.json');
      const currentReceipt = await (
        await page.request.get(origin + '/api/archive/staged/recent')
      ).json();
      const recovered = await page.request.post(
        origin + `/api/archive/staged/${currentReceipt.id}/recover`,
        {
          headers: { origin },
          data: { epoch: currentReceipt.clientState.epoch, status: currentReceipt.status },
        },
      );
      assert.equal(recovered.status(), 200);
      assert.equal((await recovered.json()).clientState.recoveryOnly, true);
      const repair = {
        id: randomUUID().replaceAll('-', ''),
        epoch: currentReceipt.clientState.epoch,
      };
      for (let attempt = 0; attempt < 2; attempt++)
        assert.equal(
          (
            await page.request.post(origin + '/api/archive/staged/repair', {
              headers: { origin },
              data: repair,
            })
          ).status(),
          200,
        );
      assert.equal(
        (await env.DB.prepare('SELECT title FROM articles').first()).title,
        'Previous letter',
      );
      assert.equal(specResponse.status(), 200);
      const spec = await specResponse.json();
      await SwaggerParser.validate(spec);
      assert(spec.paths['/api/archive/staged/{id}/confirm']);
      assert(spec.paths['/api/archive/staged/{id}/recover']);
      assert(spec.paths['/api/archive/staged/repair']);
      assert.deepEqual(errors, []);
      const report = {
        name,
        checks: [
          'real owner Access and native D1/R2/Worker',
          'actual client SQLite export inspected by Node',
          'real Node archive upload, review, Cancel and atomic confirmation',
          'lost acknowledgement recovery and reload Undo',
          'byte-exact private originals, read/star, sequence history and FTS',
          'old view rejected; cron quiet before initialization',
          'previous-library download; original settings/phone review geometry',
          'generated staged OpenAPI',
        ],
        maxD1Calls: Math.max(...calls.map((call) => call.count)),
      };
      reports.push(report);
      console.log(JSON.stringify(report));
    } catch (error) {
      failures.push(name + ': ' + String(error));
      if (page) {
        const captured = await Promise.allSettled([
          page.screenshot({ path: path.join(output, name + '-failure.png'), fullPage: true }),
          (async () => {
            const state = await page.evaluate(() => ({
              url: window.location.href,
              fonts: document.fonts.status,
              events: window.__archiveExportEvents,
              alerts: [...document.querySelectorAll('[role="alert"]')].map(
                (node) => node.textContent,
              ),
              transfer: document.querySelector('#library-transfer')?.textContent,
              scrollY: window.scrollY,
              viewport: { width: window.innerWidth, height: window.innerHeight },
            }));
            await writeFile(
              path.join(output, name + '-failure.json'),
              JSON.stringify(
                { error: String(error), errors, consoleErrors, requestFailures, state },
                null,
                2,
              ),
            );
          })(),
        ]);
        for (const capture of captured)
          if (capture.status === 'rejected')
            failures.push('Failure capture: ' + String(capture.reason));
      }
      throw error;
    } finally {
      if (context)
        await context.tracing
          .stop({ path: path.join(output, name + '-trace.zip') })
          .catch((error) => failures.push('Trace capture: ' + String(error)));
      await browser.close();
    }
  }
  for (const headers of [
    { origin: 'https://foreign.test' },
    { origin: canonical, authorization: 'Bearer scoped-token' },
  ]) {
    const response = await worker.fetch(canonical + '/api/archive/staged/export', {
      method: 'POST',
      headers: { ...headers, 'cf-access-jwt-assertion': owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: randomUUID().replaceAll('-', '') }),
    });
    assert.equal(response.status, 403);
    await response.body?.cancel();
  }
  const tooLarge = await worker.fetch(canonical + '/api/archive/staged/export', {
    method: 'POST',
    headers: {
      origin: canonical,
      'cf-access-jwt-assertion': owner,
      'Content-Type': 'application/json',
    },
    body: ' '.repeat(600 * 1024 + 1),
  });
  assert.equal(tooLarge.status, 413);
  await tooLarge.body?.cancel();
  assert.deepEqual(failures, []);
  await writeFile(
    path.join(output, 'report.json'),
    JSON.stringify({ reports, calls, failures }, null, 2) + '\n',
  );
} finally {
  server.closeAllConnections();
  await writeFile(
    path.join(output, 'observed-calls.json'),
    JSON.stringify({ reports, calls, failures }, null, 2) + '\n',
  );
  await new Promise((resolve) => server.close(resolve));
  await native.close();
}
