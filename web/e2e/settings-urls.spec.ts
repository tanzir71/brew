import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { newslettersFixture } from './newsletters-fixture';

async function twin(page: Page, section: string) {
  const path = `/settings/${section}.json?agent=1`;
  await expect(page.locator('head link[rel="alternate"][type="application/json"]')).toHaveAttribute(
    'href',
    path,
  );
  const result = await page.evaluate(async (path) => {
    const response = await fetch(path);
    return {
      status: response.status,
      cache: response.headers.get('cache-control'),
      value: await response.json(),
    };
  }, path);
  expect(result.status).toBe(200);
  expect(result.cache).toBe('private, no-store');
  expect(result.value.state).toEqual({ section });
  return result.value;
}
async function accessible(page: Page) {
  expect(
    (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
      ['serious', 'critical'].includes(v.impact ?? ''),
    ),
  ).toEqual([]);
}
for (const theme of ['light', 'dark'] as const) {
  test(`canonical General and Reading URLs retain native controls and reloadable state in ${theme}`, async ({
    page,
  }, testInfo) => {
    const f = await newslettersFixture(page, { theme });
    try {
      await page.goto('/settings/general?agent=1');
      const general = page.getByRole('dialog', { name: 'General settings', exact: true });
      await expect(
        general.getByRole('button', { name: 'Close General settings', exact: true }),
      ).toBeFocused();
      await expect(page).toHaveTitle('General settings · Brew');
      expect((await twin(page, 'general')).sections[0].data).toEqual({
        scope: 'this browser',
        valuesIncluded: false,
      });
      await general.getByLabel('Default landing page', { exact: true }).selectOption('reader');
      await expect(
        general.getByRole('region', { name: 'Preferences result', exact: true }),
      ).toContainText('Default landing page saved');
      await page.reload();
      await expect(general.getByLabel('Default landing page', { exact: true })).toHaveValue(
        'reader',
      );
      await accessible(page);
      await general.screenshot({ path: testInfo.outputPath(`general-url-${theme}.png`) });
      await page.keyboard.press('Escape');
      await expect(page).toHaveURL('/settings/runs?agent=1');
      await expect(
        page.getByRole('heading', { name: 'Where Brew runs', exact: true }),
      ).toBeFocused();
      const readingLink = page
        .getByRole('navigation', { name: 'Settings', exact: true })
        .getByRole('link', { name: 'Reading', exact: true });
      await readingLink.click();
      await expect(page).toHaveURL('/settings/reading?agent=1');
      const reading = page.getByRole('dialog', { name: 'Reading settings', exact: true });
      await expect(
        reading.getByRole('checkbox', { name: 'Read on scroll', exact: true }),
      ).toBeDisabled();
      expect(
        (await twin(page, 'reading')).sections[1].items.map(
          (item: { title: string }) => item.title,
        ),
      ).toContain('Reader font');
      await reading.getByLabel('Reader font', { exact: true }).selectOption('sans');
      await expect(
        reading.getByRole('region', { name: 'Preferences result', exact: true }),
      ).toContainText('Reader font saved');
      await page.reload();
      await expect(reading.getByLabel('Reader font', { exact: true })).toHaveValue('sans');
      await page.setViewportSize({ width: 390, height: 844 });
      await accessible(page);
      await reading.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(page).toHaveURL('/settings/runs?agent=1');
      await readingLink.click();
      await page.keyboard.press('Escape');
      await expect(readingLink).toBeFocused();
      expect(await page.evaluate(() => localStorage.getItem('brew:agent-mode'))).not.toBe('true');
    } finally {
      await f.close();
    }
  });
  test(`canonical Newsletters and Data URLs expose the real setup actions in ${theme}`, async ({
    page,
  }, testInfo) => {
    const f = await newslettersFixture(page, { theme, transfer: true });
    try {
      await page.goto('/settings/newsletters?agent=1');
      await page.reload();
      const newsletters = page.getByRole('dialog', { name: 'Newsletters by email', exact: true });
      await expect(page).toHaveTitle('Newsletters by email · Brew');
      await twin(page, 'newsletters');
      await accessible(page);
      await newsletters.getByRole('link', { name: 'Open Newsletters', exact: true }).click();
      await expect(page).toHaveURL('/letters?agent=1');
      await expect(page.getByRole('heading', { name: 'Newsletters', exact: true })).toBeVisible();
      await page.goto('/settings/data?agent=1');
      await page.reload();
      const data = page.getByRole('dialog', { name: 'Data & backup', exact: true });
      await expect(page).toHaveTitle('Data & backup · Brew');
      const metadata = await twin(page, 'data');
      expect(metadata.sections[1].data).toMatchObject({ export: true, import: true });
      const download = page.waitForEvent('download');
      await data.getByRole('link', { name: 'Export OPML', exact: true }).click();
      expect((await download).suggestedFilename()).toMatch(/\.opml$/);
      await page.setViewportSize({ width: 390, height: 844 });
      await accessible(page);
      await data.screenshot({ path: testInfo.outputPath(`data-url-${theme}.png`) });
      await data.getByRole('link', { name: 'Open library transfer controls', exact: true }).click();
      await expect(page).toHaveURL('/settings/runs?agent=1#library-transfer');
      await expect(
        page.getByRole('button', { name: 'Export .brew file', exact: true }),
      ).toBeVisible();
      expect(await page.evaluate(() => localStorage.getItem('brew:agent-mode'))).not.toBe('true');
    } finally {
      await f.close();
    }
  });
}
