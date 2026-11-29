import type { FastifyBaseLogger } from 'fastify';
import { configureAI } from '../../../packages/core/src/ai-config.js';
import type { ClockPort } from '../../../packages/core/src/ports.js';
import type { OutboundMailPort } from '../../../packages/core/src/types/delivery.js';
import type { ArchiveApiPort } from '../../../packages/api/src/archive-port.js';
import type { BrewDatabase } from './db/database.js';
import { createApi } from '../../../packages/api/src/app.js';
import { createBrewMcpHandler } from '../../../packages/api/src/mcp.js';
import { json } from '../../../packages/api/src/http.js';
import { nodeApiServices } from './ports/api-services.js';
import { PollerService } from './services/poller-service.js';
import { IngestPipeline } from './services/ingest-pipeline.js';
import { SseBroker } from './services/sse-broker.js';
import { RulesService } from './services/rules-service.js';
import { BrewService } from './services/brew-service.js';
import { NewsletterService } from './services/newsletter-service.js';
import { InboundWebhook } from './services/inbound-webhook.js';
import { ImapPoller, type ImapClientFactory } from './services/imap-poller.js';
import type { NodeInboundConfig } from './inbound-config.js';
import type { NewsletterIngestResult } from '../../../packages/core/src/types/newsletters.js';
import { activateInboundAddress } from './ports/inbound-address.js';
import { libraryEpoch, libraryEpochRequired } from '../../../packages/db/src/library-fence.js';
import { nativeArchiveSql } from './ports/archive.js';

export interface NodeRuntimeOptions {
  publicUrl?: string;
  clock?: ClockPort;
  fetcher?: typeof fetch;
  outboundMail?: OutboundMailPort;
  inbound?: NodeInboundConfig | null;
  imapClientFactory?: ImapClientFactory;
  startPoller?: boolean;
  serveWeb?: boolean;
  webmcp?: boolean;
  ai?: import('../../../packages/core/src/ai-config.js').AIEnvironment | null;
  archives?: ArchiveApiPort;
  log: Pick<FastifyBaseLogger, 'warn' | 'error'>;
}
/** One immutable service graph per library identity; HTTP requests retain the graph they entered. */
export function createNodeRuntime(database: BrewDatabase, options: NodeRuntimeOptions) {
  const lifetime = new AbortController();
  const fetcher: typeof fetch = (input, init) =>
    (options.fetcher ?? globalThis.fetch)(input, {
      ...init,
      signal: AbortSignal.any([
        lifetime.signal,
        ...(init?.signal ? [init.signal] : []),
        ...(input instanceof Request ? [input.signal] : []),
      ]),
    });
  const broker = new SseBroker();
  const brewService = new BrewService(database, options.clock, {
    ai: configureAI(
      options.ai === null ? {} : (options.ai ?? process.env),
      ['byo', 'ollama'],
      fetcher,
    ),
    mail: options.outboundMail,
    fetcher,
    baseUrl: options.publicUrl,
  });
  const rules = new RulesService(
    database,
    fetcher,
    (article) => broker.publish('notification', article),
    options.clock,
  );
  const ingest = new IngestPipeline(database, rules);
  const newsletters = new NewsletterService(database, options.clock, rules);
  const notifyLetter = (result: NewsletterIngestResult) =>
    broker.publish('article:new', { count: 1, feeds: [{ feedId: result.feedId, count: 1 }] });
  const inbound = options.inbound;
  activateInboundAddress(database, inbound);
  const inboundEmail =
    inbound && inbound.kind !== 'imap'
      ? new InboundWebhook(database, inbound, newsletters, notifyLetter, options.clock)
      : undefined;
  const imap =
    inbound?.kind === 'imap'
      ? new ImapPoller(
          database,
          inbound.imap,
          (raw) => newsletters.ingest(raw),
          notifyLetter,
          options.imapClientFactory,
          (result) => {
            if (result.error || result.rejected)
              options.log.warn(
                { inbound: 'imap', ...result },
                'Inbound mailbox poll needs attention.',
              );
          },
        )
      : null;
  let retired = false;
  const poller = new PollerService(
    database,
    fetcher,
    (feed, incoming) => ingest.ingest(feed, incoming),
    undefined,
    (results) => {
      const changed = results.filter((result) => result.newItems > 0);
      if (changed.length)
        broker.publish('article:new', {
          count: changed.reduce((sum, result) => sum + result.newItems, 0),
          feeds: changed.map(({ feedId, newItems }) => ({ feedId, count: newItems })),
        });
    },
    (error) => {
      if (!retired) options.log.error(error);
    },
  );
  const services = nodeApiServices(database, poller, broker, fetcher, {
    ...options,
    inboundEmail,
    inboundMail: inbound ? (inbound.kind === 'imap' ? 'imap' : 'webhook') : null,
  });
  const mcp = createBrewMcpHandler(services);
  const api = createApi(services, {
    mcp,
    libraryEpoch: libraryEpoch(nativeArchiveSql(database.sqlite)),
    requireLibraryEpoch: libraryEpochRequired(nativeArchiveSql(database.sqlite)),
    notFound: options.serveWeb
      ? undefined
      : (c) =>
          json(
            c,
            {
              message: `Route ${c.req.method}:${new URL(c.req.url).pathname}${new URL(c.req.url).search} not found`,
              error: 'Not Found',
              statusCode: 404,
            },
            404,
          ),
  });
  let actionTimer: ReturnType<typeof setInterval> | undefined;
  let brewTimer: ReturnType<typeof setInterval> | undefined;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let closing: Promise<void> | undefined;
  const runs = new Set<Promise<unknown>>();
  const run = (work: Promise<unknown>) => {
    runs.add(work);
    void work
      .catch((error) => {
        if (!retired) options.log.error(error);
      })
      .finally(() => runs.delete(work));
  };
  const timersOff = () => {
    active = false;
    clearInterval(actionTimer);
    clearInterval(brewTimer);
    clearTimeout(resumeTimer);
    actionTimer = undefined;
    brewTimer = undefined;
    resumeTimer = undefined;
    poller.stop();
  };
  const start = async () => {
    if (active || closing || retired) return;
    const pending = database.sqlite
      .prepare(
        "SELECT max(expires_at) AS expires FROM __brew_archive_jobs WHERE kind='import' AND (state='complete' OR (state='undone' AND json_extract(manifest_json,'$.client.protocol')=1 AND json_extract(manifest_json,'$.client.acknowledged') IS NULL)) AND epoch=(SELECT epoch FROM __brew_library_identity WHERE id=1)",
      )
      .get() as { expires: number | null };
    const remaining = Math.min(
      30_000,
      (pending.expires ?? 0) - (options.clock?.now().getTime() ?? Date.now()),
    );
    // A process restart must preserve the remaining quiet period for durable Undo.
    if (remaining > 0) {
      clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => {
        resumeTimer = undefined;
        void start().catch((error) => options.log.error(error));
      }, remaining);
      resumeTimer.unref();
      return;
    }
    active = true;
    actionTimer = setInterval(() => {
      if (active) services.actions?.cleanup();
    }, 5_000);
    actionTimer.unref();
    if (!options.startPoller) return;
    await ingest.resumePending();
    await brewService.runPendingScheduled(false);
    await newsletters.prune();
    if (!active) return;
    brewTimer = setInterval(() => {
      if (!active) return;
      run(
        ingest.resumePending().then((steps) => {
          if (steps > 0) broker.publish('article:new', { count: 0, feeds: [] });
          return steps;
        }),
      );
      run(newsletters.prune());
      run(brewService.runPendingScheduled());
    }, 60_000);
    poller.start();
    imap?.start();
  };
  return {
    api,
    services,
    start,
    startAfterUndoWindow() {
      resumeTimer = setTimeout(() => {
        resumeTimer = undefined;
        void start().catch((error) => options.log.error(error));
      }, 30_000);
      resumeTimer.unref();
    },
    async pause() {
      timersOff();
      await imap?.stop();
      await Promise.allSettled(runs);
      await services.actions?.drain();
    },
    stopStreams() {
      broker.close();
      return mcp.close();
    },
    close(isRetired = false) {
      return (closing ??= (async () => {
        retired = isRetired;
        timersOff();
        lifetime.abort();
        broker.close();
        await mcp.close();
        await imap?.stop();
        await Promise.allSettled(runs);
        await services.actions?.drain();
        if (!retired) services.actions?.cleanup();
        database.close();
      })());
    },
  };
}
export type NodeRuntime = ReturnType<typeof createNodeRuntime>;
