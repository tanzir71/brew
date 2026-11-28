import type { Context, Hono } from 'hono';
import { ArchiveError } from '../../../core/src/archive.js';
import type { ClientStatePort } from '../../../core/src/archive-client-state.js';
import { archiveInput } from './archive-body.js';
import { documented, response, errors, jsonBody, query } from '../openapi.js';
import { object, str, count, bool, array } from '../openapi-schemas.js';
import { json } from '../http.js';

export function registerArchiveClientStateRoutes(app: Hono, port?: ClientStatePort) {
  if (!port) return;
  const base = '/api/archive/client-state',
    identifier = { ...str, pattern: '^[a-f0-9]{32}$' };
  const fields = {
    id: identifier,
    bytes: { ...count, maximum: 32 * 1024 * 1024 },
    entries: count,
    recovery: bool,
    ready: bool,
    nextPart: count,
    expiresAt: str,
  };
  const snapshot = object(fields);
  app.get(
    base + '/identity',
    documented(
      'Library transfer',
      'Read the current private library namespace without adopting it in an old view',
      {
        responses: {
          200: {
            ...response(object({})),
            headers: {
              'X-Brew-Library-Epoch': {
                description: 'Current library identity.',
                schema: identifier,
              },
            },
          },
          ...errors(403),
        },
      },
    ),
    (c) => json(c, {}),
  );
  const parameters = [{ in: 'path' as const, name: 'id', required: true, schema: identifier }];
  const wrap = async (c: Context, work: () => Promise<unknown>) => {
    try {
      return json(c, await work());
    } catch (error) {
      if (error instanceof ArchiveError) return json(c, { error: error.message }, error.status);
      throw error;
    }
  };
  app.post(
    base + '/:id',
    documented('Library transfer', 'Begin an immutable browser-data snapshot', {
      parameters,
      requestBody: jsonBody(
        object({ bytes: fields.bytes, entries: count, recovery: bool, expectedEpoch: identifier }, [
          'bytes',
          'entries',
          'recovery',
        ]),
      ),
      responses: { 200: response(snapshot), ...errors(400, 403, 409, 410, 413) },
    }),
    (c) =>
      wrap(c, async () => {
        const value = await archiveInput(c);
        return port.begin(c.req.param('id') ?? '', {
          bytes: value.bytes as number,
          entries: value.entries as number,
          recovery: value.recovery as boolean,
          expectedEpoch: (value.expectedEpoch ?? c.req.header('x-brew-library-epoch')) as
            string | undefined,
        });
      }),
  );
  app.put(
    base + '/:id',
    documented('Library transfer', 'Upload bounded canonical browser-data pieces', {
      parameters,
      requestBody: jsonBody(
        object({
          start: count,
          pieces: {
            ...array({ ...str, pattern: '^(?:[a-f0-9]{2})+$', maxLength: 65536 }),
            minItems: 1,
            maxItems: 8,
          },
        }),
      ),
      responses: { 200: response(snapshot), ...errors(400, 403, 404, 409, 410, 413) },
    }),
    (c) =>
      wrap(c, async () => {
        const value = await archiveInput(c);
        return port.put(c.req.param('id') ?? '', value.start as number, value.pieces as string[]);
      }),
  );
  app.get(
    base + '/:id',
    documented('Library transfer', 'Recover browser-data upload progress', {
      parameters,
      responses: { 200: response(snapshot), ...errors(400, 403, 404, 409, 410) },
    }),
    (c) => wrap(c, () => port.status(c.req.param('id') ?? '')),
  );
  app.get(
    base + '/:id/pieces',
    documented('Library transfer', 'Read bounded immutable browser-data pieces', {
      parameters: [
        ...parameters,
        query('start', count),
        query('limit', { ...count, minimum: 1, maximum: 8 }),
      ],
      responses: {
        200: response(
          object({
            ...fields,
            pieces: {
              ...array(
                object({
                  part: count,
                  hex: { ...str, maxLength: 65536, pattern: '^(?:[a-f0-9]{2})+$' },
                }),
              ),
              maxItems: 8,
            },
          }),
        ),
        ...errors(400, 403, 404, 409, 410),
      },
    }),
    (c) =>
      wrap(c, () =>
        port.page(
          c.req.param('id') ?? '',
          Number(c.req.query('start') ?? 0),
          Number(c.req.query('limit') ?? 8),
        ),
      ),
  );
}
