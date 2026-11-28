import { createCloudflareWorker, type CloudflareWorkerEnv } from '../src/worker.js';
import { countD1 } from './query-count.js';
import { CloudflareArchiveSnapshots } from '../src/archive-snapshot.js';
import { CloudflareStorage } from '../src/storage.js';
interface Env extends CloudflareWorkerEnv {
  UPSTREAM: { fetch: typeof fetch };
}
let stamp = Date.now();
const product = createCloudflareWorker<Env>({
  clock: { now: () => new Date(stamp), monotonic: () => performance.now() },
  fetcher: (env) => (input, init) => env.UPSTREAM.fetch(input, init),
});
/** Test-only edge/clock and native call observation; all product services stay real. */
export default {
  async fetch(request: Request, env: Env) {
    const time = request.headers.get('x-review-time');
    if (time !== null && Number.isSafeInteger(Number(time))) stamp = Number(time);
    const headers = new Headers(request.headers);
    headers.set('host', new URL(request.url).host);
    headers.delete('x-review-time');
    const native = countD1(env.DB),
      bindings = { ...env, DB: native.database };
    if (new URL(request.url).pathname === '/__review/plan') {
      const snapshots = new CloudflareArchiveSnapshots(new CloudflareStorage(native.database)),
        layout = await snapshots.layout();
      const condition = snapshots.liveChecks(
        new URL(request.url).searchParams.get('id') ?? '',
        layout,
      )[layout.tables.findIndex((table) => table.name === 'articles')];
      return Response.json(
        (
          await native.database
            .prepare('EXPLAIN QUERY PLAN SELECT (' + condition + ') AS matches')
            .all()
        ).results,
      );
    }
    if (new URL(request.url).pathname === '/__review/scheduled') {
      await product.scheduled({ cron: '* * * * *', scheduledTime: stamp, noRetry() {} }, bindings);
      return Response.json({ calls: native.calls });
    }
    const result = await product.fetch(new Request(request, { headers }), bindings);
    const responseHeaders = new Headers(result.headers);
    responseHeaders.set('X-Review-D1-Calls', String(native.calls));
    return new Response(result.body, { status: result.status, headers: responseHeaders });
  },
};
