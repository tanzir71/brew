import { expect, it } from 'vitest';
import { Hono } from 'hono';
import { archiveInput } from './src/routes/archive-body.js';
import { ArchiveError } from '../core/src/archive.js';

const app = new Hono()
  .post('/', async (c) => c.json(await archiveInput(c)))
  .onError((error, c) =>
    c.json({ error: error.message }, error instanceof ArchiveError ? error.status : 500),
  );
function request(body?: string, exposeStream = true) {
  const request = new Request('http://localhost/', {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json' },
  });
  if (!exposeStream) Object.defineProperty(request, 'body', { value: undefined });
  return app.fetch(request);
}
it('reads synthetic Firefox-style requests without a body getter and normal streams with exact JSON values', async () => {
  const value = { bytes: 300000, entries: 6, recovery: false, extra: '\0λ😀' };
  for (const expose of [true, false]) {
    const response = await request(JSON.stringify(value), expose);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(value);
    expect(await (await request(undefined, expose)).json()).toEqual({});
  }
});
it('keeps the 600 KiB original-byte bound and rejects malformed JSON in both request paths', async () => {
  for (const expose of [true, false]) {
    expect(
      (await request(JSON.stringify({ value: 'λ'.repeat((600 * 1024) / 2) }), expose)).status,
    ).toBe(413);
    for (const invalid of ['[]', 'null', '{"broken":'])
      expect((await request(invalid, expose)).status).toBe(400);
    const response = await request(JSON.stringify({ value: 'λ'.repeat(290 * 1024) }), expose);
    expect(response.status).toBe(200);
  }
});
