/* global document, innerWidth, Storage, DOMException */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { URL } from 'node:url';
import { createHash } from 'node:crypto';
import { chromium, firefox, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { browserLaunchOptions } from './lib/browser-launch.mjs';
import { verifyStaticOutput } from './verify-static-output.mjs';

const root = await fs.mkdtemp(path.join(tmpdir(), 'brew-static-browser-'));
const output = path.resolve('test-results/static-publish');
await fs.mkdir(output, { recursive: true });
const base = 'https://tanzir71.github.io/brew/';
async function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(stderr + stdout)),
    );
  });
}
const options = JSON.parse(
  await run(['--import', 'tsx', 'targets/static/test/fixture.ts', root, '--private-email-feed']),
);
await run([
  'packages/cli/bin/brew-reader.mjs',
  'publish',
  '--database',
  options.database,
  '--out',
  options.output,
  '--base-url',
  base,
  '--title',
  options.title,
  '--description',
  options.description,
]);
const html = await verifyStaticOutput(options.output);
const remoteOptions = JSON.parse(
  await run([
    '--import',
    'tsx',
    'targets/static/test/fixture.ts',
    path.join(root, 'remote'),
    '--remote-images',
  ]),
);
await run([
  'packages/cli/bin/brew-reader.mjs',
  'publish',
  '--database',
  remoteOptions.database,
  '--out',
  remoteOptions.output,
  '--base-url',
  base,
]);
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};
const results = [];
const assets = JSON.parse(await fs.readFile('design/static-published-assets.json', 'utf8')).assets;
for (const asset of assets) {
  const bytes = await fs.readFile('targets/static/assets/' + asset.file);
  assert(bytes.length > 0);
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    asset.sha256,
    'Original Figma asset changed: ' + asset.file,
  );
}
async function routeSite(context, errors, directory = options.output) {
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!url.href.startsWith(base)) {
      errors.push('Unexpected external request: ' + url.href);
      return route.abort();
    }
    const file = path.resolve(
      directory,
      decodeURIComponent(url.pathname.slice('/brew/'.length)) || 'index.html',
    );
    assert(file.startsWith(directory + path.sep));
    try {
      return route.fulfill({
        body: await fs.readFile(file),
        contentType: types[path.extname(file)] ?? 'application/octet-stream',
      });
    } catch {
      errors.push('Missing output: ' + url.href);
      return route.fulfill({ status: 404, body: 'Missing' });
    }
  });
}
for (const [engine, type] of [
  ['chromium', chromium],
  ['firefox', firefox],
]) {
  const browser = await type.launch(browserLaunchOptions(engine));
  try {
    const errors = [];
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      colorScheme: 'light',
    });
    await routeSite(context, errors);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(base + 'index.html');
    await page.evaluate(() => document.fonts.ready);
    await expect(
      page.getByRole('heading', { name: 'Morning', exact: true, level: 1 }),
    ).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Read-only notice' })).toContainText(
      'Last built',
    );
    await expect(page.locator('.pub-private')).toContainText('One private section');
    const geometry = await page.locator('.pub-column').boundingBox();
    assert.equal(geometry.width, 680);
    assert.equal(geometry.x, 380);
    const images = await page.locator('img').evaluateAll((nodes) =>
      nodes.map((image) => ({
        url: image.getAttribute('src'),
        natural: [image.naturalWidth, image.naturalHeight],
        rendered: [image.getBoundingClientRect().width, image.getBoundingClientRect().height],
        complete: image.complete,
      })),
    );
    for (const image of images)
      assert(image.complete && image.natural[0] > 0, 'Original asset did not load: ' + image.url);
    for (const [name, size] of [
      ['lead.svg', [680, 320]],
      ['tools.png', [120, 84]],
      ['variables.png', [120, 84]],
    ]) {
      const found = images.find((image) => image.url.endsWith(name));
      assert.deepEqual(found.natural, size);
      assert.deepEqual(found.rendered, size);
    }
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator('html')).toHaveAttribute('data-resolved-theme', theme);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          'Page cropped on phone',
        );
        await page.screenshot({
          path: path.join(output, `${engine}-${theme}-${width}.png`),
          fullPage: true,
        });
      }
    }
    // Axe injects temporary inline measurement styles. Permit those only in an
    // audit profile; every product interaction uses the normal enforced CSP.
    const audit = await browser.newContext({
      bypassCSP: true,
      viewport: { width: 1440, height: 1000 },
      colorScheme: 'light',
    });
    await routeSite(audit, errors);
    const auditPage = await audit.newPage();
    await auditPage.goto(base + 'index.html');
    for (const theme of ['light', 'dark']) {
      await auditPage.emulateMedia({ colorScheme: theme });
      for (const width of [1440, 390]) {
        await auditPage.setViewportSize({ width, height: 1000 });
        const violations = (await new AxeBuilder({ page: auditPage }).analyze()).violations.filter(
          (v) => ['serious', 'critical'].includes(v.impact),
        );
        assert.deepEqual(violations, [], `${engine} ${theme} ${width} accessibility`);
      }
    }
    await audit.close();
    const links = await page
      .locator('.pub-footer a[href], .pub-header nav a[href], .pub-archive a[href]')
      .evaluateAll((nodes) => nodes.map((node) => node.href));
    for (const url of links.filter((url) => url.startsWith(base))) {
      const file = path.resolve(
        options.output,
        new URL(url).pathname.slice('/brew/'.length) || 'index.html',
      );
      assert((await fs.stat(file)).isFile(), 'Broken published endpoint: ' + url);
    }
    // A real article click remembers this story on the origin; there is no server write.
    await context.unroute('**/*');
    await routeSite(context, errors);
    await context.route('https://example.com/**', (route) =>
      route.fulfill({ body: 'Public source article', contentType: 'text/html' }),
    );
    const story = page.locator('[data-read-item]').first();
    const popupPromise = page.waitForEvent('popup');
    await story.getByRole('link').click();
    await (await popupPromise).close();
    await expect(story).toHaveClass(/is-read/);
    await page.reload();
    await page.evaluate(() => document.fonts.ready);
    await expect(page.locator('[data-read-item]').first()).toHaveClass(/is-read/);
    const isolated = await browser.newContext();
    await routeSite(isolated, errors);
    const other = await isolated.newPage();
    await other.goto(base + 'index.html');
    await other.evaluate(() => document.fonts.ready);
    await expect(other.locator('[data-read-item]').first()).not.toHaveClass(/is-read/);
    await isolated.close();
    await page.goto(base + 'archive.html');
    await page.evaluate(() => document.fonts.ready);
    const search = page.getByRole('searchbox', { name: 'Search public issues' });
    await search.fill('SQLite');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.locator('#search-status')).toHaveText('5 public issues found.');
    await expect(page.locator('#search-results a')).toHaveCount(5);
    const firstLink = await page.locator('#search-results a').first().getAttribute('href');
    assert(firstLink.startsWith(base + 'b/morning/'));
    assert(!firstLink.includes('/brew/brew/'));
    await page.locator('#search-results a').first().click();
    await expect(
      page.getByRole('heading', { name: 'Morning', exact: true, level: 1 }),
    ).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.goto(base + 'archive.html');
    await page.evaluate(() => document.fonts.ready);
    await search.fill('vaultsaffron');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.locator('#search-status')).toHaveText('0 public issues found.');
    assert.deepEqual(errors, []);
    results.push({
      engine,
      ...html,
      geometry,
      images,
      searchResults: 5,
      privateSearchResults: 0,
      readState: 'persists locally; isolated across profiles',
      errors,
    });
    await context.close();
    const denied = await browser.newContext();
    await denied.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException('Storage denied', 'QuotaExceededError');
      };
    });
    await routeSite(denied, errors, remoteOptions.output);
    let imageRequests = 0;
    await denied.route('https://images.example.com/**', async (route) => {
      imageRequests++;
      return route.fulfill({
        body: await fs.readFile('targets/static/assets/lead.svg'),
        contentType: 'image/svg+xml',
      });
    });
    await denied.route('https://example.com/**', (route) =>
      route.fulfill({ body: 'Public article', contentType: 'text/html' }),
    );
    const blocked = await denied.newPage();
    await blocked.goto(base + 'index.html');
    assert.equal(imageRequests, 0, 'External image loaded before consent');
    await blocked.getByRole('button', { name: 'Load image from images.example.com' }).click();
    await expect.poll(() => imageRequests).toBe(1);
    await expect(blocked.locator('img[src="https://images.example.com/public.svg"]')).toBeVisible();
    const opened = blocked.waitForEvent('popup');
    await blocked.locator('[data-read-item]').first().getByRole('link').click();
    await (await opened).close();
    await expect(blocked.locator('#read-feedback')).toHaveText(
      'This browser could not remember your read state.',
    );
    await blocked.reload();
    await blocked.evaluate(() => document.fonts.ready);
    await expect(blocked.locator('[data-read-item]').first()).not.toHaveClass(/is-read/);
    assert.equal(imageRequests, 1, 'Remote image consent persisted across reload');
    assert.deepEqual(errors, []);
    await denied.close();
  } finally {
    await browser.close();
  }
}
await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(results, null, 2));
process.stdout.write(JSON.stringify(results) + '\n');
