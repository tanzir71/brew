import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { composeFixture } from './compose-fixture';
import { sourceNetwork } from './source-fixture';
import { BrewService } from '../../targets/node/src/services/brew-service';
import { FeedService } from '../../targets/node/src/services/feed-service';
import { readPublicLibrary } from '../../targets/static/src/library';
import { nodeCapabilities } from '../../targets/node/src/capabilities';

const active: Array<Awaited<ReturnType<typeof composeFixture>>> = [];
const temporary: string[] = [];
test.afterEach(async () => {
  for (const fixture of active.splice(0)) await fixture.close();
  for (const directory of temporary.splice(0)) {
    expect(path.dirname(directory)).toBe(path.resolve(tmpdir()));
    expect(path.basename(directory)).toMatch(/^brew-privacy-ui-/);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
async function setup(page: Page, theme = 'light') {
  const network = sourceNetwork();
  const fixture = await composeFixture(page, theme, network.fetcher);
  active.push(fixture);
  return { ...fixture, network };
}
async function publicStories(fixture: Awaited<ReturnType<typeof setup>>) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'brew-privacy-ui-'));
  temporary.push(directory);
  const filename = path.join(directory, 'library.db');
  await fixture.database.sqlite.backup(filename);
  return readPublicLibrary(filename)[0]!.issues.flatMap((issue) =>
    issue.snapshot.sections.flatMap((section) => section.items.map((item) => item.title)),
  );
}

test('private subscription from Compose is atomic and its checked intent survives a failed save', async ({
  page,
}) => {
  const fixture = await setup(page);
  await page.goto('/b/1/compose?section=design');
  await page.getByRole('button', { name: '+ Source', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Add a source to “Design & craft”' });
  await sheet.getByLabel('URL or search', { exact: true }).fill('lowtide.news');
  const privacy = sheet.getByRole('checkbox', {
    name: 'Private email-to-feed newsletter · Low Tide · Essays',
    exact: true,
  });
  await privacy.check();
  await expect(
    sheet.getByRole('checkbox', { name: 'Low Tide · Essays', exact: true }),
  ).toBeChecked();
  fixture.database.sqlite.exec(
    "CREATE TRIGGER privacy_failure BEFORE INSERT ON settings WHEN NEW.key GLOB 'newsletter_privacy:*' BEGIN SELECT RAISE(ABORT,'Privacy storage unavailable'); END",
  );
  await sheet.getByRole('button', { name: 'Add 3 sources', exact: true }).click();
  await expect(sheet.getByRole('alert')).toContainText('Privacy storage unavailable');
  await expect(privacy).toBeChecked();
  expect(
    fixture.database.sqlite
      .prepare('SELECT id FROM feeds WHERE url=?')
      .get('https://lowtide.news/essays.xml'),
  ).toBeUndefined();
  expect(new BrewService(fixture.database).composition(1)!.sections[0]!.sources).toHaveLength(2);
  fixture.database.sqlite.exec('DROP TRIGGER privacy_failure');
  await sheet.getByRole('button', { name: 'Add 3 sources', exact: true }).click();
  await expect(sheet).not.toBeVisible();
  await expect(page.getByLabel('Autosave')).toHaveText('All changes saved');
  const feed = new FeedService(fixture.database)
    .listFeeds()
    .find((value) => value.url === 'https://lowtide.news/essays.xml')!;
  expect(feed.privateNewsletter).toBe(true);
  expect(new BrewService(fixture.database).composition(1)!.sections[0]!.sources).toContainEqual({
    kind: 'feed',
    id: feed.id,
  });
  await page.reload();
  await page.getByRole('button', { name: '+ Source', exact: true }).click();
  await expect(
    page.getByRole('dialog').getByText('Private newsletter', { exact: true }),
  ).toBeVisible();
});

test('a feed subscribed concurrently is identified after the real 409 without duplicating it', async ({
  page,
}) => {
  const fixture = await setup(page);
  await page.goto('/b/1/compose?section=design');
  await page.getByRole('button', { name: '+ Source', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Add a source to “Design & craft”' });
  await sheet.getByLabel('URL or search', { exact: true }).fill('lowtide.news');
  await sheet
    .getByRole('checkbox', {
      name: 'Private email-to-feed newsletter · Low Tide · Links',
      exact: true,
    })
    .check();
  const feed = await new FeedService(fixture.database, fixture.network.fetcher).add(
    'https://lowtide.news/links.xml',
  );
  let conflict = false;
  page.on('response', (response) => {
    if (response.url().endsWith('/api/feeds') && response.status() === 409) conflict = true;
  });
  await sheet.getByRole('button', { name: 'Add 3 sources', exact: true }).click();
  await expect(sheet).not.toBeVisible();
  await expect(page.getByLabel('Autosave')).toHaveText('All changes saved');
  expect(conflict).toBe(true);
  expect(
    new FeedService(fixture.database).listFeeds().filter((value) => value.url === feed.url),
  ).toMatchObject([{ id: feed.id, privateNewsletter: true }]);
});

test('Manage feeds adds a private newsletter and excludes an existing source from unchanged frozen history', async ({
  page,
}) => {
  const fixture = await setup(page);
  const brews = new BrewService(fixture.database),
    config = brews.composition(1)!;
  brews.updateComposition(1, { ...config, delivery: { ...config.delivery, publicCopy: true } });
  await brews.generateComposition(1);
  const frozen = fixture.database.sqlite.prepare('SELECT payload_json FROM brews').all();
  expect(await publicStories(fixture)).toContain(
    'The quiet structure behind interfaces that feel inevitable',
  );
  await page.goto('/feeds?privateNewsletter=1');
  await expect(
    page.getByRole('checkbox', { name: 'Private email-to-feed newsletter', exact: true }),
  ).toBeChecked();
  await page.getByLabel('Feed or website URL').fill('https://lowtide.news/essays.xml');
  await page.getByRole('button', { name: 'Find feed', exact: true }).click();
  await page.getByRole('button', { name: /Low Tide · Essays/ }).click();
  await expect(page.getByRole('heading', { name: 'Low Tide · Essays', exact: true })).toBeVisible();
  expect(
    new FeedService(fixture.database).listFeeds().find((value) => value.url.endsWith('/essays.xml'))
      ?.privateNewsletter,
  ).toBe(true);
  await page
    .getByRole('article', { name: 'Quiet Systems', exact: true })
    .getByRole('button', { name: /actions/i })
    .click();
  await page
    .getByRole('dialog', { name: 'Feed actions', exact: true })
    .getByRole('button', { name: 'Keep as private newsletter', exact: true })
    .click();
  await expect(
    page.getByRole('status').filter({ hasText: 'is a private newsletter' }),
  ).toBeVisible();
  await page.reload();
  await page
    .getByRole('article', { name: 'Quiet Systems', exact: true })
    .getByRole('button', { name: /actions/i })
    .click();
  await expect(
    page.getByRole('button', { name: 'Private newsletter', exact: true }),
  ).toBeDisabled();
  expect(await publicStories(fixture)).not.toContain(
    'The quiet structure behind interfaces that feel inevitable',
  );
  expect(fixture.database.sqlite.prepare('SELECT payload_json FROM brews').all()).toEqual(frozen);
});

test('section privacy in Compose removes ordinary stories from every retained public issue and survives reload', async ({
  page,
}) => {
  const fixture = await setup(page);
  const brews = new BrewService(fixture.database),
    config = brews.composition(1)!;
  brews.updateComposition(1, { ...config, delivery: { ...config.delivery, publicCopy: true } });
  await brews.generateComposition(1);
  const frozen = fixture.database.sqlite.prepare('SELECT payload_json FROM brews').all();
  await page.goto('/b/1/compose?section=design');
  await page.getByRole('button', { name: 'Section options', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Keep this section private', exact: true }).check();
  await expect(page.getByLabel('Autosave')).toHaveText('All changes saved');
  await page.reload();
  await expect(
    page.getByRole('checkbox', { name: 'Keep this section private', exact: true }),
  ).toBeChecked();
  expect(await publicStories(fixture)).not.toContain(
    'The quiet structure behind interfaces that feel inevitable',
  );
  expect(await publicStories(fixture)).toContain('SQLite in the browser is finally boring');
  expect(fixture.database.sqlite.prepare('SELECT payload_json FROM brews').all()).toEqual(frozen);
});

for (const theme of ['light', 'dark'])
  test(`privacy capability gate stays visible and accessible on a ${theme} phone`, async ({
    page,
  }, info) => {
    await setup(page, theme);
    await page.route('**/api/capabilities', (route) =>
      route.fulfill({ json: { ...nodeCapabilities(), feedPrivacy: false } }),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/feeds?privateNewsletter=1');
    await expect(
      page.getByRole('checkbox', { name: 'Private email-to-feed newsletter', exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByRole('link', { name: 'Set up privacy labels', exact: true }),
    ).toBeVisible();
    await expect(page.getByText('Needs setup', { exact: true })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: info.outputPath(`privacy-${theme}.png`), fullPage: true });
    const overflow = await page.evaluate(() => ({
      width: innerWidth,
      document: document.documentElement.scrollWidth,
      elements: [...document.querySelectorAll('body *')]
        .filter((element) => element.getBoundingClientRect().right > innerWidth + 1)
        .slice(0, 12)
        .map((element) => ({
          tag: element.tagName,
          class: element.className,
          right: element.getBoundingClientRect().right,
        })),
    }));
    expect(overflow.document, JSON.stringify(overflow)).toBeLessThanOrEqual(overflow.width);
    expect(
      (await new AxeBuilder({ page }).analyze()).violations.filter((value) =>
        ['serious', 'critical'].includes(value.impact ?? ''),
      ),
    ).toEqual([]);
  });
