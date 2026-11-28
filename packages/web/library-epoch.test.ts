import { expect, it } from 'vitest';
import { libraryEpochFetch } from './src/libraryEpochFetch';

it('retains the mounted namespace, rejects old mutations, and permits durable archive recovery without upgrading stale views', async () => {
  const old = 'a'.repeat(32),
    fresh = 'b'.repeat(32);
  let current = old,
    replaced = 0;
  const received: Array<{ url: string; epoch: string | null }> = [];
  const delegate: typeof fetch = async (input, init) => {
    received.push({
      url: String(input),
      epoch: new Headers(init?.headers).get('x-brew-library-epoch'),
    });
    return new Response('{}', { headers: { 'X-Brew-Library-Epoch': current } });
  };
  const request = libraryEpochFetch(delegate, 'https://brew.test', () => {
    replaced++;
  });
  await request('/api/health');
  current = fresh;
  await request('/api/archive/recent');
  expect(received.at(-1)?.epoch).toBe(old);
  await expect(
    request('/api/articles/1', {
      method: 'PATCH',
      body: '{}',
      headers: { 'Content-Type': 'application/json' },
    }),
  ).rejects.toThrow(/Reload/);
  expect(received.at(-1)?.epoch).toBe(old);
  expect(replaced).toBe(1);
  const count = received.length;
  await expect(request('/api/articles/1', { method: 'PATCH' })).rejects.toThrow(/Reload/);
  expect(received).toHaveLength(count);
  await request('/api/archive/recent');
  expect(received.at(-1)?.epoch).toBe(old);
});
it('boots a first write from a read-only health request and preserves body and content type', async () => {
  const calls: Array<{
    url: string;
    body: BodyInit | null | undefined;
    type: string | null;
    epoch: string | null;
  }> = [];
  const request = libraryEpochFetch(
    async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        body: init?.body,
        type: headers.get('content-type'),
        epoch: headers.get('x-brew-library-epoch'),
      });
      return new Response('{}', { headers: { 'X-Brew-Library-Epoch': 'a'.repeat(32) } });
    },
    'https://brew.test',
    () => {
      throw new Error('Unexpected replacement.');
    },
  );
  await request('/api/feeds', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"title":"Personal"}',
  });
  expect(calls[0]?.url).toBe('https://brew.test/api/health');
  expect(calls[1]).toEqual({
    url: '/api/feeds',
    body: '{"title":"Personal"}',
    type: 'application/json',
    epoch: 'a'.repeat(32),
  });
});
it('leaves unrelated origins and static assets alone and accepts instances without namespace support', async () => {
  const requests: RequestInit[] = [];
  const delegate: typeof fetch = async (_input, init) => {
    requests.push(init ?? {});
    return new Response('{}');
  };
  const request = libraryEpochFetch(delegate, 'https://brew.test', () => {
    throw new Error('Unexpected replacement.');
  });
  await request('https://external.test/api/example', { headers: { 'X-Test': 'keep' } });
  await request('/figma/example.svg');
  await request('/api/capabilities');
  await request('/api/feeds', { method: 'POST' });
  expect(requests).toHaveLength(4);
  expect(requests[0]?.headers).toEqual({ 'X-Test': 'keep' });
  expect(new Headers(requests.at(-1)?.headers).has('x-brew-library-epoch')).toBe(false);
});
