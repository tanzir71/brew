import { expect, it, vi } from 'vitest';
import { createApp, nodeServices } from './src/app.js';
import { openDatabase } from './src/db/database.js';

const configured = {
  BREW_AI_ENABLED: '1',
  BREW_AI_PROVIDER: 'byo',
  BREW_AI_MODEL: 'owner-model',
  BREW_AI_ENDPOINT: 'https://models.example.test/v1',
  BREW_AI_API_KEY: 'private-ai-key',
};
const connection = {
  method: 'POST' as const,
  url: '/api/ai/test',
  headers: { origin: 'http://localhost', 'content-type': 'application/json' },
  payload: {},
};
it('exposes actual off-by-default Node provider status without calling a model or changing the library', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const database = openDatabase(':memory:');
  const app = await createApp({
    database,
    fetcher,
    ai: { ...configured, BREW_AI_ENABLED: undefined },
    inbound: null,
    smtp: null,
    logger: false,
  });
  try {
    const before = database.sqlite.prepare('SELECT total_changes() n').get();
    const status = (await app.inject('/api/capabilities')).json().ai;
    expect(status).toEqual({
      available: ['byo', 'ollama'],
      configured: false,
      enabled: false,
      state: 'off',
    });
    expect((await app.inject(connection)).statusCode).toBe(503);
    expect(fetcher).not.toHaveBeenCalled();
    expect(database.sqlite.prepare('SELECT total_changes() n').get()).toEqual(before);
  } finally {
    await app.close();
  }
});
it('sends only a fixed owner-requested connection test, keeps keys out of every reply and exposes a real AIPort', async () => {
  const calls: unknown[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    calls.push(JSON.parse(String(init!.body)));
    expect(new Headers(init!.headers).get('authorization')).toBe('Bearer private-ai-key');
    return Response.json({
      choices: [{ message: { content: 'Brew model ready.' }, finish_reason: 'stop' }],
    });
  };
  const database = openDatabase(':memory:');
  const app = await createApp({
    database,
    fetcher,
    ai: configured,
    inbound: null,
    smtp: null,
    logger: false,
  });
  try {
    const before = database.sqlite.prepare('SELECT total_changes() n').get();
    const caps = await app.inject('/api/capabilities');
    expect(caps.json().ai).toMatchObject({ state: 'ready', provider: 'byo', model: 'owner-model' });
    expect(caps.body).not.toMatch(/private-ai-key|models.example.test/);
    expect(calls).toEqual([]);
    const result = await app.inject(connection);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ ok: true, provider: 'byo', model: 'owner-model' });
    expect(JSON.stringify(calls)).not.toMatch(/private letter|article body/);
    expect(calls).toHaveLength(1);
    expect(database.sqlite.prepare('SELECT total_changes() n').get()).toEqual(before);
    expect(
      (
        await nodeServices(app).ai!.port.generate({
          instructions: 'Only cite provided input.',
          input: 'Owner supplied text.',
        })
      ).text,
    ).toBe('Brew model ready.');
    expect((await app.inject('/api/openapi.json')).json().paths['/api/ai/test'].post).toBeDefined();
  } finally {
    await app.close();
  }
});
it('refuses cross-site, missing-origin, non-JSON and scoped-agent model calls before invoking the provider', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const app = await createApp({
    database: openDatabase(':memory:'),
    fetcher,
    ai: configured,
    inbound: null,
    smtp: null,
    logger: false,
  });
  try {
    for (const headers of [
      { origin: 'https://foreign.test', 'content-type': 'application/json' },
      { 'content-type': 'application/json' },
      { origin: 'http://localhost', 'content-type': 'text/plain' },
      {
        origin: 'http://localhost',
        'content-type': 'application/json',
        authorization: 'Bearer scoped-token',
      },
    ]) {
      expect(
        (await app.inject({ ...connection, headers, payload: '{}' })).statusCode,
      ).toBeGreaterThanOrEqual(400);
    }
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
it('keeps reading available when an explicitly enabled provider has an invalid credentialed URL', async () => {
  const app = await createApp({
    database: openDatabase(':memory:'),
    ai: { ...configured, BREW_AI_ENDPOINT: 'https://private:secret@models.example.test/v1' },
    inbound: null,
    smtp: null,
    logger: false,
  });
  try {
    const caps = await app.inject('/api/capabilities');
    expect(caps.statusCode).toBe(200);
    expect(caps.json().ai).toMatchObject({ state: 'needs-setup', configured: false });
    expect(caps.body).not.toMatch(/private-ai-key|private:secret/);
    expect((await app.inject('/api/articles')).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});
