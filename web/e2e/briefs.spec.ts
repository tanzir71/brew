import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { newslettersFixture } from './newsletters-fixture';
import { newBrewSection } from '../../packages/core/src/composition-model';

for (const theme of ['light', 'dark'] as const)
  for (const phone of [false, true])
    test(`cited Brief matches Figma geometry and opens real sources in ${theme} ${phone ? 'phone' : 'desktop'}`, async ({
      page,
    }) => {
      const calls: unknown[] = [];
      const fixture = await newslettersFixture(page, {
        empty: true,
        theme,
        ai: {
          BREW_AI_ENABLED: '1',
          BREW_AI_PROVIDER: 'byo',
          BREW_AI_MODEL: 'fixture-model',
          BREW_AI_ENDPOINT: 'https://models.test/v1',
          BREW_AI_API_KEY: 'private-fixture-key',
        },
        fetcher: async (_input, init) => {
          const request = JSON.parse(String(init?.body));
          calls.push(JSON.parse(request.messages[1].content));
          return Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    sentences: [
                      {
                        text: 'Interfaces and pricing pages are getting quieter.',
                        citations: [1, 2],
                      },
                      {
                        text: 'Clear consent still matters when agents fill forms.',
                        citations: [1],
                      },
                    ],
                  }),
                },
              },
            ],
          });
        },
      });
      try {
        fixture.database.sqlite.exec(`INSERT INTO feeds(id,url,title,kind) VALUES
          (1,'mailto:letters@journal.test','Interface Letters','newsletter'),
          (2,'mailto:margin@journal.test','The Margin','newsletter');
          INSERT INTO articles(id,feed_id,guid,url,title,content_html,published_at,hash) VALUES
          (1,1,'1','https://journal.test/1','Forms should declare their tools','<p>Clear consent matters when agents fill forms.</p>',2000,'1'),
          (2,2,'2','https://journal.test/2','Pricing pages are getting quieter','<p>Quieter interfaces and pricing pages.</p>',1000,'2');`);
        fixture.brews.updateComposition(fixture.morning.id, {
          ...fixture.morning,
          sections: [
            {
              ...newBrewSection('letters'),
              title: 'From your newsletters',
              depth: 'brief',
              onlyUnread: false,
              sources: [
                { kind: 'feed', id: 1 },
                { kind: 'feed', id: 2 },
              ],
            },
          ],
        });
        expect(
          (await fixture.brews.previewBrew(fixture.morning.id))!.snapshot.sections[0]!.briefStatus
            ?.state,
        ).toBe('pending');
        expect(calls).toHaveLength(0);
        const issue = await fixture.brews.generateComposition(fixture.morning.id);
        await page.setViewportSize(
          phone ? { width: 390, height: 844 } : { width: 1440, height: 1100 },
        );
        await page.goto(`/b/${fixture.morning.id}/${issue.id}`);
        const brief = page.getByRole('region', {
          name: 'Brief for From your newsletters',
          exact: true,
        });
        await expect(brief).toBeVisible();
        await expect(
          brief.getByText('2 letters · summarised with your own provider'),
        ).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        const geometry = await brief.evaluate((node) => {
          const style = getComputedStyle(node),
            body = getComputedStyle(node.querySelector('.brew-brief-prose')!),
            box = node.getBoundingClientRect();
          return {
            padding: style.padding,
            gap: style.gap,
            radius: style.borderRadius,
            border: style.borderTopWidth,
            font: body.fontSize,
            line: body.lineHeight,
            fits: box.left >= 0 && box.right <= innerWidth,
          };
        });
        expect(geometry).toEqual({
          padding: '20px',
          gap: '12px',
          radius: '12px',
          border: '1px',
          font: '17px',
          line: '31px',
          fits: true,
        });
        expect(await brief.locator('.brew-brief-number').count()).toBe(3);
        expect(
          await brief.locator('[data-figma-asset]').evaluateAll((nodes) =>
            nodes.map((node) => {
              const box = node.getBoundingClientRect();
              return [node.getAttribute('data-figma-asset'), box.width, box.height];
            }),
          ),
        ).toEqual([
          ['/figma/brief/5ea39.svg', 16, 16],
          ['/figma/brief/871a1.svg', 16, 16],
          ['/figma/brief/79e7a.svg', 14, 14],
          ['/figma/brief/79e7a.svg', 14, 14],
        ]);
        const audit = await new AxeBuilder({ page }).include('.brew-brief').analyze();
        expect(
          audit.violations.filter((item) => ['serious', 'critical'].includes(item.impact!)),
        ).toEqual([]);
        await expect(brief).toHaveScreenshot(`brief-${theme}-${phone ? 'phone' : 'desktop'}.png`);
        await brief
          .getByRole('button', {
            name: 'Open source 1 · Forms should declare their tools',
            exact: true,
          })
          .first()
          .click();
        await expect(
          page
            .getByRole('dialog', { name: 'Article reader', exact: true })
            .getByRole('heading', { name: 'Forms should declare their tools', exact: true }),
        ).toBeVisible();
        expect(calls).toHaveLength(1);
        await page.goto(`/b/${fixture.morning.id}/${issue.id}`);
        await brief
          .getByRole('button', { name: 'Hide Brief for From your newsletters', exact: true })
          .click();
        await expect(brief).toHaveCount(0);
        await page
          .getByRole('button', { name: 'Show Brief for From your newsletters', exact: true })
          .click();
        await expect(brief).toBeVisible();
        expect(calls).toHaveLength(1);
      } finally {
        await fixture.close();
      }
    });
