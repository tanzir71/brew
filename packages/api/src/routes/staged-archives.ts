import type { Hono, Context } from 'hono';
import { ArchiveError } from '../../../core/src/archive.js';
import type {
  ArchiveUpload,
  ArchivePart,
  ArchiveCell,
} from '../../../core/src/archive-transfer.js';
import type { StagedArchivePort } from '../staged-archive-port.js';
import { json } from '../http.js';
import { documented, response, errors, jsonBody, query } from '../openapi.js';
import {
  object,
  str,
  count,
  bool,
  array,
  date,
  nullable,
  values,
  type Schema,
} from '../openapi-schemas.js';
import { receiptSchema } from './archives.js';
import { archiveInput as input } from './archive-body.js';
import type { ArchiveClientConfirmation, ArchiveRecovery } from '../../../core/src/archive.js';

async function guarded(c: Context, work: () => Promise<unknown>) {
  try {
    return json(c, await work());
  } catch (error) {
    if (error instanceof ArchiveError) return json(c, { error: error.message }, error.status);
    throw error;
  }
}
export function registerStagedArchiveRoutes(app: Hono, port?: StagedArchivePort) {
  if (!port) return;
  const base = '/api/archive/staged';
  const identifier = { ...str, pattern: '^[a-f0-9]{32}$' };
  // OpenAPI 3.1 uses JSON Schema tuples; the upstream declaration omits prefixItems.
  const tuple = (prefixItems: Schema[]) =>
    ({
      type: 'array',
      prefixItems,
      items: false,
      minItems: prefixItems.length,
      maxItems: prefixItems.length,
    }) as unknown as Schema;
  const cellSchema = object({
    position: count,
    column: count,
    part: count,
    hex: { ...str, pattern: '^(?:[a-fA-F0-9]{2})+$', maxLength: 65536 },
  });
  const preferencesSchema = { type: 'object' as const, additionalProperties: str };
  const countsSchema = { type: 'object' as const, additionalProperties: count };
  const sourceSchema = values('node', 'browser', 'cloudflare', 'static', 'php-lite');
  const layoutSchema = object({
    version: { type: 'integer', enum: [1] },
    tables: array(
      object({
        name: str,
        autoincrement: bool,
        columns: array(
          object({ name: str, type: values('INTEGER', 'TEXT'), nullable: bool, primary: count }),
        ),
      }),
    ),
  });
  const snapshotSchema = object(
    {
      id: identifier,
      source: sourceSchema,
      layout: layoutSchema,
      createdAt: date,
      preferences: preferencesSchema,
      clientState: object({ ref: identifier, recovery: bool }),
    },
    ['id', 'source', 'layout', 'createdAt'],
  );
  const uploadSchema = object({ id: identifier, layout: layoutSchema });
  const reviewSchema = object({
    id: identifier,
    source: sourceSchema,
    createdAt: date,
    expiresAt: date,
    incoming: countsSchema,
    current: countsSchema,
  });
  const manifestSchema = object(
    {
      format: values('brew'),
      version: { type: 'integer', enum: [1, 2] },
      createdAt: date,
      source: sourceSchema,
      migrations: array({ ...str, pattern: '^\\d{4}_[a-z0-9_-]+\\.sql$' }),
      database: object({
        file: values('library.sqlite'),
        bytes: { type: 'integer', minimum: 512, maximum: Number.MAX_SAFE_INTEGER },
        sha256: { ...str, pattern: '^[a-f0-9]{64}$' },
      }),
      preferences: preferencesSchema,
    },
    ['format', 'version', 'createdAt', 'source', 'migrations', 'database'],
  );
  const okSchema = object({ ok: bool });
  const inputFields = {
    cells: { type: 'array' as const, minItems: 1, maxItems: 512, items: cellSchema },
    id: identifier,
    manifest: manifestSchema,
    counts: { type: 'object' as const, additionalProperties: count },
    sequences: { type: 'array' as const, items: tuple([str, count]) },
    preferences: { type: 'object' as const, additionalProperties: str },
    clientState: identifier,
    clientProtocol: { type: 'integer' as const, enum: [1] },
    client: object({ before: identifier, incoming: identifier }, ['before']),
    currentClientState: identifier,
    applied: identifier,
    epoch: identifier,
    status: values('complete', 'undone'),
    table: str,
    start: count,
    rows: {
      type: 'array' as const,
      minItems: 1,
      maxItems: 64,
      items: {
        type: 'array' as const,
        items: {
          anyOf: [
            { type: 'integer' as const },
            { type: 'null' as const },
            tuple([{ ...str, enum: ['text'] }, count]),
          ],
        },
      },
    },
    position: count,
    column: count,
    pieces: {
      type: 'array' as const,
      minItems: 1,
      maxItems: 8,
      items: object({
        part: count,
        hex: { ...str, pattern: '^(?:[a-fA-F0-9]{2})+$', maxLength: 65536 },
      }),
    },
    confirm: bool,
  };
  const definition = (
    title: string,
    resultSchema: Schema,
    write = false,
    withId = true,
    required: string[] = [],
    queries: string[] = [],
  ) =>
    documented('Library transfer', title, {
      parameters: [
        ...(withId
          ? [{ in: 'path' as const, name: 'id', required: true, schema: identifier }]
          : []),
        ...queries.map((name) =>
          query(
            name,
            name === 'table' || name === 'currentClientState'
              ? name === 'currentClientState'
                ? identifier
                : str
              : { type: 'integer', minimum: name.startsWith('after') ? -1 : 0 },
            undefined,
            !name.startsWith('after') && name !== 'limit' && name !== 'currentClientState',
          ),
        ),
      ],
      ...(write ? { requestBody: jsonBody(object(inputFields, required)) } : {}),
      responses: { 200: response(resultSchema), ...errors(400, 403, 404, 409, 410, 413, 428) },
    });
  app.post(
    base + '/export',
    definition(
      'Capture a coherent library for client-side archive construction',
      snapshotSchema,
      true,
      false,
      ['id'],
    ),
    (c) =>
      guarded(c, async () => {
        const value = await input(c);
        return port.export(
          value.id as string,
          value.preferences as Record<string, string> | undefined,
          value.clientState as string | undefined,
        );
      }),
  );
  app.post(
    base + '/upload',
    definition('Begin a nonce-bound canonical archive upload', uploadSchema, true, false, [
      'id',
      'manifest',
      'counts',
      'sequences',
    ]),
    (c) =>
      guarded(c, async () => {
        const value = await input(c);
        return port.begin(value.id as string, value as unknown as ArchiveUpload);
      }),
  );
  app.get(
    base + '/recent',
    definition(
      'Recover the current library transfer receipt',
      nullable(receiptSchema),
      false,
      false,
    ),
    (c) => guarded(c, () => port.recent()),
  );
  app.get(
    base + '/:id',
    definition('Recover a nonce-bound archive receipt', nullable(receiptSchema)),
    (c) => guarded(c, () => port.status(c.req.param('id') ?? '')),
  );
  app.put(
    base + '/:id/rows',
    definition('Upload a bounded page of typed archive row descriptors', okSchema, true, true, [
      'table',
      'start',
      'rows',
    ]),
    (c) =>
      guarded(c, async () => {
        const value = await input(c);
        await port.putRows(
          c.req.param('id') ?? '',
          value.table as string,
          value.start as number,
          value.rows as Extract<ArchivePart, { kind: 'rows' }>['rows'],
        );
        return { ok: true };
      }),
  );
  app.put(
    base + '/:id/cells',
    definition('Upload bounded original-byte archive pieces', okSchema, true, true, [
      'table',
      'position',
      'column',
      'pieces',
    ]),
    (c) =>
      guarded(c, async () => {
        const value = await input(c);
        await port.putCells(
          c.req.param('id') ?? '',
          value.table as string,
          value.position as number,
          value.column as number,
          value.pieces as Extract<ArchivePart, { kind: 'cells' }>['pieces'],
        );
        return { ok: true };
      }),
  );
  app.get(
    base + '/:id/rows',
    definition(
      'Read an immutable archive row page',
      array(object({ position: count, data: str })),
      false,
      true,
      [],
      ['table', 'after', 'limit'],
    ),
    (c) =>
      guarded(c, () =>
        port.rows(
          c.req.param('id') ?? '',
          c.req.query('table') ?? '',
          Number(c.req.query('after') ?? -1),
          Number(c.req.query('limit') ?? 64),
        ),
      ),
  );
  app.get(
    base + '/:id/cells',
    definition(
      'Read immutable original-byte archive pieces',
      array(object({ part: count, hex: str })),
      false,
      true,
      [],
      ['table', 'position', 'column', 'after'],
    ),
    (c) =>
      guarded(c, () =>
        port.cells(
          c.req.param('id') ?? '',
          c.req.query('table') ?? '',
          Number(c.req.query('position')),
          Number(c.req.query('column')),
          Number(c.req.query('after') ?? -1),
        ),
      ),
  );
  app.put(
    base + '/:id/cell-page',
    definition('Upload a bounded page of original-byte records', okSchema, true, true, [
      'table',
      'cells',
    ]),
    (c) =>
      guarded(c, async () => {
        const value = await input(c);
        await port.putCellPage(
          c.req.param('id') ?? '',
          value.table as string,
          value.cells as ArchiveCell[],
        );
        return { ok: true };
      }),
  );
  app.get(
    base + '/:id/cell-page',
    definition(
      'Read a bounded page of original-byte records',
      array(cellSchema),
      false,
      true,
      [],
      ['table', 'first', 'last', 'afterPosition', 'afterColumn', 'afterPart'],
    ),
    (c) =>
      guarded(c, () =>
        port.cellPage(
          c.req.param('id') ?? '',
          c.req.query('table') ?? '',
          Number(c.req.query('first')),
          Number(c.req.query('last')),
          [
            Number(c.req.query('afterPosition') ?? -1),
            Number(c.req.query('afterColumn') ?? -1),
            Number(c.req.query('afterPart') ?? -1),
          ],
        ),
      ),
  );
  app.get(
    base + '/:id/sequences',
    definition('Read archive sequence high-water marks', array(tuple([str, count]))),
    (c) => guarded(c, () => port.sequences(c.req.param('id') ?? '')),
  );
  app.post(
    base + '/:id/review',
    definition(
      'Seal the upload and review replacement against the current library',
      reviewSchema,
      true,
    ),
    (c) => guarded(c, () => port.review(c.req.param('id') ?? '')),
  );
  app.post(
    base + '/:id/confirm',
    definition('Confirm reviewed library replacement atomically', receiptSchema, true, true, [
      'confirm',
    ]),
    (c) =>
      guarded(c, async () => {
        const value = await input(c),
          receipt = await port.confirm(
            c.req.param('id') ?? '',
            value.confirm,
            value.client as ArchiveClientConfirmation | undefined,
          );
        c.header('X-Brew-Library-Epoch', await port.epoch());
        return receipt;
      }),
  );
  app.post(
    base + '/:id/undo',
    definition('Conditionally restore the previous library', receiptSchema, true),
    (c) =>
      guarded(c, async () => {
        const value = await input(c);
        const receipt = await port.undo(
          c.req.param('id') ?? '',
          value.currentClientState as string | undefined,
        );
        c.header('X-Brew-Library-Epoch', await port.epoch());
        return receipt;
      }),
  );
  app.post(
    base + '/:id/acknowledge',
    definition(
      'Acknowledge exact browser-data application before starting the Undo window',
      receiptSchema,
      true,
      true,
      ['applied'],
    ),
    (c) =>
      guarded(c, async () => {
        if (!port.acknowledge)
          throw new ArchiveError(501, 'Browser-data recovery is unavailable here.');
        const value = await input(c),
          receipt = await port.acknowledge(c.req.param('id') ?? '', value.applied as string);
        c.header('X-Brew-Library-Epoch', await port.epoch());
        return receipt;
      }),
  );
  app.get(
    base + '/:id/previous',
    definition('Recover the previous library snapshot for client-side download', snapshotSchema),
    (c) => guarded(c, () => port.previous(c.req.param('id') ?? '')),
  );
  app.post(
    base + '/:id/recover',
    definition(
      'Keep the current library and close outstanding Undo and reviews before explicit browser recovery',
      receiptSchema,
      true,
      true,
      ['epoch', 'status'],
    ),
    (c) =>
      guarded(c, async () => {
        if (!port.recover) throw new ArchiveError(501, 'Update Brew to recover in this browser.');
        const receipt = await port.recover(
          c.req.param('id') ?? '',
          (await input(c)) as unknown as ArchiveRecovery,
        );
        c.header('X-Brew-Library-Epoch', await port.epoch());
        return receipt;
      }),
  );
  app.post(
    base + '/repair',
    definition(
      'Retire unreadable browser coordination without replacing the library or local browser data',
      okSchema,
      true,
      false,
      ['id', 'epoch'],
    ),
    (c) =>
      guarded(c, async () => {
        if (!port.repair) throw new ArchiveError(501, 'Update Brew to recover in this browser.');
        const value = await input(c);
        await port.repair(value.id as string, value.epoch as string);
        c.header('X-Brew-Library-Epoch', await port.epoch());
        return { ok: true };
      }),
  );
  app.delete(
    base + '/:id',
    definition(
      'Cancel an unused upload, review or uncommitted client Undo',
      okSchema,
      false,
      true,
      [],
      ['currentClientState'],
    ),
    (c) =>
      guarded(c, async () => {
        await port.cancel(c.req.param('id') ?? '', c.req.query('currentClientState'));
        return { ok: true };
      }),
  );
}
