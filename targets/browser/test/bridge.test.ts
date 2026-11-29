import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

afterEach(() => vi.useRealTimers());
async function request(path: string) {
  const listeners = new Map<string, (event: unknown) => void>();
  let reply: { onmessage: (event: { data: unknown }) => void };
  const scope = 'https://brew.test/browser/';
  const client = {
    id: 'owner',
    url: scope,
    postMessage(_message: unknown, ports: (typeof reply)[]) {
      reply = ports[0]!;
    },
  };
  class Channel {
    port1 = {
      onmessage: (_event: { data: unknown }) => {
        void _event;
      },
      close() {},
    };
    port2 = {
      onmessage: (_event: { data: unknown }) => {
        void _event;
      },
      postMessage: (data: unknown) => this.port1.onmessage({ data }),
    };
  }
  runInNewContext(readFileSync(new URL('../app/bridge-sw.js', import.meta.url), 'utf8'), {
    self: {
      registration: { scope },
      location: { origin: 'https://brew.test' },
      addEventListener: (name: string, callback: (event: unknown) => void) =>
        listeners.set(name, callback),
    },
    clients: { get: async () => client },
    Response,
    URL,
    MessageChannel: Channel,
    setTimeout,
    clearTimeout,
  });
  listeners.get('message')!({
    data: { kind: 'brew-owner', key: 'private-key' },
    source: client,
    ports: [],
  });
  let response!: Promise<Response>;
  listeners.get('fetch')!({
    clientId: client.id,
    request: new Request('https://brew.test' + path, { method: 'POST' }),
    respondWith: (value: Promise<Response>) => {
      response = value;
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  return {
    response,
    send: (data: unknown) =>
      (reply as unknown as { postMessage(data: unknown): void }).postMessage(data),
  };
}
it('retains the thirty-second idle bound but keeps a live multi-section generation connected', async () => {
  vi.useFakeTimers();
  const generation = await request('/api/brew-configs/1/generate');
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(20_000);
    generation.send({ kind: 'brew-api-pending' });
  }
  generation.send({ ok: true, response: { status: 200, body: '{"id":1}' } });
  expect((await generation.response).status).toBe(200);
  expect(await (await generation.response).json()).toEqual({ id: 1 });
  for (const path of ['/api/brew-configs/1/generate', '/api/articles']) {
    const silent = await request(path);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await silent.response).status).toBe(504);
  }
});
