import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { composeFixture } from './compose-fixture';
import { nodeServices } from '../../targets/node/src/app';
import { newBrewSection } from '../../packages/core/src/composition-model';

async function setup(page: Page, theme = 'light') {
  const f = await composeFixture(page, theme);
  const { brews, rules } = nodeServices(f.app);
  const config = brews.composition(f.config.id)!;
  const section = {
    ...newBrewSection('featured'),
    title: 'Featured',
    onlyUnread: false,
    sources: [{ kind: 'featured' as const }],
  };
  brews.updateComposition(config.id, { ...config, sections: [section] });
  const weekend = brews.createComposition({ ...config, name: 'Weekend', sections: [section] });
  const rule = rules.create({
    name: 'Figma mentions',
    enabled: true,
    scope: {},
    matchType: 'all',
    conditions: [{ field: 'title', operator: 'contains', value: 'Figma' }],
    actions: [
      { type: 'highlight', color: '#6e9278' },
      { type: 'feature_in_brew', brewConfigId: config.id },
    ],
    stopProcessing: false,
  });
  const article = f.database.sqlite
    .prepare("SELECT id FROM articles WHERE title LIKE 'Figma%'")
    .get() as { id: number };
  const targets = () =>
    f.database.sqlite
      .prepare(
        'SELECT article_id,brew_config_id FROM article_brew_features ORDER BY article_id,brew_config_id',
      )
      .all();
  return { ...f, brews, rules, rule, weekend, article, targets };
}
async function apply(page: Page) {
  await page.getByRole('button', { name: 'Apply to last 30 days…', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Apply Figma mentions?', exact: true })
    .getByRole('button', { name: 'Apply rule', exact: true })
    .click();
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
}
test('a saved destination changes the real Brew preview, preserves a frozen issue and supports owner Undo', async ({
  page,
}, testInfo) => {
  const f = await setup(page);
  try {
    const frozen = await f.brews.generateComposition(f.config.id);
    await page.goto(`/rules/${f.rule.id}?agent=1`);
    await page
      .getByRole('combobox', { name: 'Destination Brew', exact: true })
      .selectOption(String(f.weekend.id));
    await page.getByRole('button', { name: 'Save rule', exact: true }).click();
    await expect(
      page.getByRole('status', { name: 'Rule editor result', exact: true }),
    ).toContainText('Rule saved.');
    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Destination Brew', exact: true })).toHaveValue(
      String(f.weekend.id),
    );
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: testInfo.outputPath('rule-target-desktop.png') });
    await apply(page);
    expect(f.targets()).toEqual([{ article_id: f.article.id, brew_config_id: f.weekend.id }]);
    expect((await f.brews.previewBrew(f.config.id))!.snapshot.sections[0]!.items).toEqual([]);
    expect(
      (await f.brews.previewBrew(f.weekend.id))!.snapshot.sections[0]!.items.map((i) => i.id),
    ).toEqual([f.article.id]);
    expect(f.brews.snapshot(frozen.id)!.sections).toEqual(frozen.sections);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.getByText('Undid local changes.', { exact: true })).toBeVisible();
    expect(f.targets()).toEqual([]);
    await apply(page);
    await page.goto('/f/1?density=title&agent=1');
    await page
      .getByRole('button', {
        name: 'Open article · Figma’s variables panel, a month in',
        exact: true,
      })
      .click();
    const note = page.getByRole('note', { name: 'Rule attribution', exact: true });
    await expect(note).toContainText(
      'Rule “Figma mentions” highlighted this and featured it in Weekend',
    );
    await page.screenshot({ path: testInfo.outputPath('article-attribution-desktop.png') });
    await expect(note.getByRole('link', { name: 'Edit rule', exact: true })).toHaveAttribute(
      'href',
      `/rules/${f.rule.id}?agent=1`,
    );
    await note.getByRole('link', { name: 'Edit rule', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Destination Brew', exact: true })).toHaveValue(
      String(f.weekend.id),
    );
  } finally {
    await f.close();
  }
});
test('phone attribution opens the actual rule and a deleted destination remains visible until explicitly changed', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await setup(page, 'dark');
  try {
    await f.rules.evaluateArticle(f.article.id);
    await page.goto('/f/1?density=title&agent=1');
    await page
      .getByRole('button', {
        name: 'Open article · Figma’s variables panel, a month in',
        exact: true,
      })
      .click();
    const note = page.getByRole('note', { name: 'Rule attribution', exact: true });
    await expect(note).toContainText('featured it in Morning');
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: testInfo.outputPath('article-attribution-phone.png') });
    expect(
      (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
        ['serious', 'critical'].includes(v.impact ?? ''),
      ),
    ).toEqual([]);
    await note.getByRole('link', { name: 'Edit rule', exact: true }).click();
    const destination = page.getByRole('combobox', { name: 'Destination Brew', exact: true });
    await destination.selectOption(String(f.weekend.id));
    await page.getByRole('button', { name: 'Save rule', exact: true }).click();
    await expect(
      page.getByRole('status', { name: 'Rule editor result', exact: true }),
    ).toContainText('Rule saved.');
    f.brews.delete(f.weekend.id);
    await page.reload();
    await expect(destination).toHaveValue(String(f.weekend.id));
    await expect(
      destination.getByRole('option', { name: `Brew ${f.weekend.id} (unavailable)`, exact: true }),
    ).toBeDisabled();
    await destination.selectOption('');
    await page.getByRole('button', { name: 'Save rule', exact: true }).click();
    await expect(
      page.getByRole('status', { name: 'Rule editor result', exact: true }),
    ).toContainText('Rule saved.');
    expect(
      f.rules
        .list()
        .find((r) => r.id === f.rule.id)!
        .actions.at(-1),
    ).toEqual({ type: 'feature_in_brew' });
  } finally {
    await f.close();
  }
});
