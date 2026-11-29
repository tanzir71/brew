import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { mockRead } from './read-fixture';
import { composeFixture } from './compose-fixture';
import { nodeServices } from '../../targets/node/src/app';

test.use({ viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Dhaka' });

for (const theme of ['light', 'dark'])
  test(`Figma phone Read frame, safe areas and original assets in ${theme}`, async ({ page }) => {
    const fixture = await mockRead(page, theme);
    fixture.state.articles.forEach((article) => {
      article.highlightColor = null;
      article.rules = [];
    });
    await page.goto('/b/1/214');
    await page.getByRole('heading', { name: 'Morning', exact: true }).waitFor();
    await page.addStyleTag({ content: ':root{--brew-safe-top:44px;--brew-safe-bottom:28px}' });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((image) => image.decode()));
      window.scrollTo(0, 0);
    });
    const nav = page.getByRole('navigation', { name: 'Library', exact: true });
    await expect(nav.getByRole('link', { name: 'Brews', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(nav.getByRole('link', { name: 'Letters', exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Today', exact: true })).toBeVisible();
    await expect(nav.getByRole('button', { name: 'Library', exact: true })).toBeVisible();
    await expect(nav.getByRole('button', { name: 'Search', exact: true })).toBeVisible();
    const geometry = await page.evaluate(() => {
      const box = (selector: string) => {
        const rect = document.querySelector(selector)!.getBoundingClientRect();
        return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
      };
      return {
        header: box('.brew-phone-header'),
        nav: box('.brew-phone-navigation'),
        image: box('.brew-hero-image'),
        title: getComputedStyle(document.querySelector('.brew-masthead h1')!).fontSize,
        progress: getComputedStyle(document.querySelector('.brew-phone-progress progress')!).height,
        overflow: document.documentElement.scrollWidth - innerWidth,
        assets: [
          ...document.querySelectorAll(
            '.brew-phone-header [data-figma-asset],.brew-phone-navigation [data-figma-asset]',
          ),
        ].map((node) => {
          const rect = node.getBoundingClientRect();
          return [node.getAttribute('data-figma-asset'), rect.width, rect.height];
        }),
        currentSource: (document.querySelector('.brew-hero-image') as HTMLImageElement).currentSrc,
      };
    });
    expect(geometry.header).toEqual({ x: 0, y: 0, w: 390, h: 82 });
    expect(geometry.nav).toEqual({ x: 0, y: 759, w: 390, h: 85 });
    expect(geometry.image.w).toBe(350);
    expect(geometry.image.h).toBe(200);
    expect(geometry.title).toBe('36px');
    expect(geometry.progress).toBe('3px');
    expect(geometry.overflow).toBe(0);
    expect(geometry.currentSource).toContain('/figma/phone/23863.svg');
    expect(geometry.assets).toEqual([
      ['/figma/phone/1f852.svg', 18, 18],
      ['/figma/phone/2ca4f.svg', 14, 14],
      ['/figma/phone/f7956.svg', 20, 20],
      ['/figma/phone/bbf9f.svg', 20, 20],
      ['/figma/phone/e5300.svg', 20, 20],
      ['/figma/phone/21715.svg', 20, 20],
      ['/figma/phone/a8369.svg', 20, 20],
      ['/figma/phone/53b3f.svg', 20, 20],
      ['/figma/phone/649aa.svg', 20, 20],
    ]);
    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations.filter((item) => ['serious', 'critical'].includes(item.impact!))).toEqual(
      [],
    );
    await expect(page).toHaveScreenshot(`phone-read-${theme}.png`);
    await page.setViewportSize({ width: 320, height: 740 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  });

test('phone controls use the real Node library, preserve the desktop sidebar choice and open articles directly', async ({
  page,
}) => {
  const fixture = await composeFixture(page);
  try {
    await page.addInitScript(() => {
      localStorage.setItem('brew:sidebar-collapsed', 'true');
      document.addEventListener(
        'DOMContentLoaded',
        () => {
          document.documentElement.style.setProperty('--brew-safe-top', '44px');
          document.documentElement.style.setProperty('--brew-safe-bottom', '28px');
        },
        { once: true },
      );
    });
    const issue = await nodeServices(fixture.app).brews.generateComposition(fixture.config.id);
    await page.goto(`/b/${fixture.config.id}/${issue.id}?agent=1`);
    const nav = page.getByRole('navigation', { name: 'Library', exact: true });
    await nav.getByRole('button', { name: 'Library', exact: true }).click();
    const library = page.getByRole('dialog', { name: 'Library', exact: true });
    await expect(library.getByRole('link', { name: /All articles/ })).toBeVisible();
    await expect(library.getByRole('link', { name: 'Settings', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(nav.getByRole('button', { name: 'Library', exact: true })).toBeFocused();
    expect(await page.evaluate(() => localStorage.getItem('brew:sidebar-collapsed'))).toBe('true');
    await page.keyboard.press('/');
    await expect(
      page
        .getByRole('dialog', { name: 'Search library', exact: true })
        .getByRole('searchbox', { name: 'Search library', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => localStorage.getItem('brew:sidebar-collapsed'))).toBe('true');
    await nav.getByRole('button', { name: 'Search', exact: true }).click();
    const search = page.getByRole('dialog', { name: 'Search library', exact: true });
    await expect(
      search.getByRole('searchbox', { name: 'Search library', exact: true }),
    ).toBeFocused();
    await search.getByRole('searchbox', { name: 'Search library', exact: true }).fill('Figma');
    await search.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.getByRole('heading', { name: '“Figma”', exact: true })).toBeVisible();
    await expect(page).toHaveURL(/[?&]agent=1(?:&|$)/);
    expect(
      (await page.locator('.reader-workspace').boundingBox())!.y +
        (await page.locator('.reader-workspace').boundingBox())!.height,
    ).toBeLessThanOrEqual((await nav.boundingBox())!.y);
    await expect(nav.getByRole('button', { name: 'Search', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await nav.getByRole('link', { name: 'Today', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
    expect(
      (await page.locator('.reader-results').boundingBox())!.y +
        (await page.locator('.reader-results').boundingBox())!.height,
    ).toBeLessThanOrEqual((await nav.boundingBox())!.y);
    await nav.getByRole('link', { name: 'Letters', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Newsletters', exact: true })).toBeVisible();
    expect(
      (await page.locator('.letters-main').boundingBox())!.y +
        (await page.locator('.letters-main').boundingBox())!.height,
    ).toBeLessThanOrEqual((await nav.boundingBox())!.y);
    await nav.getByRole('link', { name: 'Brews', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Morning', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'More actions', exact: true }).click();
    await expect(
      page
        .getByRole('dialog', { name: 'Brew options', exact: true })
        .getByRole('link', { name: 'Markdown', exact: true }),
    ).toBeVisible();
    await expect(page.locator('head link[rel="alternate"][type="text/markdown"]')).toHaveCount(1);
    await expect(
      page
        .getByRole('dialog', { name: 'Brew options', exact: true })
        .getByRole('button', { name: 'Compose this Brew', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    const title = page.locator('.brew-read-item h3 button').first();
    const text = await title.innerText();
    await title.click();
    await expect(
      page
        .getByRole('dialog', { name: 'Article reader', exact: true })
        .getByRole('heading', { name: text, exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'More actions', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Brew options', exact: true })
      .getByRole('button', { name: 'Compose this Brew', exact: true })
      .click();
    await expect(page.getByRole('button', { name: 'Make one now', exact: true })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 740 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    await page.getByRole('button', { name: 'Make one now', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Morning', exact: true })).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test('phone section actions update live progress and Undo without changing the frozen issue', async ({
  page,
}) => {
  const fixture = await composeFixture(page);
  try {
    const issue = await nodeServices(fixture.app).brews.generateComposition(fixture.config.id);
    const original = fixture.database.sqlite
      .prepare('SELECT payload_json FROM brews WHERE id=?')
      .get(issue.id);
    await page.goto(`/b/${fixture.config.id}/${issue.id}`);
    const progress = page.getByRole('progressbar', { name: 'Brew reading progress', exact: true });
    await expect(progress).toBeVisible();
    const before = Number(await progress.getAttribute('value'));
    const trigger = page.getByRole('button', {
      name: 'Section actions: Design & craft',
      exact: true,
    });
    await trigger.click();
    await page
      .getByRole('dialog', { name: 'Design & craft', exact: true })
      .getByRole('button', { name: 'Mark section read', exact: true })
      .click();
    await page
      .getByRole('dialog', { name: 'Mark Design & craft read?', exact: true })
      .getByRole('button', { name: /^Mark \d+ read$/ })
      .click();
    await expect
      .poll(async () => Number(await progress.getAttribute('value')))
      .toBeGreaterThan(before);
    const result = page.getByRole('status', { name: 'Bulk read result', exact: true });
    await expect(result.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
    const toast = await result.boundingBox(),
      nav = await page.getByRole('navigation', { name: 'Library', exact: true }).boundingBox();
    expect(toast!.y + toast!.height).toBeLessThanOrEqual(nav!.y);
    await result.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(progress).toHaveAttribute('value', String(before));
    expect(
      fixture.database.sqlite.prepare('SELECT payload_json FROM brews WHERE id=?').get(issue.id),
    ).toEqual(original);
    await expect(trigger).toBeFocused();
  } finally {
    await fixture.close();
  }
});
