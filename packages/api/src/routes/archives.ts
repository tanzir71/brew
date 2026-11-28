import type { Context, Hono } from 'hono';
import { ArchiveError, archivePreferences } from '../../../core/src/archive.js';
import type { ApiServices } from '../ports.js';
import { body, json } from '../http.js';
import { documented, response, errors, jsonBody } from '../openapi.js';
import { object, str, bool } from '../openapi-schemas.js';

export function archiveOwnerBoundary(request: Request, publicUrl?: string) {
  const url = new URL(request.url),
    canonical = publicUrl ? new URL(publicUrl) : null;
  const hosts = new Set([
    'localhost',
    '127.0.0.1',
    '[::1]',
    ...(canonical ? [canonical.hostname] : []),
  ]);
  const origin = request.headers.get('origin');
  if (
    !hosts.has(url.hostname) ||
    request.headers.has('authorization') ||
    (origin && origin !== url.origin && origin !== canonical?.origin) ||
    request.headers.get('sec-fetch-site') === 'cross-site' ||
    (!['GET', 'HEAD'].includes(request.method) && !origin)
  )
    throw new ArchiveError(403, 'Use Data & backup on this instance to transfer your library.');
}
async function guarded(c: Context, work: () => Response | Promise<Response>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ArchiveError) return json(c, { error: error.message }, error.status);
    if (error instanceof SyntaxError)
      return json(c, { error: 'Choose a valid Brew archive request.' }, 400);
    return json(
      c,
      {
        error:
          'Could not confirm the transfer result. Check the result before trying again; any saved previous-library backup remains available.',
      },
      500,
    );
  }
}
export const receiptSchema = object(
  {
    id: str,
    status: { type: 'string', enum: ['complete', 'undone'] },
    completedAt: str,
    expiresAt: str,
    canUndo: bool,
    preferences: { type: 'object', additionalProperties: { type: 'string' } },
    restartRequired: bool,
  },
  ['id', 'status', 'completedAt', 'expiresAt', 'canUndo'],
);
const archiveFile = { type: 'string' as const, format: 'binary' };
const archivePath = {
  in: 'path' as const,
  name: 'id',
  required: true,
  schema: { ...str, pattern: '^[a-f0-9]{32}$' },
};
function readPreferences(value: unknown) {
  try {
    return archivePreferences(value);
  } catch {
    throw new ArchiveError(400, 'Use valid browser preferences.');
  }
}
export function registerArchiveRoutes(
  app: Hono,
  services: Pick<ApiServices, 'archives' | 'stagedArchives' | 'outputBaseUrl'>,
) {
  app.use('/api/archive/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    return guarded(c, async () => {
      archiveOwnerBoundary(c.req.raw, services.outputBaseUrl);
      if (
        !services.archives &&
        !(services.stagedArchives && c.req.path.startsWith('/api/archive/staged/'))
      )
        throw new ArchiveError(501, 'Full-library transfer is not available here yet.');
      await next();
      return c.res;
    });
  });
  const download = (c: Context, bytes: Uint8Array, previous = false) =>
    c.body(new Uint8Array(bytes), 200, {
      'Content-Type': 'application/vnd.brew+zip',
      'Content-Disposition': `attachment; filename="brew${previous ? '-previous' : ''}.brew"`,
    });
  app.post(
    '/api/archive/export',
    documented('Library transfer', 'Export the complete private library', {
      requestBody: jsonBody(
        object({ preferences: { type: 'object', additionalProperties: { type: 'string' } } }, []),
      ),
      responses: {
        200: response(archiveFile, 'Private Brew archive', 'application/vnd.brew+zip'),
        ...errors(400, 403, 501),
      },
    }),
    (c) =>
      guarded(c, async () =>
        download(c, await services.archives!.export(readPreferences((await body(c))?.preferences))),
      ),
  );
  app.post(
    '/api/archive/review',
    documented(
      'Library transfer',
      'Inspect a Brew archive and review replacement without changing personal rows',
      {
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: object({ file: archiveFile, preferences: str }, ['file']),
            },
          },
        },
        responses: {
          200: response({ type: 'object', additionalProperties: true }),
          ...errors(400, 403, 413, 501),
        },
      },
    ),
    (c) =>
      guarded(c, async () => {
        if (
          c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !==
          'multipart/form-data'
        )
          throw new ArchiveError(400, 'Choose a .brew archive file.');
        let form: FormData;
        try {
          form = await c.req.formData();
        } catch {
          throw new ArchiveError(400, 'Choose a valid .brew archive upload.');
        }
        const file = form.get('file'),
          preferences = form.get('preferences');
        if (!(file instanceof File)) throw new ArchiveError(400, 'Choose a .brew archive file.');
        if (file.size > services.archives!.maxUploadBytes)
          throw new ArchiveError(
            413,
            'This archive exceeds the upload limit configured for this instance.',
          );
        const values =
          preferences === null
            ? undefined
            : typeof preferences === 'string'
              ? readPreferences(JSON.parse(preferences))
              : (() => {
                  throw new ArchiveError(400, 'Use valid browser preferences.');
                })();
        let review;
        try {
          review = await services.archives!.review(
            new Uint8Array(await file.arrayBuffer()),
            values,
          );
        } catch (error) {
          if (error instanceof ArchiveError) throw error;
          throw new ArchiveError(
            400,
            error instanceof Error ? error.message : 'Choose a valid .brew archive.',
          );
        }
        return json(c, review);
      }),
  );
  app.get(
    '/api/archive/recent',
    documented('Library transfer', 'Recover the current library transfer receipt', {
      responses: {
        200: response({ anyOf: [receiptSchema, { type: 'null' }] }),
        ...errors(403, 501),
      },
    }),
    (c) => guarded(c, async () => json(c, await services.archives!.recent())),
  );
  app.get(
    '/api/archive/:id',
    documented('Library transfer', 'Recover a durable import or Undo receipt', {
      parameters: [archivePath],
      responses: {
        200: response({ anyOf: [receiptSchema, { type: 'null' }] }),
        ...errors(400, 403, 404, 501),
      },
    }),
    (c) => guarded(c, async () => json(c, await services.archives!.status(c.req.param('id')))),
  );
  app.post(
    '/api/archive/:id/confirm',
    documented(
      'Library transfer',
      'Confirm the reviewed replacement; retries reuse the durable receipt',
      {
        parameters: [archivePath],
        requestBody: jsonBody(object({ confirm: bool })),
        responses: { 200: response(receiptSchema), ...errors(400, 403, 404, 409, 410, 428, 501) },
      },
    ),
    (c) =>
      guarded(c, async () =>
        json(c, await services.archives!.confirm(c.req.param('id'), (await body(c))?.confirm)),
      ),
  );
  app.post(
    '/api/archive/:id/undo',
    documented(
      'Library transfer',
      'Restore the previous library when it has not changed since import',
      {
        parameters: [archivePath],
        responses: { 200: response(receiptSchema), ...errors(400, 403, 404, 409, 410, 501) },
      },
    ),
    (c) => guarded(c, async () => json(c, await services.archives!.undo(c.req.param('id')))),
  );
  app.delete(
    '/api/archive/:id',
    documented('Library transfer', 'Cancel an unused archive review', {
      parameters: [archivePath],
      responses: { 200: response(object({ ok: bool })), ...errors(400, 403, 404, 409, 501) },
    }),
    (c) =>
      guarded(c, async () => {
        await services.archives!.cancel(c.req.param('id'));
        return json(c, { ok: true });
      }),
  );
  app.get(
    '/api/archive/:id/previous.brew',
    documented('Library transfer', 'Download the exact previous library retained for recovery', {
      parameters: [archivePath],
      responses: {
        200: response(archiveFile, 'Private previous library', 'application/vnd.brew+zip'),
        ...errors(400, 403, 404, 409, 501),
      },
    }),
    (c) =>
      guarded(c, async () =>
        download(c, await services.archives!.previous(c.req.param('id')), true),
      ),
  );
}
