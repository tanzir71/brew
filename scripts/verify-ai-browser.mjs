/* global document, window, fetch, sessionStorage, navigator, EventTarget, Event, console */
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { chromium, firefox, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { browserLaunchOptions } from './lib/browser-launch.mjs';

const root = path.resolve('docs/browser');
const output = process.env.BREW_AI_REPORT_DIR ?? 'test-results/ai-browser';
const prefix = '/brew/browser/';
const mime = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};
const misses = [],
  reports = [];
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
    response.end();
  }
});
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
async function setup(page, origin) {
  await page.goto(origin + prefix);
  await page.getByRole('heading', { name: 'Where should Brew run?' }).waitFor();
  await page.getByRole('button', { name: 'Start here', exact: true }).click();
  await page.getByRole('heading', { name: 'Morning', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('heading', { name: 'Where Brew runs', exact: true }).waitFor();
  await page.getByRole('link', { name: 'Choose Briefs (AI summaries)', exact: true }).click();
  return page.getByRole('dialog', { name: 'Briefs (AI summaries)', exact: true });
}
await mkdir(output, { recursive: true });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
try {
  for (const [name, type] of [
    ['chromium', chromium],
    ['firefox', firefox],
  ]) {
    const browser = await type.launch(browserLaunchOptions(name));
    const report = { name, checks: [] };
    reports.push(report);
    const errors = [],
      calls = [];
    try {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 960 },
        reducedMotion: 'reduce',
      });
      await context.addInitScript(() => {
        Object.defineProperty(window, 'LanguageModel', { value: undefined, configurable: true });
      });
      // Mock only the external provider boundary. The app, Worker RPC and private SQLite are real.
      await context.route('https://models.example.test/**', async (route) => {
        const request = route.request();
        if (request.method() === 'OPTIONS')
          return route.fulfill({
            status: 204,
            headers: {
              'access-control-allow-origin': origin,
              'access-control-allow-methods': 'POST',
              'access-control-allow-headers': 'authorization,content-type',
            },
          });
        calls.push({
          url: request.url(),
          headers: request.headers(),
          body: request.postDataJSON(),
        });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'access-control-allow-origin': origin },
          body: JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: 'Brew model ready.' } }],
          }),
        });
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      const dialog = await setup(page, origin);
      assert.equal((await api(page, '/api/capabilities')).value.ai.configured, false);
      assert.equal((await api(page, '/api/ai/test', 'POST', {})).status, 503);
      await expect(
        dialog.getByRole('button', { name: 'Test model connection', exact: true }),
      ).toBeDisabled();
      await expect(
        dialog.getByRole('button', { name: 'Download browser model', exact: true }),
      ).toBeDisabled();
      await expect(dialog.getByText('Needs browser support', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('link', { name: 'Model setup guide' })).toBeVisible();
      const guide = await dialog.getByRole('link', { name: 'Model setup guide' }).boundingBox();
      assert(
        guide.height >= 24 && guide.width >= 24,
        'The model setup guide needs a full activation target',
      );
      assert.equal(calls.length, 0);
      await dialog
        .getByRole('textbox', { name: 'Model API base URL', exact: true })
        .fill('https://models.example.test/v1');
      await dialog
        .getByRole('textbox', { name: 'Model identifier', exact: true })
        .fill('review-model');
      await dialog.getByLabel('Model API key', { exact: true }).fill('private-owner-model-key');
      await dialog
        .getByRole('checkbox', { name: 'Enable Briefs with this model', exact: true })
        .check();
      await dialog.getByRole('button', { name: 'Save model connection', exact: true }).click();
      await expect(dialog.getByRole('status')).toContainText(
        'Model connection saved. Briefs are enabled.',
      );
      await expect(dialog.getByLabel('Model API key', { exact: true })).toHaveValue('');
      assert.equal(calls.length, 0);
      const saved = (await api(page, '/api/capabilities')).value.ai;
      assert.equal(saved.hasKey, true);
      assert.equal(saved.provider, 'byo');
      assert(!JSON.stringify(saved).includes('private-owner-model-key'));
      await dialog.getByRole('button', { name: 'Test model connection', exact: true }).click();
      await expect(dialog.getByRole('status')).toContainText(
        'Model connection checked. No articles were sent.',
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].headers.authorization, 'Bearer private-owner-model-key');
      assert.equal(calls[0].headers.cookie, undefined);
      assert.deepEqual(calls[0].body.messages, [
        { role: 'system', content: 'Return only the sentence: Brew model ready.' },
        { role: 'user', content: 'Check this model connection. No articles are included.' },
      ]);
      await page.reload();
      await page.getByRole('heading', { name: 'Where Brew runs', exact: true }).waitFor();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel('Model API key', { exact: true })).toHaveValue('');
      await expect(dialog.getByLabel('Model API key', { exact: true })).toHaveAttribute(
        'placeholder',
        'Saved key · leave blank to keep it',
      );
      await dialog.getByRole('button', { name: 'Save model connection', exact: true }).click();
      await expect(dialog.getByRole('status')).toContainText('Model connection saved.');
      assert.equal((await api(page, '/api/capabilities')).value.ai.hasKey, true);
      await dialog
        .getByRole('textbox', { name: 'Model API base URL', exact: true })
        .fill('https://models.example.test/replacement/v1');
      await dialog.getByRole('button', { name: 'Save model connection', exact: true }).click();
      await expect
        .poll(async () => (await api(page, '/api/capabilities')).value.ai.endpoint)
        .toBe('https://models.example.test/replacement/v1');
      assert.equal((await api(page, '/api/capabilities')).value.ai.hasKey, false);
      await dialog.getByRole('button', { name: 'Test model connection', exact: true }).click();
      await expect(dialog.getByRole('status')).toContainText('Model connection checked.');
      assert.equal(calls.length, 2);
      assert.equal(calls[1].headers.authorization, undefined);
      report.checks.push(
        'off/no calls; real Worker RPC; durable save/reload; fixed test prompt; redacted and endpoint-bound key',
      );
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          document.documentElement.dataset.resolvedTheme = theme;
        }, theme);
        await page.evaluate(() => document.fonts.ready);
        const overflow = await dialog.evaluate((node) => ({
          scroll: node.scrollWidth,
          client: node.clientWidth,
        }));
        assert(overflow.scroll <= overflow.client + 1, JSON.stringify(overflow));
        const checkbox = await dialog.locator('.brew-checkbox-label').evaluate((node) => {
          const box = node.firstElementChild.getBoundingClientRect();
          const label = node.lastElementChild.getBoundingClientRect();
          return {
            boxRight: box.right,
            labelLeft: label.left,
            boxTop: box.top,
            labelTop: label.top,
          };
        });
        assert(
          checkbox.boxRight <= checkbox.labelLeft &&
            Math.abs(checkbox.boxTop - checkbox.labelTop) < 8,
          'Keep the checkbox beside its label',
        );
        const audit = await new AxeBuilder({ page }).include('[open]').analyze();
        assert.deepEqual(
          audit.violations.filter((item) => ['serious', 'critical'].includes(item.impact)),
          [],
        );
        await dialog.evaluate((node) => {
          node.scrollTop = 0;
        });
        await page.screenshot({
          path: path.join(output, `${name}-model-${theme}-phone.png`),
          fullPage: true,
        });
      }
      await dialog
        .getByRole('checkbox', { name: 'Enable Briefs with this model', exact: true })
        .uncheck();
      await dialog.getByRole('button', { name: 'Save model connection', exact: true }).click();
      await expect
        .poll(async () => (await api(page, '/api/capabilities')).value.ai.state)
        .toBe('off');
      assert.equal((await api(page, '/api/ai/test', 'POST', {})).status, 503);
      assert.equal(calls.length, 2);
      await context.close();
      const native = await browser.newContext({
        viewport: { width: 1440, height: 960 },
        reducedMotion: 'reduce',
      });
      await native.addInitScript(() => {
        const review = (window.__modelReview = {
          created: 0,
          destroyed: 0,
          prompts: [],
          gestures: [],
        });
        window.LanguageModel = {
          availability: async () =>
            sessionStorage.getItem('model-downloaded') ? 'available' : 'downloadable',
          create: async (options) => {
            review.created++;
            review.gestures.push({
              active: navigator.userActivation.isActive,
              download: options.initialPrompts.length === 0,
            });
            if (!options.initialPrompts.length) {
              const monitor = new EventTarget();
              options.monitor?.(monitor);
              const event = new Event('downloadprogress');
              Object.defineProperty(event, 'loaded', { value: 0.5 });
              monitor.dispatchEvent(event);
              sessionStorage.setItem('model-downloaded', '1');
            }
            return {
              prompt: async (input) => {
                review.prompts.push(input);
                return 'Brew model ready.';
              },
              destroy: () => {
                review.destroyed++;
              },
            };
          },
        };
      });
      const nativePage = await native.newPage();
      nativePage.on('pageerror', (error) => errors.push(error.message));
      const nativeDialog = await setup(nativePage, origin);
      await nativeDialog
        .getByRole('combobox', { name: 'AI provider', exact: true })
        .selectOption('chrome-builtin');
      await nativeDialog
        .getByRole('checkbox', { name: 'Enable Briefs with this model', exact: true })
        .check();
      await nativeDialog
        .getByRole('button', { name: 'Save model connection', exact: true })
        .click();
      await expect(nativeDialog.getByRole('status')).toContainText('Finish setup');
      assert.equal((await api(nativePage, '/api/capabilities')).value.ai.enabled, true);
      assert.equal(await nativePage.evaluate(() => window.__modelReview.created), 0);
      await nativeDialog
        .getByRole('button', { name: 'Download browser model', exact: true })
        .click();
      await expect(nativeDialog.getByRole('status')).toContainText('Browser model downloaded.');
      await nativeDialog
        .getByRole('button', { name: 'Test model connection', exact: true })
        .click();
      await expect(nativeDialog.getByRole('status')).toContainText('Model connection checked.');
      const model = await nativePage.evaluate(() => window.__modelReview);
      assert.equal(model.created, 2);
      assert.equal(model.destroyed, 2);
      assert.deepEqual(model.prompts, ['Check this model connection. No articles are included.']);
      assert.deepEqual(
        model.gestures.map((gesture) => gesture.download),
        [true, false],
      );
      assert.equal(model.gestures[0].active, true);
      report.checks.push(
        'native feature detection in both engines; no hidden download; user gesture; session destruction; explicit off; phone themes/axe',
      );
      await native.close();
      assert.deepEqual(errors, []);
      report.passed = true;
    } catch (error) {
      report.error = String(error.stack ?? error);
      throw error;
    } finally {
      await browser.close();
      await writeFile(
        path.join(output, 'report.json'),
        JSON.stringify({ reports, misses }, null, 2),
      );
    }
  }
  assert.deepEqual(misses, []);
  console.log(JSON.stringify({ reports, misses }, null, 2));
} finally {
  await new Promise((resolve) => server.close(resolve));
}
