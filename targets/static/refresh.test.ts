import { expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { refreshPublicLibrary, type PublicSourceConfig } from './src/refresh.js';
import { createStaticFixture } from './test/fixture.js';
import { readPublicLibrary } from './src/library.js';
const config: PublicSourceConfig = {
  version: 1,
  name: 'Public samples',
  timezone: 'UTC',
  sections: [{ id: 'design', title: 'Design', feeds: ['sample:design'] }],
};
async function cleanup(root: string) {
  if (
    path.dirname(root) !== path.resolve(tmpdir()) ||
    !path.basename(root).startsWith('brew-static-refresh-')
  )
    throw new Error('Invalid test cleanup');
  await fs.rm(root, { recursive: true });
}
it('refreshes through the real parser, ingestion and composer and preserves frozen issue history', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'brew-static-refresh-'));
  try {
    const filename = path.join(root, 'public.db');
    const first = await refreshPublicLibrary(filename, config);
    expect(first.issueNumber).toBe(1);
    const second = await refreshPublicLibrary(filename, config);
    expect(second.issueNumber).toBe(2);
    const brews = readPublicLibrary(filename);
    expect(brews[0]!.issues).toHaveLength(2);
    expect(brews[0]!.issues[1]!.snapshot.sections[0]!.items).toHaveLength(4);
    expect(brews[0]!.issues[0]!.snapshot.sections[0]!.items[0]!.title).toContain('quiet structure');
    await expect(
      refreshPublicLibrary(filename, {
        ...config,
        sections: [{ ...config.sections[0]!, feeds: ['http://localhost/private'] }],
      }),
    ).rejects.toThrow(/public HTTP/);
  } finally {
    await cleanup(root);
  }
});
it('refuses to migrate or change a private library while refreshing public sources', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'brew-static-refresh-'));
  try {
    const filename = path.join(root, 'private.db');
    createStaticFixture(filename);
    const before = await fs.readFile(filename);
    await expect(refreshPublicLibrary(filename, config)).rejects.toThrow(/separate public-source/);
    expect(await fs.readFile(filename)).toEqual(before);
  } finally {
    await cleanup(root);
  }
});
