import { expect, test } from '@playwright/test';

test('publishes an installable PWA shell', async ({ page, request }) => {
  await page.addInitScript(() => localStorage.setItem('brew:theme', 'system'));
  await page.goto('/');
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
    'href',
    '/manifest.webmanifest',
  );
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
    'content',
    /viewport-fit=cover/,
  );
  const response = await request.get('/manifest.webmanifest');
  const manifest = (await response.json()) as {
    name: string;
    display: string;
    icons: Array<{ src: string }>;
  };
  expect(manifest).toMatchObject({
    name: 'Brew RSS Reader',
    display: 'standalone',
    id: '.',
    scope: '.',
    start_url: '.',
    background_color: '#f7f5f1',
    theme_color: '#ffffff',
  });
  expect(manifest.icons.length).toBeGreaterThan(0);
  for (const icon of manifest.icons)
    expect((await request.get(new URL(icon.src, response.url()).href)).ok()).toBe(true);
  for (const theme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const color = getComputedStyle(document.documentElement)
            .getPropertyValue('--brew-bg-surface')
            .trim();
          return (
            document.querySelector('meta[name="theme-color"]')?.getAttribute('content') === color &&
            document.documentElement.dataset.resolvedTheme
          );
        }),
      )
      .toBe(theme);
  }
  const worker = await request.get('/sw.js');
  expect(worker.ok()).toBe(true);
  expect(await worker.text()).toContain('brew-shell-v1');
});
