import { expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { refreshPublicLibrary, type PublicSourceConfig } from './src/refresh.js';
import { createStaticFixture, runtime } from './test/fixture.js';
import { publishLibrary } from './src/publish.js';
import Database from 'better-sqlite3';
import { HtmlValidate } from 'html-validate';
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

it('requires explicit opt-in, caches public-source Briefs and publishes their verified citations without credentials', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'brew-static-refresh-'));
  const modelKey = 'static-private-model-key';
  const ai = {
    BREW_AI_ENABLED: '1',
    BREW_AI_PROVIDER: 'byo',
    BREW_AI_MODEL: 'public-model',
    BREW_AI_ENDPOINT: 'https://models.test/v1',
    BREW_AI_API_KEY: modelKey,
  };
  const calls: unknown[] = [];
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(JSON.parse(body.messages[1].content));
    return Response.json({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              sentences: [{ text: 'Good products make the next move obvious.', citations: [1] }],
            }),
          },
        },
      ],
    });
  });
  try {
    const filename = path.join(root, 'public.db');
    const briefConfig = {
      ...config,
      sections: [{ ...config.sections[0]!, depth: 'brief' as const }],
    };
    const at = new Date('2026-11-29T07:00:00Z');
    await expect(refreshPublicLibrary(filename, briefConfig, at, fetcher, {})).rejects.toThrow(
      /explicitly enabled/,
    );
    expect(fetcher).not.toHaveBeenCalled();
    await refreshPublicLibrary(filename, briefConfig, at, fetcher, ai);
    await refreshPublicLibrary(filename, briefConfig, at, fetcher, ai);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(modelKey);
    const db = new Database(filename, { readonly: true });
    try {
      expect(db.prepare('SELECT count(*) n FROM briefs').get()).toEqual({ n: 1 });
      expect(JSON.stringify(db.prepare('SELECT * FROM settings').all())).not.toContain(modelKey);
    } finally {
      db.close();
    }
    const issue = readPublicLibrary(filename)[0]!.issues[0]!;
    expect(issue.snapshot.sections[0]!.brief?.citations).toHaveLength(1);
    const output = path.join(root, 'site');
    await publishLibrary(
      { database: filename, output, baseUrl: 'https://reader.example/brew/' },
      runtime,
    );
    const walk = async (directory: string): Promise<string[]> =>
      (
        await Promise.all(
          (await fs.readdir(directory, { withFileTypes: true })).map(async (entry) =>
            entry.isDirectory()
              ? walk(path.join(directory, entry.name))
              : [path.join(directory, entry.name)],
          ),
        )
      ).flat();
    const emitted = await walk(output);
    const validator = new HtmlValidate({ extends: ['html-validate:recommended'] });
    for (const file of emitted.filter((file) => file.endsWith('.html'))) {
      const report = await validator.validateFile(file);
      expect(report.results.flatMap((result) => result.messages)).toEqual([]);
    }
    const contents = await Promise.all(emitted.map((file) => fs.readFile(file)));
    expect(contents.every((bytes) => !bytes.includes(modelKey))).toBe(true);
    expect(
      contents.some((bytes) =>
        bytes.toString().includes('Good products make the next move obvious.'),
      ),
    ).toBe(true);
    const privateFile = path.join(root, 'private.db');
    createStaticFixture(privateFile);
    const before = await fs.readFile(privateFile);
    await expect(refreshPublicLibrary(privateFile, briefConfig, at, fetcher, ai)).rejects.toThrow(
      /separate public-source/,
    );
    expect(await fs.readFile(privateFile)).toEqual(before);
    expect(calls).toHaveLength(1);
  } finally {
    await cleanup(root);
  }
});
