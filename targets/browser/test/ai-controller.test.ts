import { beforeAll, expect, it, vi } from 'vitest';
import init, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BrowserSqliteEngine } from '../src/engine.js';
import { BrowserSqlStorage } from '../src/sql-storage.js';
import { BrowserAIController } from '../src/ai-controller.js';
const directory = fileURLToPath(new URL('../../../packages/db/migrations/', import.meta.url));
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(directory + '/' + name, 'utf8') }));
let sqlite3: Sqlite3Static;
beforeAll(async () => {
  sqlite3 = await init();
});
const setting = {
  enabled: true,
  provider: 'byo',
  model: 'local-model',
  endpoint: 'https://models.example.test/v1',
  apiKey: 'private-model-key',
};
const prompt = { instructions: 'Use supplied sources.', input: 'One supplied article.' };
it('uses the actual WASM durability boundary for settings, quota rollback, redaction, secret retention and destination changes', async () => {
  let denied = false,
    image: Uint8Array | undefined;
  const engine = new BrowserSqliteEngine(
    sqlite3,
    BrowserSqliteEngine.memory(sqlite3),
    async (bytes) => {
      if (denied) throw new Error('Quota denied');
      image = bytes.slice();
    },
  );
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    calls.push({
      url: String(url),
      authorization: new Headers(init?.headers).get('authorization'),
    });
    return Response.json({
      choices: [{ message: { content: 'Grounded output.' }, finish_reason: 'stop' }],
    });
  };
  try {
    await engine.migrate(migrations, 'UTC');
    const storage = new BrowserSqlStorage((queries) => engine.execute(queries));
    const owner = new BrowserAIController(storage, undefined, fetcher);
    expect(await owner.initialize()).toMatchObject({
      configured: false,
      enabled: false,
      state: 'off',
    });
    await expect(owner.generate(prompt)).rejects.toMatchObject({ code: 'disabled' });
    denied = true;
    await expect(owner.configure(setting)).rejects.toThrow('Quota denied');
    expect(await owner.status()).toMatchObject({ configured: false, state: 'off' });
    expect(
      await storage.first('SELECT value FROM settings WHERE key=?', ['ai_provider_settings']),
    ).toBeNull();
    denied = false;
    const ready = await owner.configure(setting);
    expect(ready).toMatchObject({
      configured: true,
      enabled: true,
      model: 'local-model',
      hasKey: true,
    });
    expect(JSON.stringify(ready)).not.toContain('private-model-key');
    expect(calls).toEqual([]);
    await owner.generate(prompt);
    await owner.configure({ ...setting, apiKey: '', model: 'another-model' });
    await owner.generate(prompt);
    expect(calls.map((value) => value.authorization)).toEqual([
      'Bearer private-model-key',
      'Bearer private-model-key',
    ]);
    await owner.configure({ ...setting, apiKey: '', endpoint: 'https://other.example.test/v1' });
    await owner.generate(prompt);
    expect(calls.at(-1)).toEqual({
      url: 'https://other.example.test/v1/chat/completions',
      authorization: null,
    });
    const reopened = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3, image));
    try {
      const restored = new BrowserAIController(
        new BrowserSqlStorage((queries) => reopened.execute(queries)),
        undefined,
        fetcher,
      );
      expect(await restored.initialize()).toMatchObject({
        configured: true,
        endpoint: 'https://other.example.test/v1',
        hasKey: false,
      });
    } finally {
      reopened.close();
    }
    owner.close();
  } finally {
    engine.close();
  }
});
it('retains enabled intent while Chrome needs a download, never downloads during reads and destroys native setup and inference sessions', async () => {
  const engine = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3));
  let available = false;
  const destroy = vi.fn(),
    promptNative = vi.fn(async () => 'Native grounded output.');
  const model = {
    availability: vi.fn(async () =>
      available ? ('available' as const) : ('downloadable' as const),
    ),
    create: vi.fn(async () => {
      available = true;
      return { destroy, prompt: promptNative };
    }),
  };
  try {
    await engine.migrate(migrations, 'UTC');
    const owner = new BrowserAIController(
      new BrowserSqlStorage((queries) => engine.execute(queries)),
      model,
    );
    await owner.initialize();
    expect(await owner.configure({ enabled: true, provider: 'chrome-builtin' })).toMatchObject({
      enabled: true,
      configured: false,
      state: 'needs-setup',
    });
    await expect(owner.generate(prompt)).rejects.toMatchObject({ code: 'disabled' });
    expect(model.create).not.toHaveBeenCalled();
    await owner.prepare(new AbortController().signal, () => {});
    expect(destroy).toHaveBeenCalledOnce();
    expect(await owner.status()).toMatchObject({ enabled: true, configured: true, state: 'ready' });
    expect((await owner.generate(prompt)).text).toBe('Native grounded output.');
    expect(destroy).toHaveBeenCalledTimes(2);
    owner.close();
  } finally {
    engine.close();
  }
});
it('cancels an old provider request on reconfiguration without forwarding its content to the new destination', async () => {
  const engine = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3));
  let started!: () => void;
  const began = new Promise<void>((resolve) => (started = resolve));
  const fetcher = vi.fn<typeof fetch>(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        started();
        init!.signal!.addEventListener('abort', () => reject(new Error('request retired')), {
          once: true,
        });
      }),
  );
  try {
    await engine.migrate(migrations, 'UTC');
    const owner = new BrowserAIController(
      new BrowserSqlStorage((queries) => engine.execute(queries)),
      undefined,
      fetcher,
    );
    await owner.initialize();
    await owner.configure(setting);
    const old = expect(owner.generate(prompt)).rejects.toMatchObject({ code: 'aborted' });
    await began;
    await owner.configure({
      ...setting,
      endpoint: 'https://replacement.example.test/v1',
      apiKey: 'replacement-key',
    });
    await old;
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0]![0])).toBe(
      'https://models.example.test/v1/chat/completions',
    );
    owner.close();
  } finally {
    engine.close();
  }
});
it('reports a failed native availability probe as model setup feedback while retaining the enabled setting', async () => {
  const engine = new BrowserSqliteEngine(sqlite3, BrowserSqliteEngine.memory(sqlite3));
  const create = vi.fn();
  try {
    await engine.migrate(migrations, 'UTC');
    const owner = new BrowserAIController(
      new BrowserSqlStorage((queries) => engine.execute(queries)),
      {
        availability: async () => {
          throw new Error('Native model unavailable');
        },
        create,
      },
    );
    await owner.initialize();
    expect(await owner.configure({ provider: 'chrome-builtin', enabled: true })).toMatchObject({
      state: 'needs-setup',
      configured: false,
      enabled: true,
    });
    expect(await owner.status()).toMatchObject({
      enabled: true,
      message: 'Browser model availability could not be checked. Retry or choose another provider.',
    });
    expect(create).not.toHaveBeenCalled();
    owner.close();
  } finally {
    engine.close();
  }
});
