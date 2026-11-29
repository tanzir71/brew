import type { Hono } from 'hono';
import { json } from './http.js';

export function registerLibraryEpoch(
  app: Hono,
  options: { libraryEpoch?: string; requireLibraryEpoch?: boolean },
) {
  if (!options.libraryEpoch) return;
  app.use('/api/*', async (c, next) => {
    c.header('X-Brew-Library-Epoch', options.libraryEpoch!);
    const archiveAdmission =
      c.req.method === 'POST' &&
      ['/api/archive/review', '/api/archive/staged/upload'].includes(c.req.path);
    const independent =
      (c.req.path.startsWith('/api/archive/') && !archiveAdmission) ||
      c.req.path.startsWith('/api/greader/') ||
      /^\/api\/fever(?:\/|$)/.test(c.req.path) ||
      c.req.path.startsWith('/api/inbound/');
    const expected = c.req.header('x-brew-library-epoch');
    const browserWrite =
      !['GET', 'HEAD'].includes(c.req.method) && c.req.header('sec-fetch-site') === 'same-origin';
    if (
      !independent &&
      ((expected && expected !== options.libraryEpoch) ||
        (options.requireLibraryEpoch && browserWrite && !expected))
    )
      return json(c, { error: 'The library was replaced. Reload Brew before continuing.' }, 409);
    await next();
  });
}
