import { afterEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { HttpAIPort, AI_REQUEST_BYTES, AI_RESPONSE_BYTES } from './src/ai-provider.js';
import { configureAI } from './src/ai-config.js';
import { ChromeAIPort } from '../../targets/browser/src/ai.js';
import { WorkersAIPort } from '../../targets/cloudflare/src/ai.js';
const input = { instructions: 'Use only supplied sources.', input: 'An article.', maxTokens: 128 };
afterEach(() => vi.useRealTimers());

it('defaults off even with complete credentials, makes no requests and exposes no secrets in status', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const config = configureAI(
    {
      BREW_AI_PROVIDER: 'byo',
      BREW_AI_MODEL: 'test-model',
      BREW_AI_ENDPOINT: 'https://models.example.test/v1',
      BREW_AI_API_KEY: 'private-api-key',
    },
    ['byo'],
    fetcher,
  );
  expect(config.status).toMatchObject({ state: 'off', configured: false });
  await expect(config.port.generate(input)).rejects.toMatchObject({ code: 'disabled' });
  expect(fetcher).not.toHaveBeenCalled();
  expect(JSON.stringify(config.status)).not.toContain('private-api-key');
});
it('uses the real HTTP protocol, one isolated request and the exact selected endpoint without browser cookies', async () => {
  const seen: Array<{ path: string; headers: unknown; body: unknown }> = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    seen.push({ path: request.url!, headers: request.headers, body: JSON.parse(body) });
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify({
        choices: [{ message: { content: 'A grounded result.' }, finish_reason: 'stop' }],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as { port: number };
    const config = configureAI(
      {
        BREW_AI_ENABLED: '1',
        BREW_AI_PROVIDER: 'byo',
        BREW_AI_MODEL: 'local-test',
        BREW_AI_ENDPOINT: `http://127.0.0.1:${address.port}/v1`,
        BREW_AI_API_KEY: 'private-api-key',
      },
      ['byo'],
    );
    expect(config.status).toMatchObject({ state: 'ready', provider: 'byo', model: 'local-test' });
    expect(await config.port.generate(input)).toEqual({
      text: 'A grounded result.',
      provider: 'byo',
      model: 'local-test',
    });
    expect(seen).toMatchObject([
      {
        path: '/v1/chat/completions',
        headers: { authorization: 'Bearer private-api-key' },
        body: {
          model: 'local-test',
          store: false,
          stream: false,
          max_completion_tokens: 128,
          messages: [
            { role: 'system', content: input.instructions },
            { role: 'user', content: input.input },
          ],
        },
      },
    ]);
    expect((seen[0]!.body as Record<string, unknown>).temperature).toBeUndefined();
    expect(JSON.stringify(config.status)).not.toMatch(/private-api-key|127\.0\.0\.1/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
it('speaks Ollama directly without enabling streaming or hidden thinking', async () => {
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ done: true, done_reason: 'stop', message: { content: 'Local result.' } }),
  );
  const config = configureAI(
    { BREW_AI_ENABLED: '1', BREW_AI_PROVIDER: 'ollama', BREW_AI_MODEL: 'local-model' },
    ['byo', 'ollama'],
    fetcher,
  );
  expect((await config.port.generate(input)).text).toBe('Local result.');
  expect(fetcher.mock.calls[0]![0]).toBe('http://127.0.0.1:11434/api/chat');
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toMatchObject({
    think: false,
    stream: false,
    options: { temperature: 0, num_predict: 128 },
  });
});
it.each([
  'https://user:private@models.example.test/v1',
  'https://models.example.test/v1?key=private',
  'http://remote.example.test/v1',
])('rejects unsafe setup and does not echo a credentialed endpoint: %s', (endpoint) => {
  const config = configureAI(
    {
      BREW_AI_ENABLED: '1',
      BREW_AI_PROVIDER: 'byo',
      BREW_AI_MODEL: 'test',
      BREW_AI_ENDPOINT: endpoint,
    },
    ['byo'],
  );
  expect(config.status.state).toBe('needs-setup');
  expect(JSON.stringify(config.status)).not.toContain(endpoint);
});
it('does not follow redirects or include upstream error bodies and exception messages', async () => {
  for (const fetcher of [
    async () =>
      new Response('private-api-key', { status: 302, headers: { location: 'https://other.test' } }),
    async () => {
      throw new Error('private-api-key');
    },
  ]) {
    const port = new HttpAIPort(
      'byo',
      { endpoint: 'https://models.example.test/v1', model: 'test', apiKey: 'private-api-key' },
      fetcher,
    );
    await expect(port.generate(input)).rejects.not.toThrow('private-api-key');
  }
});
it('bounds request and streamed response bytes and rejects partial completions', async () => {
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ choices: [{ message: { content: 'truncated' }, finish_reason: 'length' }] }),
  );
  const port = new HttpAIPort(
    'byo',
    { endpoint: 'https://models.example.test/v1', model: 'test' },
    fetcher,
  );
  await expect(
    port.generate({ ...input, input: 'x'.repeat(AI_REQUEST_BYTES) }),
  ).rejects.toMatchObject({ code: 'request' });
  expect(fetcher).not.toHaveBeenCalled();
  await expect(port.generate(input)).rejects.toMatchObject({ code: 'response' });
  const cancel = vi.fn();
  const oversized = new HttpAIPort(
    'byo',
    { endpoint: 'https://models.example.test/v1', model: 'test' },
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(AI_RESPONSE_BYTES + 1));
          },
          cancel,
        }),
      ),
  );
  await expect(oversized.generate(input)).rejects.toMatchObject({ code: 'response' });
  expect(cancel).toHaveBeenCalledOnce();
});
it('cancels non-cooperative requests and an unreadable stalled body without waiting for the provider', async () => {
  const controller = new AbortController();
  const stalled = new HttpAIPort(
    'byo',
    { endpoint: 'https://models.example.test/v1', model: 'test' },
    () => new Promise(() => {}),
  );
  const result = stalled.generate({ ...input, signal: controller.signal });
  controller.abort();
  await expect(result).rejects.toMatchObject({ code: 'aborted' });
  vi.useFakeTimers();
  const cancel = vi.fn();
  const response = new HttpAIPort(
    'byo',
    { endpoint: 'https://models.example.test/v1', model: 'test' },
    async () => new Response(new ReadableStream({ cancel })),
    25,
  );
  const deadline = expect(response.generate(input)).rejects.toMatchObject({ code: 'request' });
  await vi.advanceTimersByTimeAsync(30);
  await deadline;
  expect(cancel).toHaveBeenCalledOnce();
});
it('uses the Workers AI binding without a remote API token or conversation', async () => {
  const binding = { run: vi.fn(async () => ({ response: 'Bound model result.' })) };
  const port = new WorkersAIPort(binding, '@cf/test/model');
  expect((await port.generate(input)).text).toBe('Bound model result.');
  expect(binding.run).toHaveBeenCalledWith(
    '@cf/test/model',
    expect.objectContaining({ stream: false, temperature: 0, max_tokens: 128 }),
  );
});
it('does not download a Chrome model during generation and destroys each isolated native session', async () => {
  const destroy = vi.fn(),
    prompt = vi.fn(async () => 'Local Chrome result.');
  const model = {
    availability: vi.fn(async () => 'downloadable' as const),
    create: vi.fn(async () => ({ destroy, prompt })),
  };
  const port = new ChromeAIPort(model);
  await expect(port.generate(input)).rejects.toMatchObject({ code: 'unavailable' });
  expect(model.create).not.toHaveBeenCalled();
  const ready = new ChromeAIPort({ ...model, availability: async () => 'available' });
  expect((await ready.generate(input)).text).toBe('Local Chrome result.');
  expect(destroy).toHaveBeenCalledOnce();
  expect(model.create).toHaveBeenCalledWith(
    expect.objectContaining({
      samplingMode: 'most-predictable',
      initialPrompts: [{ role: 'system', content: input.instructions }],
    }),
  );
});
