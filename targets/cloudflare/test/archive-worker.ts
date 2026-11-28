import type { D1Database } from '@cloudflare/workers-types';
import { CloudflareArchiveSnapshots } from '../src/archive-snapshot.js';
import { CloudflareStorage } from '../src/storage.js';

/** Native Worker fixture: statement preparation stays inside the invocation. */
export default {
  async fetch(request: Request, env: { DB: D1Database }) {
    const { kind, args, stamp } = (await request.json()) as {
      kind: string;
      args: unknown[];
      stamp: number;
    };
    const snapshots = new CloudflareArchiveSnapshots(new CloudflareStorage(env.DB), () => stamp);
    try {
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
