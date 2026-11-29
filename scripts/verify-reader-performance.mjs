/* global document, requestAnimationFrame, cancelAnimationFrame, localStorage, MutationObserver, fetch, Response, performance, setTimeout, clearTimeout */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { log } from 'node:console';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { chromium, expect } from '@playwright/test';
import { createApp } from '../dist/targets/node/src/app.js';
import { openDatabase } from '../dist/targets/node/src/db/database.js';

const output = process.env.BREW_READER_PERFORMANCE_DIR ?? 'test-results/reader-performance';
await mkdir(output, { recursive: true });
const expectedIndex = await readFile('packages/web/dist/index.html');
assert.deepEqual(
  await readFile('dist/packages/web/dist/index.html'),
  expectedIndex,
  'Run npm run build first: the compiled Node target must serve the current web bundle.',
);
const database = openDatabase(':memory:');
database.sqlite.exec(
  "INSERT INTO feeds(id,url,title) VALUES(1,'https://seed.brew.local/feed','Performance seed')",
);
database.sqlite.transaction(() => {
  const insert = database.sqlite.prepare(
    'INSERT INTO articles(feed_id,guid,url,title,published_at,hash,content_html) VALUES(1,?,?,?,?,?,?)',
  );
  for (let id = 0; id < 10_000; id++)
    insert.run(
      'seed-' + id,
      'https://seed.brew.local/' + id,
      'Seed article ' + id,
      Date.now() - id * 60_000,
      'seed-' + id,
      '<p>Performance fixture.</p>',
    );
})();
const app = await createApp({
  database,
  serveWeb: true,
  startPoller: false,
  logger: false,
  ai: null,
  inbound: null,
  fetcher: async () => new Response('', { status: 404 }),
});
const report = {
  libraryRows: database.sqlite.prepare('SELECT count(*) AS n FROM articles').get().n,
  indexSha256: createHash('sha256').update(expectedIndex).digest('hex'),
  runs: [],
};
let browser;
try {
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  assert.deepEqual(Buffer.from(await (await fetch(origin + '/all')).arrayBuffer()), expectedIndex);
  browser = await chromium.launch();
  for (let run = 1; run <= 3; run++) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => localStorage.setItem('brew:landing', 'reader'));
      const started = performance.now();
      await page.goto(origin + '/all');
      await expect(page.locator('[data-reader-scroll] article').first()).toBeVisible();
      const readyMs = performance.now() - started;
      const domContentLoadedMs = await page.evaluate(
        () => performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd,
      );
      const scrolling = await page.evaluate(async () => {
        const times = [],
          scroller = document.querySelector('[data-reader-scroll]');
        let frame;
        const sample = (time) => {
          times.push(time);
          frame = requestAnimationFrame(sample);
        };
        frame = requestAnimationFrame(sample);
        const started = performance.now();
        while (performance.now() - started < 5000) {
          scroller.scrollTop += 500;
          if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight)
            scroller.scrollTop = 0;
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        cancelAnimationFrame(frame);
        const intervals = times
          .slice(1)
          .map((time, index) => time - times[index])
          .sort((a, b) => a - b);
        return {
          fps: (1000 * (times.length - 1)) / (times.at(-1) - times[0]),
          medianFrameMs: intervals[Math.floor(intervals.length / 2)],
          p95FrameMs: intervals[Math.floor(intervals.length * 0.95)],
          renderedRows: scroller.querySelectorAll('article').length,
        };
      });
      const articleOpenMs = await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const started = performance.now();
            const timeout = setTimeout(() => {
              observer.disconnect();
              reject(new Error('Article did not open.'));
            }, 1000);
            const observer = new MutationObserver(() => {
              if (document.querySelector('dialog[aria-label="Article reader"][open]')) {
                clearTimeout(timeout);
                observer.disconnect();
                resolve(performance.now() - started);
              }
            });
            observer.observe(document.body, { childList: true, subtree: true });
            document.querySelector('[data-reader-scroll] article')?.click();
          }),
      );
      report.runs.push({ run, readyMs, domContentLoadedMs, scrolling, articleOpenMs });
    } finally {
      await context.close();
    }
  }
} finally {
  await writeFile(output + '/report.json', JSON.stringify(report, null, 2));
  await browser?.close();
  await app.close();
  if (database.sqlite.open) database.close();
}
assert.equal(report.libraryRows, 10_000);
assert.equal(report.runs.length, 3);
for (const run of report.runs) {
  assert(run.readyMs < 1500 && run.domContentLoadedMs < 1500, 'Cold load below 1.5 seconds.');
  assert(Math.round(run.scrolling.fps) >= 60, 'Nominal 60fps scrolling.');
  assert(
    run.scrolling.renderedRows > 0 && run.scrolling.renderedRows < 100,
    'Virtual rows stay bounded.',
  );
  assert(run.articleOpenMs < 100, 'Article opening below 100ms.');
}
log(JSON.stringify(report));
