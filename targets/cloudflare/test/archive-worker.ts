import type { D1Database } from '@cloudflare/workers-types';
import { CloudflareArchiveSnapshots } from '../src/archive-snapshot.js';
import { CloudflareStorage } from '../src/storage.js';
import { CloudflareArchiveJournal } from '../src/archive-journal.js';
import { CloudflareClientStateStore } from '../src/archive-client-state.js';
import {
  archiveParts,
  type ArchiveRows,
  type ArchiveUpload,
} from '../../../packages/core/src/archive-transfer.js';

/** Native Worker fixture: statement preparation stays inside the invocation. */
export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const { kind, args, stamp } = (await request.json()) as {
      kind: string;
      args: unknown[];
      stamp: number;
    };
    const storage = new CloudflareStorage(env.DB);
    const snapshots = new CloudflareArchiveSnapshots(storage, () => stamp);
    try {
      if (kind.startsWith('client.')) {
        const method = kind.slice(7);
        if (!['begin', 'put', 'page', 'status'].includes(method))
          throw new Error('Unknown browser-data fixture operation.');
        const store = new CloudflareClientStateStore(storage, () => stamp);
        const operation = Reflect.get(store, method) as (...args: unknown[]) => unknown;
        return Response.json({ value: await operation.apply(store, args) });
      }
      if (kind.startsWith('journal.')) {
        const method = kind.slice(8);
        if (method === 'stage') {
          const journal = new CloudflareArchiveJournal(storage, () => stamp),
            id = args[0] as string;
          await journal.begin(id, args[1] as ArchiveUpload);
          for (const part of archiveParts(args[2] as ArchiveRows)) {
            if (part.kind === 'rows') await journal.putRows(id, part.table, part.start, part.rows);
            else if (part.kind === 'cells')
              await journal.putCells(id, part.table, part.position, part.column, part.pieces);
            else await journal.putCellPage(id, part.table, part.cells);
          }
          return Response.json({ value: { id } });
        }
        if (
          ![
            'begin',
            'putRows',
            'putCells',
            'review',
            'confirm',
            'undo',
            'acknowledge',
            'recover',
            'repair',
            'status',
            'recent',
            'previous',
            'cancel',
            'cleanup',
          ].includes(method)
        )
          throw new Error('Unknown journal fixture operation.');
        const journal = new CloudflareArchiveJournal(storage, () => stamp);
        const operation = Reflect.get(journal, method) as (...args: unknown[]) => unknown;
        return Response.json({ value: await operation.apply(journal, args) });
      }
      let value: unknown;
      switch (kind) {
        case 'layout':
          value = await snapshots.layout();
          break;
        case 'capture':
          value = await snapshots.capture(args[0] as string);
          break;
        case 'rows':
          value = await snapshots.rows(
            args[0] as string,
            args[1] as string,
            args[2] as number | undefined,
            args[3] as number | undefined,
          );
          break;
        case 'cells':
          value = await snapshots.cells(
            args[0] as string,
            args[1] as string,
            args[2] as number,
            args[3] as number,
            args[4] as number | undefined,
          );
          break;
        case 'sequences':
          value = await snapshots.sequences(args[0] as string);
          break;
        case 'restore':
          value = await snapshots.restore(args[0] as string);
          break;
        default:
          throw new Error('Unknown archive fixture operation.');
      }
      return Response.json({ value });
    } catch (error) {
      return Response.json(
        {
          error: error instanceof Error ? error.message : String(error),
          status: error && typeof error === 'object' && 'status' in error ? error.status : 500,
        },
        { status: 500 },
      );
    }
  },
};
