/* global window, document, fetch, localStorage, sessionStorage, Request, getComputedStyle, performance */
import { Buffer } from 'node:buffer';
import AxeBuilder from '@axe-core/playwright';
import { URL } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { chromium, firefox, expect } from '@playwright/test';
import { browserLaunchOptions } from './lib/browser-launch.mjs';
import { inspectNodeArchive } from '../dist/targets/node/src/ports/archive.js';
import { newBrewSection } from '../dist/packages/core/src/composition-model.js';

const root = path.resolve('docs/browser');
const publicUrl = process.env.BREW_BROWSER_APP_URL
  ? new URL(process.env.BREW_BROWSER_APP_URL)
  : null;
const output = process.env.BREW_BROWSER_APP_REPORT_DIR ?? 'test-results/browser-app';
const prefix = publicUrl?.pathname ?? '/brew/browser/';
const mime = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};
const misses = [];
const reports = [];
const failures = [];
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/favicon.ico') {
      response.writeHead(204);
      response.end();
      return;
    }
    assert(url.pathname.startsWith(prefix));
    const file = path.resolve(root, url.pathname.slice(prefix.length) || 'index.html');
    assert(file.startsWith(root + path.sep));
    response.setHeader('Content-Type', mime[path.extname(file)] ?? 'application/octet-stream');
    response.end(await readFile(file));
  } catch {
    misses.push(request.url);
    response.writeHead(404);
    response.end('Missing static asset');
  }
});
await mkdir(output, { recursive: true });
const design = JSON.parse(await readFile('design/first-run-assets.json', 'utf8'));
for (const asset of design.assets) {
  const bytes = await readFile(path.join('packages/web/public', asset.file));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256, asset.file);
  assert.deepEqual(
    await readFile(path.join(root, asset.file)),
    bytes,
    'Built original Figma export ' + asset.file,
  );
  const svg = bytes.toString('utf8').match(/<svg\b[^>]*>/)?.[0];
  for (const dimension of ['width', 'height'])
    assert.equal(
      Number(svg?.match(new RegExp(dimension + '="([\\d.]+)"'))?.[1]),
      asset[dimension],
      asset.file + ' ' + dimension,
    );
}
assert.equal(
  createHash('sha256')
    .update(await readFile('packages/web/public/figma/components/fb52b.svg'))
    .digest('hex'),
  design.assets.find((asset) => asset.export === 'fb52b.svg').sha256,
  'Reuse the original shared wordmark point',
);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = publicUrl?.origin ?? 'http://127.0.0.1:' + server.address().port;
async function api(page, url, method = 'GET', value) {
  return page.evaluate(
    async ({ url, method, value }) => {
      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: value === undefined ? undefined : JSON.stringify(value),
      });
      return { status: response.status, value: await response.json() };
    },
    { url, method, value },
  );
}
async function imagesLoaded(page) {
  assert((await page.locator('.brew-edition img').count()) >= 4);
  await expect
    .poll(() =>
      page
        .locator('.brew-edition img')
        .evaluateAll((images) =>
          images
            .filter((image) => !image.complete || !image.naturalWidth)
            .map((image) => image.getAttribute('src')),
        ),
    )
    .toEqual([]);
}
try {
  for (const [name, type] of [
    ['chromium', chromium],
    ['firefox', firefox],
  ]) {
    if (process.env.BREW_BROWSER_TEST_BROWSER && process.env.BREW_BROWSER_TEST_BROWSER !== name)
      continue;
    const browser = await type.launch(browserLaunchOptions(name));
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    const errors = [];
    const remote = new Set();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    context.on('request', (request) => {
      if (!request.url().startsWith(origin) && /^https?:/.test(request.url()))
        remote.add(request.url());
    });
    const report = { name, checks: [] };
    reports.push(report);
    try {
      const started = Date.now();
      await page.goto(origin + prefix);
      await page
        .getByRole('heading', { name: 'Where should Brew run?' })
        .waitFor({ timeout: 10000 });
      await page.evaluate(() => document.fonts.ready);
      const actions = await page
        .locator('.first-run-cta')
        .evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().bottom),
        );
      assert(
        Math.max(...actions) - Math.min(...actions) < 1,
        'Mode card actions must be bottom aligned',
      );
      await page.screenshot({
        path: path.join(output, `${name}-first-run-light.png`),
        fullPage: true,
      });
      await page.getByRole('button', { name: 'Start here', exact: true }).click();
      await page.getByRole('heading', { name: 'Morning', exact: true }).waitFor({ timeout: 10000 });
      report.coldStartMs = Date.now() - started;
      assert(
        report.coldStartMs < 10000,
        'Cold first-run navigation and Start here exceed ten seconds',
      );
      await imagesLoaded(page);
      const initial = await api(page, '/api/browser/start');
      assert.equal(initial.status, 200);
      assert(initial.value.ready);
      const caps = await api(page, '/api/capabilities');
      assert.equal(caps.value.mode, 'browser');
      assert.equal(caps.value.backgroundFetch.kind, 'while-open');
      assert.equal(caps.value.inboundMail, 'email-to-feed');
      assert.equal(caps.value.emailDelivery, null);
      assert.equal(caps.value.fetchConfigured, false);
      assert.equal(caps.value.readerApi, false);
      assert.equal(caps.value.mcp, null);
      assert.equal(caps.value.webmcp, false);
      const articles = await api(page, '/api/articles?limit=50');
      assert.equal(articles.value.items.length, 13);
      assert.equal((await api(page, '/api/feeds')).value.length, 3);
      assert.deepEqual((await api(page, '/api/browser/start', 'POST')).value, initial.value);
      assert.equal((await api(page, '/api/articles?limit=50')).value.items.length, 13);
      report.checks.push('cold start, real samples, original images, capabilities and idempotence');
      const featureConfig = (await api(page, '/api/brew-configs')).value[0];
      const featureArticle = articles.value.items.find((item) => /Figma/i.test(item.title));
      assert(featureArticle);
      const featureDraft = {
        name: 'Figma features',
        enabled: true,
        scope: {},
        matchType: 'all',
        conditions: [{ field: 'url', operator: 'equals', value: featureArticle.url }],
        actions: [
          { type: 'highlight', color: '#6e9278' },
          { type: 'feature_in_brew', brewConfigId: featureConfig.id },
        ],
        stopProcessing: false,
      };
      const createdFeature = await api(page, '/api/actions', 'POST', {
        kind: 'create_rule',
        draft: featureDraft,
        confirm: true,
        requestId: 'browser-feature-create-001',
      });
      assert.equal(createdFeature.status, 200);
      const featureRuleId = createdFeature.value.targetId;
      const featureDefinition = (await api(page, '/api/rules')).value.find(
        (rule) => rule.id === featureRuleId,
      );
      assert.deepEqual(featureDefinition.actions, featureDraft.actions);
      const featureTwin = await api(page, `/rules/${featureRuleId}.json`);
      assert.equal(featureTwin.status, 200);
      assert.deepEqual(
        featureTwin.value.sections[0].items[0].details.actions,
        featureDraft.actions,
      );
      const featureComposition = (
        await api(page, `/api/brew-configs/${featureConfig.id}/composition`)
      ).value;
      const featurePreviewDraft = {
        ...featureComposition,
        sections: [
          {
            ...newBrewSection('browser-feature-check'),
            sources: [{ kind: 'featured' }],
            onlyUnread: false,
            depth: 'title',
          },
        ],
      };
      const featurePreview = async () => {
        const response = await api(page, `/api/brew-configs/${featureConfig.id}/preview`, 'POST', {
          draft: featurePreviewDraft,
          at: new Date().toISOString(),
        });
        assert.equal(response.status, 200);
        return response.value.snapshot.sections[0].items.map((item) => item.id);
      };
      assert.deepEqual(await featurePreview(), []);
      const firstFeature = await api(page, '/api/actions', 'POST', {
        kind: 'apply_rule',
        id: featureRuleId,
        days: 30,
        confirm: true,
        requestId: 'browser-feature-apply-001',
      });
      assert.equal(firstFeature.status, 200);
      assert.equal(firstFeature.value.matched, 1);
      assert.deepEqual(await featurePreview(), [featureArticle.id]);
      const undoneFeature = await api(page, `/api/actions/${firstFeature.value.id}/undo`, 'POST');
      assert.equal(undoneFeature.status, 200);
      assert.equal(undoneFeature.value.status, 'undone');
      assert.deepEqual(await featurePreview(), []);
      const appliedFeature = await api(page, '/api/actions', 'POST', {
        kind: 'apply_rule',
        id: featureRuleId,
        days: 30,
        confirm: true,
        requestId: 'browser-feature-apply-002',
      });
      assert.equal(appliedFeature.status, 200);
      assert.equal(appliedFeature.value.matched, 1);
      const expectedAttribution = {
        id: featureRuleId,
        name: 'Figma features',
        featuredBrews: [{ id: featureConfig.id, name: featureConfig.name }],
      };
      assert.deepEqual(
        (await api(page, '/api/articles?limit=50')).value.items.find(
          (item) => item.id === featureArticle.id,
        ).highlightedBy,
        { id: featureRuleId, name: 'Figma features' },
      );
      assert.deepEqual(
        (await api(page, `/api/articles/${featureArticle.id}`)).value.highlightedBy,
        expectedAttribution,
      );
      report.checks.push(
        'targeted feature authored through the agent-write API, actual preview isolation, owner Undo and executed rule attribution',
      );
      assert.equal(caps.value.libraryTransfer.recovery, 1);
      await page.evaluate(() =>
        localStorage.setItem('brew:client-transfer', '{unreadable browser recovery'),
      );
      await page.reload();
      const repairHere = page.getByRole('button', { name: 'Recover in this browser', exact: true });
      await expect(repairHere).toBeEnabled();
      await Promise.all([page.waitForEvent('load'), repairHere.click()]);
      await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
      assert.equal(await page.evaluate(() => localStorage.getItem('brew:client-transfer')), null);
      assert.equal((await api(page, '/api/articles?limit=50')).value.items.length, 13);
      await page.goto(origin + prefix + '#/b/1/1');
      await page.getByRole('heading', { name: 'Morning', exact: true }).waitFor();
      report.checks.push(
        'explicit recovery of unreadable origin coordination through the real browser owner, with SQL preserved',
      );
      for (const theme of ['light', 'dark']) {
        await page.evaluate(
          (theme) => (document.documentElement.dataset.resolvedTheme = theme),
          theme,
        );
        await page.screenshot({
          path: path.join(output, `${name}-brew-${theme}.png`),
          fullPage: true,
        });
        await page.setViewportSize({ width: 390, height: 844 });
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          'Phone Brew overflows the viewport',
        );
        await page.screenshot({
          path: path.join(output, `${name}-phone-${theme}.png`),
          fullPage: true,
        });
        await page.setViewportSize({ width: 1440, height: 960 });
      }
      await page.evaluate(() => (document.documentElement.dataset.resolvedTheme = 'light'));
      const markdown = page.getByRole('link', { name: 'Markdown', exact: true }).first();
      assert((await markdown.getAttribute('href')).includes(prefix + '__local/'));
      const twin = await context.newPage();
      await twin.goto(await markdown.getAttribute('href'));
      assert(
        (await twin.locator('body').innerText()).includes(
          'The quiet structure behind interfaces that feel inevitable',
        ),
      );
      await twin.close();
      assert(
        (await page.locator('link[rel="alternate"]').first().getAttribute('href')).includes(
          prefix + '__local/',
        ),
      );
      await page.getByRole('radio', { name: 'Compose', exact: true }).click();
      await expect(page.getByRole('radio', { name: 'Compose', exact: true })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      await expect(page.locator('.compose-paper')).toBeVisible();
      await page.getByRole('radio', { name: 'Email', exact: true }).click();
      await expect(page.getByRole('radio', { name: 'Email', exact: true })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      await expect
        .poll(() =>
          page
            .frameLocator('iframe[title="Email preview"]')
            .locator('img')
            .evaluateAll((images) =>
              images.every((image) => image.complete && image.naturalWidth > 0),
            ),
        )
        .toBe(true);
      await page.getByRole('radio', { name: 'Read', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Morning', exact: true })).toBeVisible({
        timeout: 10000,
      });
      report.checks.push('portable text links and real Compose/Email preview');
      const id = articles.value.items[0].id;
      const target = { kind: 'items', ids: [id] };
      const preview = await api(page, '/api/actions/mark-read/preview', 'POST', target);
      assert.equal(preview.status, 200);
      const receipt = await api(page, '/api/actions', 'POST', {
        kind: 'mark_read',
        target,
        revision: preview.value.revision,
        confirm: true,
        requestId: name + '-mark-read',
      });
      assert.equal(receipt.status, 200);
      assert.equal(receipt.value.status, 'complete');
      assert((await api(page, '/api/articles/' + id)).value.readAt);
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Morning', exact: true })).toBeVisible();
      assert((await api(page, '/api/articles/' + id)).value.readAt);
      assert.equal(
        (await api(page, '/api/actions/' + receipt.value.id + '/undo', 'POST')).status,
        200,
      );
      assert.equal((await api(page, '/api/articles/' + id)).value.readAt, null);
      report.checks.push('persistent SQL writes, action journal and Undo after reload');
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      await page.getByRole('heading', { name: 'Where Brew runs', exact: true }).waitFor();
      const row = page.locator('[data-capability="fetch"]');
      await row.getByRole('link', { name: 'Set up Feeds and full text', exact: true }).click();
      await page
        .getByRole('textbox', { name: 'Relay URL', exact: true })
        .fill('https://relay.example.test/');
      await page
        .getByLabel('Relay token', { exact: true })
        .fill('browser-app-test-token-1234567890123456');
      await page.getByRole('button', { name: 'Save relay', exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: 'Relay settings saved.' }),
      ).toBeVisible();
      const relay = await api(page, '/api/browser/relay');
      assert.deepEqual(relay.value, { endpoint: 'https://relay.example.test/', configured: true });
      assert.equal((await api(page, '/api/capabilities')).value.fetchConfigured, true);
      await page.getByRole('button', { name: 'Save relay', exact: true }).click();
      assert.deepEqual((await api(page, '/api/browser/relay')).value, relay.value);
      await page.getByRole('button', { name: 'Disconnect relay', exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: 'Relay disconnected.' }),
      ).toBeVisible();
      assert.equal((await api(page, '/api/feeds')).value.length, 3);
      assert.equal((await api(page, '/api/capabilities')).value.fetchConfigured, false);
      report.checks.push('accessible relay setup, redaction, saved-token retention and disconnect');
      await page.getByRole('button', { name: 'Close setup guide', exact: true }).click();
      const agentPreference = await page.evaluate(() => localStorage.getItem('brew:agent-mode'));
      const settingsGuide = await page.evaluate(async () => (await fetch('/llms.txt')).text());
      for (const [section, title] of [
        ['general', 'General settings'],
        ['reading', 'Reading settings'],
        ['newsletters', 'Newsletters by email'],
        ['data', 'Data & backup'],
      ]) {
        assert(settingsGuide.includes('/settings/' + section + '.md'));
        assert(settingsGuide.includes('/settings/' + section + '.json'));
        await page.goto(origin + prefix + '#/settings/' + section + '?agent=1');
        await page.reload();
        const dialog = page.getByRole('dialog', { name: title, exact: true });
        await expect(dialog).toBeVisible();
        await expect(page).toHaveTitle(title + ' · Brew');
        const href = await page
          .locator('head link[rel="alternate"][type="application/json"]')
          .getAttribute('href');
        assert.equal(
          new URL(href, page.url()).pathname,
          prefix + '__local/settings/' + section + '.json',
        );
        assert.equal(new URL(href, page.url()).search, '?agent=1');
        const twin = await api(page, href);
        assert.equal(twin.status, 200);
        assert.deepEqual(twin.value.state, { section });
        if (section === 'general' || section === 'reading')
          assert.deepEqual(twin.value.sections[0].data, {
            scope: 'this browser',
            valuesIncluded: false,
          });
        if (section === 'reading')
          await expect(
            dialog.getByRole('checkbox', { name: 'Read on scroll', exact: true }),
          ).toBeDisabled();
        if (section === 'data') {
          assert.deepEqual(twin.value.sections[1].data, { export: true, import: true });
          await dialog
            .getByRole('link', { name: 'Open library transfer controls', exact: true })
            .click();
          await expect(page).toHaveURL(
            origin + prefix + '#/settings/runs?agent=1#library-transfer',
          );
          await expect(
            page.getByRole('button', { name: 'Export .brew file', exact: true }),
          ).toBeVisible();
        }
      }
      assert.equal(
        await page.evaluate(() => localStorage.getItem('brew:agent-mode')),
        agentPreference,
      );
      report.checks.push(
        'four reloadable Settings URLs, real dialogs, matching private twins and temporary agent mode',
      );
      const privacyFeed = (await api(page, '/api/feeds')).value[0];
      await page.goto(origin + prefix + '#/feeds');
      await page
        .getByRole('article', { name: privacyFeed.title, exact: true })
        .getByRole('button', { name: `More actions for feed ${privacyFeed.title}`, exact: true })
        .click();
      await page
        .getByRole('dialog', { name: 'Feed actions', exact: true })
        .getByRole('button', { name: 'Keep as private newsletter', exact: true })
        .click();
      await expect(
        page.getByRole('status').filter({ hasText: 'is a private newsletter' }),
      ).toBeVisible();
      await page.reload();
      await expect(
        page.getByRole('article', { name: privacyFeed.title, exact: true }),
      ).toBeVisible();
      assert.equal(
        (await api(page, '/api/feeds')).value.find((feed) => feed.id === privacyFeed.id)
          .privateNewsletter,
        true,
      );
      await page.goto(origin + prefix + '#/settings/runs');
      await expect(
        page.getByRole('button', { name: 'Export .brew file', exact: true }),
      ).toBeVisible();
      report.checks.push('real browser owner privacy classification survives reload');
      await page
        .locator('.runs-transfer img')
        .evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
      const transferGeometry = await page.locator('.runs-transfer button').evaluateAll((buttons) =>
        buttons.map((button) => {
          const box = button.getBoundingClientRect(),
            image = button.querySelector('img'),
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
      assert.equal(transferGeometry.length, 2);
      assert.equal(
        await page
          .locator('.runs-transfer')
          .evaluate((element) => getComputedStyle(element).columnGap),
        '8px',
      );
      // Firefox DOMRect coordinates carry floating-point noise below a CSS layout unit.
      assert.equal(Math.round((transferGeometry[1].left - transferGeometry[0].right) * 64), 8 * 64);
      for (const button of transferGeometry) {
        assert.equal(button.height, 36);
        assert.equal(button.width, 16);
        assert.equal(button.iconHeight, 16);
        assert.equal(button.naturalWidth, 16);
      }
      const portableEntries = [
        ['brew:theme', 'dark'],
        [
          'brew:saved-searches',
          JSON.stringify([
            { id: 'portable', name: 'Portable search', query: 'café λ😀 '.repeat(16000) },
          ]),
        ],
        [
          'brew:reading-prefs',
          JSON.stringify({
            font: 'sans',
            width: 'wide',
            lineHeight: 'compact',
            future: 'exact\0λ\ud800',
          }),
        ],
        ['brew:density:feed:42', 'cards'],
        ['brew:calm', 'true'],
        ['brew:sidebar-collapsed', 'true'],
      ];
      await page.evaluate((entries) => {
        for (const [key, value] of entries) localStorage.setItem(key, value);
        localStorage.setItem('brew:relay-token', 'keep-local');
      }, portableEntries);
      await page.evaluate(() => {
        window.__archiveRequests = [];
        window.__archiveClicks = [];
        const delegate = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (!url.includes('/api/archive/')) return delegate(input, init);
          const entry = { url, method: init?.method ?? 'GET', started: performance.now() };
          window.__archiveRequests.push(entry);
          try {
            const response = await delegate(input, init);
            entry.status = response.status;
            entry.ms = performance.now() - entry.started;
            if (!response.ok) entry.error = await response.clone().text();
            return response;
          } catch (error) {
            entry.error = String(error);
            entry.ms = performance.now() - entry.started;
            throw error;
          }
        };
        const button = document.querySelector('[data-brew-action="export-library"]');
        for (const name of ['pointerdown', 'click'])
          button.addEventListener(
            name,
            () =>
              window.__archiveClicks.push({
                name,
                at: performance.now(),
                disabled: button.disabled,
              }),
            { once: true },
          );
      });
      const exportedModel = {
        enabled: true,
        provider: 'byo',
        model: 'portable-model',
        endpoint: 'https://models.example.test/v1',
        apiKey: 'private-portable-model-key',
      };
      assert.equal((await api(page, '/api/browser/ai', 'PUT', exportedModel)).status, 200);
      const exportedModelStatus = (await api(page, '/api/capabilities')).value.ai;
      const [downloaded] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Export .brew file', exact: true }).click(),
      ]);
      const archiveChunks = [];
      for await (const chunk of await downloaded.createReadStream()) archiveChunks.push(chunk);
      const archive = Buffer.concat(archiveChunks);
      const native = await inspectNodeArchive(archive);
      const featureRows = native.rows.tables.find(
        (table) => table.name === 'article_brew_features',
      );
      assert.equal(featureRows.rows.length, 1);
      assert.equal(
        featureRows.rows[0][featureRows.columns.indexOf('article_id')],
        featureArticle.id,
      );
      assert.equal(
        featureRows.rows[0][featureRows.columns.indexOf('brew_config_id')],
        featureConfig.id,
      );
      const settings = native.rows.tables.find((table) => table.name === 'settings');
      const savedModel = settings.rows.find(
        (row) => row[settings.columns.indexOf('key')] === 'ai_provider_settings',
      );
      assert.deepEqual(JSON.parse(savedModel[settings.columns.indexOf('value')]), exportedModel);
      const privacyKey = 'newsletter_privacy:feed:' + privacyFeed.id;
      assert(settings.rows.some((row) => row[settings.columns.indexOf('key')] === privacyKey));
      assert.equal(native.manifest.source, 'browser');
      assert.equal(native.manifest.version, 2);
      assert(native.manifest.clientState);
      const portableState = new Map(
        native.manifest.clientState.entries.map(([scope, key, value]) => {
          assert.equal(scope, 'local');
          return [key, value];
        }),
      );
      for (const [key, value] of portableEntries) assert.equal(portableState.get(key), value, key);
      assert(!portableState.has('brew:relay-token'));
      assert.equal(native.manifest.preferences.theme, 'dark');
      assert.equal(native.counts.articles, 13);
      assert.equal(
        (
          await api(page, '/api/browser/ai', 'PUT', {
            ...exportedModel,
            enabled: false,
            model: 'previous-model',
            endpoint: 'https://previous-model.example.test/v1',
            apiKey: 'previous-private-model-key',
          })
        ).status,
        200,
      );
      await page.evaluate(() => localStorage.setItem('brew:theme', 'light'));
      assert.equal((await api(page, '/api/articles/' + id, 'PATCH', { read: true })).status, 200);
      const chooseArchive = async () => {
        await page.getByRole('button', { name: 'Import', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Import .brew file', exact: true });
        await dialog.getByLabel('Brew archive', { exact: true }).setInputFiles({
          name: 'browser-library.brew',
          mimeType: 'application/vnd.brew+zip',
          buffer: archive,
        });
        await expect(
          dialog.getByRole('button', { name: 'Replace my library', exact: true }),
        ).toBeEnabled();
        return dialog;
      };
      let archiveDialog = await chooseArchive();
      for (const theme of ['light', 'dark']) {
        await page.evaluate(
          (theme) => (document.documentElement.dataset.resolvedTheme = theme),
          theme,
        );
        await page.screenshot({ path: path.join(output, `${name}-archive-${theme}.png`) });
        await page.setViewportSize({ width: 390, height: 844 });
        assert(
          await archiveDialog.evaluate((element) => element.scrollWidth <= element.clientWidth),
        );
        assert.deepEqual(
          (await new AxeBuilder({ page }).include('dialog[open]').analyze()).violations.filter(
            (item) => ['serious', 'critical'].includes(item.impact),
          ),
          [],
        );
        await page.screenshot({ path: path.join(output, `${name}-archive-phone-${theme}.png`) });
        await page.setViewportSize({ width: 1440, height: 960 });
      }
      await page.evaluate(() => (document.documentElement.dataset.resolvedTheme = 'light'));
      await archiveDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeFocused();
      assert((await api(page, '/api/articles/' + id)).value.readAt);
      archiveDialog = await chooseArchive();
      // These edits happen after review: Undo must preserve the confirmation-time snapshot.
      const beforeEntries = [
        ['brew:theme', 'light'],
        [
          'brew:saved-searches',
          JSON.stringify([{ id: 'before', name: 'Before confirmation', query: 'previous search' }]),
        ],
        ['brew:reading-prefs', '{"font":"serif","unknown":"before"}'],
        ['brew:density:feed:7', 'title'],
        ['brew:calm', 'false'],
        ['brew:sidebar-collapsed', 'false'],
      ];
      const previousSession = JSON.stringify({
        search: { id: 'deleted', name: 'Recover deletion', query: 'private query' },
        index: 0,
        expiresAt: Date.now() + 86400000,
      });
      await page.evaluate(
        ({ entries, undo }) => {
          for (const [key, value] of entries) localStorage.setItem(key, value);
          localStorage.removeItem('brew:density:feed:42');
          sessionStorage.setItem('brew:saved-search-undo', undo);
        },
        { entries: beforeEntries, undo: previousSession },
      );
      await page.evaluate(() => {
        const delegate = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await delegate(input, init);
          const url = input instanceof Request ? input.url : String(input);
          if (/\/api\/archive\/[^/]+\/confirm$/.test(url)) {
            sessionStorage.setItem(
              'archive-confirm-attempts',
              String(Number(sessionStorage.getItem('archive-confirm-attempts') ?? 0) + 1),
            );
            if (response.ok && !sessionStorage.getItem('archive-lost-ack')) {
              sessionStorage.setItem('archive-lost-ack', 'once');
              throw new TypeError('Simulated lost acknowledgement after durable replacement.');
            }
          }
          return response;
        };
      });
      await Promise.all([
        page.waitForEvent('load'),
        archiveDialog.getByRole('button', { name: 'Replace my library', exact: true }).click(),
      ]);
      const transferResult = page.getByRole('region', {
        name: 'Library transfer result',
        exact: true,
      });
      await expect(
        transferResult.getByRole('button', { name: 'Undo import', exact: true }),
      ).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      assert.equal(
        (await api(page, '/api/feeds')).value.find((feed) => feed.id === privacyFeed.id)
          .privateNewsletter,
        true,
      );
      report.checks.push(
        'private source identity crosses the actual browser archive download and replacement',
      );
      assert.deepEqual((await api(page, '/api/capabilities')).value.ai, exportedModelStatus);
      const applied = await page.evaluate(
        (keys) => ({
          values: keys.map((key) => localStorage.getItem(key)),
          removed: localStorage.getItem('brew:density:feed:7'),
          session: sessionStorage.getItem('brew:saved-search-undo'),
          secret: localStorage.getItem('brew:relay-token'),
          intent: localStorage.getItem('brew:client-transfer'),
        }),
        portableEntries.map(([key]) => key),
      );
      assert.deepEqual(
        applied.values,
        portableEntries.map(([, value]) => value),
      );
      assert.equal(applied.removed, null);
      assert.equal(applied.session, null);
      assert.equal(applied.secret, 'keep-local');
      assert.equal(applied.intent, null);
      assert.equal(
        await page.evaluate(() => sessionStorage.getItem('archive-confirm-attempts')),
        '1',
      );
      assert.equal((await api(page, '/api/articles/' + id)).value.readAt, null);
      await page.reload();
      await expect(
        transferResult.getByRole('button', { name: 'Undo import', exact: true }),
      ).toBeEnabled();
      // Undo reopens the database and reloads the document before the durable result is shown.
      await Promise.all([
        page.waitForEvent('load'),
        transferResult.getByRole('button', { name: 'Undo import', exact: true }).click(),
      ]);
      await expect(transferResult).toContainText('Library import undone.');
      const undoneModel = (await api(page, '/api/capabilities')).value.ai;
      assert.equal(undoneModel.state, 'off');
      assert.equal(undoneModel.model, 'previous-model');
      assert.equal(undoneModel.endpoint, 'https://previous-model.example.test/v1');
      assert.equal(undoneModel.hasKey, true);
      report.checks.push(
        'private model settings and key cross actual archive replacement and Undo without inference',
      );
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      const restored = await page.evaluate(
        (keys) => ({
          values: keys.map((key) => localStorage.getItem(key)),
          removed: localStorage.getItem('brew:density:feed:42'),
          session: sessionStorage.getItem('brew:saved-search-undo'),
          secret: localStorage.getItem('brew:relay-token'),
          intent: localStorage.getItem('brew:client-transfer'),
        }),
        beforeEntries.map(([key]) => key),
      );
      assert.deepEqual(
        restored.values,
        beforeEntries.map(([, value]) => value),
      );
      assert.equal(restored.removed, null);
      assert.equal(restored.session, previousSession);
      assert.equal(restored.secret, 'keep-local');
      assert.equal(restored.intent, null);
      assert((await api(page, '/api/articles/' + id)).value.readAt);
      report.checks.push(
        'actual format-two download inspected by Node, full raw saved searches/preferences/densities, review and Cancel, lost-acknowledgement recovery, reload Undo including confirmation-time session state',
      );
      archiveDialog = await chooseArchive();
      await page.evaluate(() => {
        const delegate = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (/\/api\/archive\/[^/]+\/acknowledge$/.test(url)) {
            sessionStorage.setItem('archive-paused-before-ack', 'yes');
            return new Promise(() => {});
          }
          return delegate(input, init);
        };
      });
      await archiveDialog.getByRole('button', { name: 'Replace my library', exact: true }).click();
      await page.waitForFunction(
        () => sessionStorage.getItem('archive-paused-before-ack') === 'yes',
      );
      await expect(
        page.getByRole('heading', { name: 'Finishing library transfer', exact: true }),
      ).toBeVisible();
      assert(await page.evaluate(() => localStorage.getItem('brew:client-transfer')));
      // The manual reload resumes recovery, then its acknowledgement reopens Brew once more.
      const recoveredReload = page.waitForEvent('load').then(() => page.waitForEvent('load'));
      await page.reload();
      await recoveredReload;
      await expect(
        transferResult.getByRole('button', { name: 'Undo import', exact: true }),
      ).toBeVisible();
      const recoveredReceipt = await api(page, '/api/archive/recent');
      assert.equal(recoveredReceipt.value.clientState.pending, false);
      assert.equal(await page.evaluate(() => localStorage.getItem('brew:client-transfer')), null);
      await Promise.all([
        page.waitForEvent('load'),
        transferResult.getByRole('button', { name: 'Undo import', exact: true }).click(),
      ]);
      await expect(transferResult).toContainText('Library import undone.');
      assert.equal(
        await page.evaluate(() => sessionStorage.getItem('brew:saved-search-undo')),
        previousSession,
      );
      report.checks.push(
        'reload between durable SQL replacement and browser acknowledgement resumes the same transfer and complete Undo',
      );
      assert.deepEqual(await featurePreview(), [featureArticle.id]);
      assert.deepEqual(
        (await api(page, `/api/articles/${featureArticle.id}`)).value.highlightedBy,
        expectedAttribution,
      );
      report.checks.push(
        'targeted membership crosses the actual private archive inspected by Node and survives replacement/reload/Undo',
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(origin + prefix + '#/b/1/1');
      const phoneNav = page.getByRole('navigation', { name: 'Library', exact: true });
      await expect(phoneNav.getByRole('link', { name: 'Brews', exact: true })).toHaveAttribute(
        'aria-current',
        'page',
      );
      const manifestHref = await page.locator('link[rel="manifest"]').getAttribute('href');
      assert(manifestHref);
      const manifestUrl = new URL(manifestHref, origin + prefix);
      const manifest = await (await page.request.get(manifestUrl.href)).json();
      assert.equal(new URL(manifest.start_url, manifestUrl).href, origin + prefix);
      assert.equal(new URL(manifest.scope, manifestUrl).href, origin + prefix);
      const sidebarChoice = await page.evaluate(() =>
        localStorage.getItem('brew:sidebar-collapsed'),
      );
      await phoneNav.getByRole('button', { name: 'Library', exact: true }).click();
      await expect(
        page
          .getByRole('dialog', { name: 'Library', exact: true })
          .getByRole('link', { name: 'Settings', exact: true }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
      assert.equal(
        await page.evaluate(() => localStorage.getItem('brew:sidebar-collapsed')),
        sidebarChoice,
      );
      await phoneNav.getByRole('button', { name: 'Search', exact: true }).click();
      const phoneSearch = page.getByRole('dialog', { name: 'Search library', exact: true });
      await phoneSearch
        .getByRole('searchbox', { name: 'Search library', exact: true })
        .fill('quiet');
      await phoneSearch.getByRole('button', { name: 'Search', exact: true }).click();
      await expect(page.getByRole('heading', { name: '“quiet”', exact: true })).toBeVisible();
      await phoneNav.getByRole('link', { name: 'Letters', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Newsletters', exact: true })).toBeVisible();
      await phoneNav.getByRole('link', { name: 'Today', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
      await phoneNav.getByRole('link', { name: 'Brews', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Morning', exact: true })).toBeVisible();
      for (const theme of ['light', 'dark']) {
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          document.documentElement.dataset.resolvedTheme = theme;
        }, theme);
        const audit = await new AxeBuilder({ page }).analyze();
        assert.deepEqual(
          audit.violations.filter((issue) => ['serious', 'critical'].includes(issue.impact)),
          [],
        );
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
          0,
        );
        await page.screenshot({
          path: path.join(output, `${name}-phone-read-${theme}.png`),
          fullPage: false,
        });
      }
      report.checks.push(
        'phone Read, all five tabs through real browser SQLite, modal focus, desktop preference preservation and project-scoped PWA metadata',
      );
      if (name === 'chromium') {
        const cdp = await context.newCDPSession(page);
        await cdp.send('ServiceWorker.enable');
        await cdp.send('ServiceWorker.stopAllWorkers');
        assert.equal((await api(page, '/api/health')).status, 200);
        await cdp.detach();
        report.checks.push('service worker owner recovery after idle termination');
      }
      assert.deepEqual(errors, []);
      assert.deepEqual([...remote], []);
      await context.close();
      const firstRunContext = await browser.newContext({
        viewport: { width: 1440, height: 960 },
        reducedMotion: 'reduce',
      });
      const firstRun = await firstRunContext.newPage();
      await firstRun.goto(origin + prefix);
      await firstRun.getByRole('heading', { name: 'Where should Brew run?' }).waitFor();
      await firstRun.evaluate(() => document.fonts.ready);
      for (const theme of ['light', 'dark']) {
        await firstRun.evaluate(
          (theme) => (document.documentElement.dataset.resolvedTheme = theme),
          theme,
        );
        await firstRun.screenshot({
          path: path.join(output, `${name}-first-run-${theme}.png`),
          fullPage: true,
        });
        await firstRun.setViewportSize({ width: 390, height: 844 });
        assert(
          await firstRun.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        );
        await firstRun.screenshot({
          path: path.join(output, `${name}-first-run-phone-${theme}.png`),
          fullPage: true,
        });
        await firstRun.setViewportSize({ width: 1440, height: 960 });
      }
      await firstRunContext.close();
      report.checks.push(
        'original Figma vectors, shared wordmark, first-run light/dark and phone geometry',
      );
    } catch (error) {
      report.error = error.stack;
      report.debug = await page.evaluate(() => ({
        url: window.location.href,
        controller: window.navigator.serviceWorker.controller?.scriptURL ?? null,
        text: document.body.innerText.slice(0, 500),
        marks: window.performance
          .getEntriesByType('mark')
          .map((entry) => ({ name: entry.name, at: entry.startTime })),
        archiveRequests: window.__archiveRequests ?? [],
        archiveClicks: window.__archiveClicks ?? [],
        alerts: [...document.querySelectorAll('[role="alert"]')].map((node) => node.textContent),
        exportHistory: localStorage.getItem('brew:last-export'),
        fonts: document.fonts.status,
      }));
      report.errors = errors;
      report.remote = [...remote];
      failures.push(name + ': ' + error.message);
      await page
        .screenshot({ path: path.join(output, name + '-failure.png'), fullPage: true })
        .catch(() => {});
    } finally {
      await browser.close();
    }
    process.stdout.write(JSON.stringify(report) + '\n');
  }
  assert.deepEqual(
    misses,
    [],
    'Every API request must use the live library, every static asset must exist',
  );
  assert.deepEqual(failures, []);
} finally {
  await writeFile(
    path.join(output, 'report.json'),
    JSON.stringify({ reports, misses, failures }, null, 2),
  );
  await new Promise((resolve) => server.close(resolve));
}
