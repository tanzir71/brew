/* global localStorage, sessionStorage, Storage, DOMException, BrewClientState, console, window, navigator */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import process from 'node:process';
import { chromium, firefox } from '@playwright/test';
import { browserLaunchOptions } from './lib/browser-launch.mjs';

const output = 'test-results/client-state';
const bundle = await build({
  stdin: {
    contents:
      'export * from "./packages/web/src/archiveClientState.ts"; export * from "./packages/web/src/archive/intent.ts"; export {saveBrowserPreference} from "./packages/web/src/browserPreferences.ts";',
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'BrewClientState',
});
const server = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end('<!doctype html><title>Isolated Brew browser-data verification</title>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const reports = [];
try {
  for (const [name, launcher] of Object.entries({ chromium, firefox })) {
    const browser = await launcher.launch(browserLaunchOptions(name));
    try {
      let context = await browser.newContext();
      let page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(origin);
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const other = await context.newPage();
      other.on('pageerror', (error) => errors.push(error.message));
      await other.goto(origin);
      await other.addScriptTag({ content: bundle.outputFiles[0].text });
      const hold = () =>
        page.evaluate(
          () =>
            new Promise((resolve) => {
              window.__heldWrite =
                BrewClientState.clientTransferLock &&
                navigator.locks.request(BrewClientState.clientTransferLock, async () => {
                  resolve();
                  await new Promise((release) => {
                    window.__releaseWrite = release;
                  });
                });
            }),
        );
      const release = () =>
        page.evaluate(async () => {
          window.__releaseWrite();
          await window.__heldWrite;
        });
      await page.evaluate(() => localStorage.setItem('brew:reading-prefs', '{"future":"keep"}'));
      await hold();
      const queued = other.evaluate(async () => {
        const jobs = [
          BrewClientState.withClientStateWrite(() =>
            BrewClientState.saveBrowserPreference(localStorage, 'font', 'sans'),
          ),
          BrewClientState.withClientStateWrite(() =>
            BrewClientState.saveBrowserPreference(localStorage, 'width', 'wide'),
          ),
        ];
        window.__writeStarted = true;
        await Promise.all(jobs);
        return JSON.parse(localStorage.getItem('brew:reading-prefs'));
      });
      try {
        await other.waitForFunction(() => window.__writeStarted === true);
      } finally {
        await release();
      }
      assert.deepEqual(await queued, { future: 'keep', font: 'sans', width: 'wide' });
      await other.evaluate(() => {
        window.__writeStarted = false;
      });
      await hold();
      const stale = other.evaluate(async () => {
        const outcome = BrewClientState.withClientStateWrite(() =>
          BrewClientState.saveBrowserPreference(localStorage, 'font', 'sans'),
        ).then(
          () => false,
          (error) => String(error),
        );
        window.__writeStarted = true;
        return outcome;
      });
      try {
        await other.waitForFunction(() => window.__writeStarted === true);
        await page.evaluate(() => {
          BrewClientState.saveClientIntent({
            version: 1,
            base: '/api/archive',
            id: 'a'.repeat(32),
            kind: 'confirm',
            tab: 'b'.repeat(32),
            before: 'c'.repeat(32),
            incoming: 'd'.repeat(32),
            requested: true,
          });
          localStorage.setItem('brew:reading-prefs', '{"font":"serif"}');
          localStorage.removeItem(BrewClientState.clientTransferKey);
        });
      } finally {
        await release();
      }
      assert.match(await stale, /library transfer changed/);
      assert.equal(
        await page.evaluate(() => localStorage.getItem('brew:reading-prefs')),
        '{"font":"serif"}',
      );
      await other.close();
      // The original quota/capture checks use their own clean single-page origin state.
      await context.close();
      context = await browser.newContext();
      page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(origin);
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const report = await page.evaluate(() => {
        const stores = { local: localStorage, session: sessionStorage };
        const { captureClientState, applyClientState, ClientStateApplyError } = BrewClientState;
        const check = (value, message) => {
          if (!value) throw new Error(message);
        };
        localStorage.setItem(
          'brew:saved-searches',
          JSON.stringify([{ id: '東京', name: 'Full search', query: 'λ😀\0\\"'.repeat(30000) }]),
        );
        localStorage.setItem('brew:reading-prefs', '{"width":"wide","future":"retain"}');
        localStorage.setItem('brew:theme', 'dark');
        localStorage.setItem('brew:density:feed:42', 'title');
        localStorage.setItem('brew:client-transfer', 'retained-runtime-marker');
        localStorage.setItem('brew:relay-token', 'retained-credential');
        localStorage.setItem('unrelated', 'retained-unrelated-value');
        sessionStorage.setItem('brew:saved-search-undo', '{"search":"recover"}');
        const portable = captureClientState(stores),
          before = captureClientState(stores, true);
        check(
          !portable.entries.some(
            (entry) => entry[0] === 'session' || entry[1] === 'brew:relay-token',
          ),
          'Private state leaked into portable data',
        );
        const original = Storage.prototype.setItem;
        let fail = true,
          caught;
        Storage.prototype.setItem = function (key, value) {
          if (key === 'brew:theme' && fail) {
            fail = false;
            throw new DOMException('Injected quota failure', 'QuotaExceededError');
          }
          return original.call(this, key, value);
        };
        try {
          applyClientState(
            stores,
            {
              version: 1,
              entries: [
                ['local', 'brew:calm', 'false'],
                ['local', 'brew:theme', 'light'],
              ],
            },
            true,
          );
        } catch (error) {
          caught = error;
        } finally {
          Storage.prototype.setItem = original;
        }
        check(
          caught instanceof ClientStateApplyError && !caught.rollbackFailure,
          'Failure did not restore the previous state',
        );
        check(
          JSON.stringify(captureClientState(stores, true)) === JSON.stringify(before),
          'Rollback changed original raw values',
        );
        applyClientState(stores, { version: 1, entries: [] }, true);
        check(
          captureClientState(stores, true).entries.length === 0,
          'Empty snapshot did not clear owned data',
        );
        check(
          localStorage.getItem('brew:relay-token') === 'retained-credential' &&
            localStorage.getItem('unrelated') === 'retained-unrelated-value',
          'Unrelated data changed',
        );
        let low = 0,
          high = 8 * 1024 * 1024;
        while (high - low > 65536) {
          const size = Math.floor((high + low) / 2);
          try {
            localStorage.setItem('brew:saved-searches', 'x'.repeat(size));
            low = size;
          } catch (error) {
            check(error.name === 'QuotaExceededError', 'Unexpected real storage error');
            high = size;
          }
        }
        localStorage.removeItem('brew:saved-searches');
        check(
          low > 1024 * 1024 && low < 8 * 1024 * 1024,
          'Could not establish an isolated origin quota',
        );
        const small = Math.floor(low * 0.23),
          large = Math.floor(low * 0.7);
        localStorage.setItem('brew:reading-prefs', 'a'.repeat(small));
        localStorage.setItem('brew:saved-searches', 'b'.repeat(large));
        let quotaObserved = false;
        try {
          localStorage.setItem('brew:reading-prefs', 'c'.repeat(large));
        } catch (error) {
          quotaObserved = error.name === 'QuotaExceededError';
        }
        check(quotaObserved, 'The quota-swap fixture did not exercise real quota pressure');
        const incoming = {
          version: 1,
          entries: [
            ['local', 'brew:reading-prefs', 'c'.repeat(large)],
            ['local', 'brew:saved-searches', 'd'.repeat(small)],
          ],
        };
        applyClientState(stores, incoming);
        check(
          JSON.stringify(captureClientState(stores)) === JSON.stringify(incoming),
          'Destination-sized snapshot could not replace values under quota pressure',
        );
        return {
          portableCharacters: portable.entries.reduce((size, entry) => size + entry[2].length, 0),
          quotaCharacters: low,
          storedCharacters: small + large,
          quotaObserved,
        };
      });
      await page.reload();
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      assert.equal(
        await page.evaluate(() =>
          BrewClientState.captureClientState({ local: localStorage }).entries.reduce(
            (size, entry) => size + entry[2].length,
            0,
          ),
        ),
        report.storedCharacters,
      );
      assert.deepEqual(errors, []);
      reports.push({
        name,
        ...report,
        queuedWrites: true,
        obsoleteQueuedWriteRejected: true,
        pageErrors: errors,
      });
      await context.close();
    } finally {
      await browser.close();
    }
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
}
await mkdir(output, { recursive: true });
await writeFile(output + '/report.json', JSON.stringify(reports, null, 2));
console.log(JSON.stringify(reports, null, 2));
