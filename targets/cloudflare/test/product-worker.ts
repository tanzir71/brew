import { createCloudflareWorker, type CloudflareWorkerEnv } from '../src/worker.js';
import { CloudflareStorage } from '../src/storage.js';
import { receiveCloudflareMail, activeInboundAddress } from '../src/inbound-mail.js';
import { NewsletterPipeline } from '../../../packages/core/src/newsletter-pipeline.js';
import { NewsletterInputError } from '../../../packages/core/src/newsletter-mime.js';
import { CloudflareNewsletterStorage } from '../src/newsletter-storage.js';
import { cloudflareHash } from '../src/ingestion.js';
import { cloudflarePollingServices } from '../src/polling-api.js';
import { CloudflareFetchBudget } from '../src/fetch-budget.js';
import { cloudflareRegex } from '../src/regex-worker.js';
import type { ForwardableEmailMessage } from '@cloudflare/workers-types';
import { IngestPipeline } from '../../../packages/core/src/ingest-pipeline.js';
import { AsyncRulesService } from '../../../packages/core/src/async-rules-service.js';
import type { ParsedArticle } from '../../../packages/core/src/feed-parser.js';
import { CloudflareRuleStorage } from '../src/rule-storage.js';
import { CloudflareIngestStorage } from '../src/ingest-storage.js';
import { CloudflareEvents } from '../src/events.js';
import { IngestProcessingService } from '../../../packages/core/src/ingest-processing.js';
import { CloudflareIngestJobs } from '../src/ingest-jobs.js';
import { countD1 } from './query-count.js';

export interface ProductEnv extends CloudflareWorkerEnv {
  UPSTREAM: { fetch: typeof fetch };
}
const clock = { now: () => new Date('2026-11-27T12:00:00Z'), monotonic: () => performance.now() };
// Native bindings/clock only: every product handler and API service remains real.
const product = createCloudflareWorker<ProductEnv>({
  clock,
  fetcher: (env) => (input, init) => env.UPSTREAM.fetch(input, init),
});
let mailMode = 'off',
  mailLimit: string | undefined;
let aiMode = 'off';
const modelCalls: unknown[] = [];
const withMail = (env: ProductEnv): ProductEnv => ({
  ...env,
  BREW_AI_ENABLED: aiMode === 'off' ? undefined : '1',
  BREW_AI_PROVIDER: aiMode === 'byo' ? 'byo' : 'workers-ai',
  BREW_AI_MODEL: aiMode === 'byo' ? 'owner-model' : '@cf/meta/llama-3.1-8b-instruct',
  BREW_AI_ENDPOINT: 'https://source.test/v1',
  BREW_AI_API_KEY: 'private-model-fixture',
  AI:
    aiMode === 'missing'
      ? undefined
      : {
          async run(model, input) {
            modelCalls.push({ model, input });
            if (aiMode === 'error') throw new Error('private-model-fixture upstream failure');
            try {
              const source = JSON.parse(input.messages[1]?.content ?? '');
              if (Array.isArray(source.sources))
                return {
                  response: JSON.stringify({
                    sentences: [
                      { text: 'SQLite adds concurrent database writes.', citations: [1, 2] },
                    ],
                  }),
                };
            } catch {
              /* The fixed connection check is ordinary text. */
            }
            return { response: 'Brew model ready.' };
          },
        },
  BREW_RESEND_API_KEY:
    mailMode === 'off'
      ? undefined
      : mailMode === 'invalid'
        ? 'invalid\r\nkey'
        : 're_native_fixture',
  BREW_RESEND_FROM: mailMode === 'off' || mailMode === 'partial' ? undefined : 'brew@example.test',
  BREW_MAX_FETCHES_PER_RUN: mailLimit ?? env.BREW_MAX_FETCHES_PER_RUN,
});
class CountedStorage extends CloudflareStorage {
  private readonly native;
  constructor(database: ProductEnv['DB']) {
    const native = countD1(database);
    super(native.database);
    this.native = native;
  }
  get calls() {
    return { ...this.native.kinds };
  }
}
async function processingSnapshot(env: ProductEnv) {
  const result = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare('SELECT count(*) AS n FROM ingest_jobs'),
    env.DB.prepare('SELECT count(*) AS n FROM articles'),
    env.DB.prepare('SELECT count(*) AS n FROM articles WHERE starred_at IS NOT NULL'),
    env.DB.prepare('SELECT count(*) AS n FROM rule_logs'),
    env.DB.prepare('SELECT count(*) AS n FROM ingest_job_items'),
    env.DB.prepare('SELECT runner,expires_at FROM ingest_jobs ORDER BY sequence LIMIT 1'),
    env.DB.prepare('SELECT starred_at FROM articles ORDER BY id'),
  ]);
  return {
    jobs: Number(result[0]!.results[0]!.n),
    articles: Number(result[1]!.results[0]!.n),
    starred: Number(result[2]!.results[0]!.n),
    logs: Number(result[3]!.results[0]!.n),
    members: Number(result[4]!.results[0]!.n),
    lease: result[5]!.results[0] ?? null,
    timestamps: result[6]!.results,
  };
}
const scheduledController = () => ({
  cron: '* * * * *',
  scheduledTime: clock.now().getTime(),
  noRetry() {},
});
const reviewWorker = {
  ...product,
  async scheduled(controller: Parameters<typeof product.scheduled>[0], env: ProductEnv) {
    env = withMail(env);
    const native = countD1(env.DB);
    const invocation =
      controller.cron === 'review:advance'
        ? createCloudflareWorker<ProductEnv>({
            clock: {
              now: () => new Date(controller.scheduledTime),
              monotonic: () => performance.now(),
            },
            fetcher: (env) => (input, init) => env.UPSTREAM.fetch(input, init),
          })
        : product;
    await invocation.scheduled(controller, { ...env, DB: native.database });
    await native.database.batch([
      native.database
        .prepare(
          "INSERT INTO settings(key,value) VALUES('review:cron:queries',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(String(native.calls + 1)),
      native.database
        .prepare(
          "INSERT INTO settings(key,value) VALUES('review:cron:candidate-pages',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(JSON.stringify(native.candidatePages)),
      native.database
        .prepare(
          "INSERT INTO settings(key,value) VALUES('review:cron:config-pages',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(JSON.stringify(native.configPages)),
    ]);
  },
  async fetch(request: Request, env: ProductEnv): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/__review/ai-config') {
      aiMode = ((await request.json()) as { mode: string }).mode;
      modelCalls.length = 0;
      return new Response(null, { status: 204 });
    }
    if (path === '/__review/ai-calls') return Response.json(modelCalls);
    if (path === '/__review/archive-quiet') {
      const id = 'f'.repeat(32);
      await env.DB.prepare(
        "INSERT INTO __brew_archive_jobs(id,kind,state,created_at,expires_at,epoch) SELECT ?,'import','complete',?,?,epoch FROM __brew_library_identity WHERE id=1",
      )
        .bind(id, clock.now().getTime(), clock.now().getTime() + 30000)
        .run();
      try {
        const before = (await env.DB.prepare('SELECT key,value FROM settings ORDER BY key').all())
          .results;
        const native = countD1(env.DB);
        await product.scheduled(scheduledController(), { ...env, DB: native.database });
        const after = (await env.DB.prepare('SELECT key,value FROM settings ORDER BY key').all())
          .results;
        return Response.json({ queries: native.calls, before, after });
      } finally {
        await env.DB.prepare('DELETE FROM __brew_archive_jobs WHERE id=?').bind(id).run();
      }
    }
    if (path === '/__review/mail-config') {
      const value = (await request.json()) as { mode?: string; limit?: string };
      mailMode = value.mode ?? 'off';
      mailLimit = value.limit;
      return new Response(null, { status: 204 });
    }
    if (path === '/__review/discover-and-poll') {
      let invocations = 0,
        maxQueries = 0;
      for (; invocations < 24; invocations++) {
        await env.DB.prepare(
          "UPDATE feeds SET last_fetched_at=NULL WHERE url='https://source.test/fresh'",
        ).run();
        await env.UPSTREAM.fetch('https://source.test/__review/reset');
        await reviewWorker.scheduled(
          {
            ...scheduledController(),
            cron: invocations ? 'review:advance' : '* * * * *',
            scheduledTime: clock.now().getTime() + (invocations ? 60_000 : 0),
          },
          env,
        );
        maxQueries = Math.max(
          maxQueries,
          Number(
            (await env.DB.prepare(
              "SELECT value FROM settings WHERE key='review:cron:queries'",
            ).first<{ value: string }>())!.value,
          ),
        );
        const order = (await (
          await env.UPSTREAM.fetch('https://source.test/__review/stats')
        ).json()) as string[];
        if (order.includes('/webhook')) break;
      }
      return Response.json({ invocations, maxQueries });
    }
    if (path === '/__review/resume-mail') {
      const before = await processingSnapshot(env);
      await product.scheduled(scheduledController(), env);
      await product.scheduled(scheduledController(), env);
      return Response.json({ before, after: await processingSnapshot(env) });
    }
    if (path === '/__review/queued-undo') {
      const { count } = (await request.json()) as { count: number };
      if (count !== 1 && count !== 30) throw new Error('Unsupported native fixture count');
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO feeds(id,url,title) VALUES(1,'https://source.test/quiet','Queued Undo')",
        ),
        env.DB.prepare(
          "INSERT INTO rules(name,match_type,scope_json,conditions_json,actions_json) VALUES('Restored work','all','{}','[]','[{\"type\":\"star\"}]')",
        ),
      ]);
      const inserted = await reviewWorker.fetch(
        new Request(new URL('/__review/ingest-batch?defer=1', request.url), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            Array.from({ length: count }, (_, id) => ({
              guid: `undo-${id}`,
              url: `https://one.test/undo-${id}`,
              title: `Queued Undo ${id}`,
              author: null,
              summaryHtml: null,
              contentHtml: '<p>Queued.</p>',
              publishedAt: clock.now().toISOString(),
            })),
          ),
        }),
        env,
      );
      await env.DB.prepare("UPDATE ingest_jobs SET runner='prior-runner',expires_at=?")
        .bind(clock.now().getTime() + 60_000)
        .run();
      const headers = new Headers(request.headers);
      headers.set('host', new URL(request.url).host);
      headers.set('origin', new URL(request.url).origin);
      headers.set('content-type', 'application/json');
      headers.delete('x-review-host');
      const removed = await product.fetch(
        new Request(new URL('/api/actions', request.url), {
          method: 'POST',
          headers,
          body: JSON.stringify({ kind: 'delete_feed', id: 1, confirm: true }),
        }),
        env,
      );
      if (removed.status !== 200)
        return Response.json({ removed: removed.status, error: await removed.text() });
      const receipt = (await removed.json()) as { id: number },
        deleted = await processingSnapshot(env);
      const restored = await product.fetch(
        new Request(new URL(`/api/actions/${receipt.id}/undo`, request.url), {
          method: 'POST',
          headers,
          body: '{}',
        }),
        env,
      );
      if (restored.status !== 200)
        return Response.json({ restored: restored.status, error: await restored.text() });
      const recovered = await processingSnapshot(env);
      await product.scheduled(scheduledController(), env);
      return Response.json({
        inserted: inserted.status,
        removed: removed.status,
        restored: restored.status,
        deleted,
        recovered,
        after: await processingSnapshot(env),
      });
    }
    if (path === '/__review/ingest-batch') {
      const paused = new URL(request.url).searchParams.has('defer');
      const storage = new CountedStorage(env.DB),
        events = new CloudflareEvents(storage);
      const network = new CloudflareFetchBudget(40, (input, init) =>
        env.UPSTREAM.fetch(input, init),
      );
      const rules = new AsyncRulesService(
        new CloudflareRuleStorage(storage),
        cloudflareRegex,
        { fetch: network.fetch },
        { notify: (article) => events.publish('notification', article) },
        clock,
      );
      const ingestStorage = new CloudflareIngestStorage(storage, undefined, paused);
      const pending = new IngestProcessingService(
        new CloudflareIngestJobs(storage),
        ingestStorage,
        new CloudflareRuleStorage(storage),
        cloudflareRegex,
        { fetch: network.fetch },
        { notify: (article) => events.publish('notification', article) },
        clock,
        () => crypto.randomUUID(),
        { remaining: 0 },
      );
      const inserted = await new IngestPipeline(
        ingestStorage,
        cloudflareHash,
        clock,
        rules,
        paused
          ? {
              processInserted: async () => {
                await pending.drain();
              },
            }
          : undefined,
      ).ingest({ id: 1, retentionDays: 90 }, (await request.json()) as ParsedArticle[]);
      return Response.json({ inserted, calls: storage.calls });
    }
    if (path === '/__review/revoke-during-read' || path === '/__review/revoke-during-hash') {
      const storage = new CloudflareStorage(env.DB),
        address = (await activeInboundAddress(storage))!;
      const raw = new Uint8Array(await request.arrayBuffer());
      const revoke = () =>
        storage.run('UPDATE inbound_addresses SET active=0 WHERE id=?', [address.id]);
      const library = cloudflarePollingServices(env, {
        clock,
        regex: cloudflareRegex,
        budget: new CloudflareFetchBudget(40, (input, init) => env.UPSTREAM.fetch(input, init)),
        capabilities: () => ({
          mode: 'cloudflare',
          fetch: 'direct',
          backgroundFetch: { kind: 'cron' },
          inboundMail: null,
          emailDelivery: null,
          readerApi: false,
          mcp: null,
          webmcp: false,
          ai: { available: [], configured: false },
          readState: 'server',
          publicCopy: false,
        }),
      });
      let rejected: string | null = null;
      if (path.endsWith('read')) {
        const stream = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              await revoke();
              controller.enqueue(raw);
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
        await receiveCloudflareMail(
          {
            from: 'bounce@example.test',
            to: address.address,
            raw: stream as unknown as ForwardableEmailMessage['raw'],
            rawSize: raw.byteLength,
            setReject: (reason) => {
              rejected = reason;
            },
          },
          storage,
          clock,
          library.rules,
        );
      } else {
        const pipeline = new NewsletterPipeline(
          new CloudflareNewsletterStorage(storage, () => ({
            predicate: 'EXISTS(SELECT 1 FROM inbound_addresses WHERE id=? AND active=1)',
            values: [address.id],
            error: () => new NewsletterInputError('This receiving address is not active.'),
          })),
          {
            sha1: async (value) => {
              await revoke();
              return cloudflareHash.sha1(value);
            },
          },
          clock,
          library.rules,
        );
        try {
          await pipeline.ingest(raw);
        } catch (error) {
          if (error instanceof NewsletterInputError) rejected = error.message;
          else throw error;
        }
      }
      return Response.json({ rejected });
    }
    // Wrangler's local assets proxy overwrites Host with its loopback listener
    // while retaining the original URL. Model the edge's canonical Host here;
    // the explicit override exercises mismatches without weakening production.
    const headers = new Headers(request.headers);
    headers.set('host', headers.get('x-review-host') ?? new URL(request.url).host);
    headers.delete('x-review-host');
    return product.fetch(new Request(request, { headers }), withMail(env));
  },
};
export default reviewWorker;
