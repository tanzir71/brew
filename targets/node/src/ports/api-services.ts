import type { OutboundMailPort } from '../../../../packages/core/src/types/delivery.js';
import type { ClockPort } from '../../../../packages/core/src/ports.js';
import type { InboundEmailPort } from '../../../../packages/api/src/inbound.js';
import type { Capabilities } from '../../../../packages/core/src/types/capabilities.js';
import { SourceService } from '../services/source-service.js';
import { NewsletterLibrary } from '../services/newsletter-library.js';
import type { ApiServices } from '../../../../packages/api/src/ports.js';
import type { BrewDatabase } from '../db/database.js';
import { ArticleService } from '../services/article-service.js';
import { BrewService } from '../services/brew-service.js';
import { FeedService } from '../services/feed-service.js';
import { OpmlService } from '../services/opml-service.js';
import { ReaderService } from '../services/reader-service.js';
import { RulesService } from '../services/rules-service.js';
import { SearchService } from '../services/search-service.js';
import type { PollerService } from '../services/poller-service.js';
import type { SseBroker } from '../services/sse-broker.js';
import { NodeApiData } from './api-data.js';
import { nodeCapabilities } from '../capabilities.js';
import { ActionsService } from '../../../../packages/core/src/actions.js';
import { NodeActionStorage } from './action-storage.js';
import { NodeAgentAccess } from './agent-access.js';
import { NodeReaderAccess } from './reader-access.js';
import { NodeReaderSyncStorage } from './reader-sync-storage.js';
import { configureAI, type AIEnvironment } from '../../../../packages/core/src/ai-config.js';

export function nodeApiServices(
  database: BrewDatabase,
  poller: PollerService,
  broker: SseBroker,
  fetcher: typeof fetch = globalThis.fetch,
  options: {
    archives?: import('../../../../packages/api/src/archive-port.js').ArchiveApiPort;
    outboundMail?: OutboundMailPort;
    publicUrl?: string;
    clock?: ClockPort;
    inboundEmail?: InboundEmailPort;
    inboundMail?: Capabilities['inboundMail'];
    webmcp?: boolean;
    ai?: AIEnvironment | null;
  } = {},
): ApiServices {
  const clock = options.clock;
  const now = clock ? () => clock.now() : undefined;
  const ai = configureAI(
    options.ai === null ? {} : (options.ai ?? process.env),
    ['byo', 'ollama'],
    fetcher,
  );
  const actionStorage = new NodeActionStorage(database, options.clock, fetcher, (article) =>
    broker.publish('notification', article),
  );
  const actions = new ActionsService(actionStorage);
  const readerAccess = new NodeReaderAccess(database, () => clock?.now().getTime() ?? Date.now());
  const readerSync = new NodeReaderSyncStorage(
    database,
    () => clock?.now().getTime() ?? Date.now(),
    () => broker.publish('reader:sync', {}),
  );
  return {
    ai,
    archives: options.archives,
    readerSync: { access: readerAccess, storage: readerSync },
    actions,
    agentAccess: new NodeAgentAccess(database, actionStorage, options.clock),
    outputBaseUrl: options.publicUrl,
    newsletters: new NewsletterLibrary(database, options.clock),
    capabilities: () => ({
      ...nodeCapabilities(),
      ai: ai.status,
      readerApi: readerAccess.status().enabled,
      webmcp: options.webmcp === true,
      emailDelivery: options.outboundMail?.kind ?? null,
      inboundMail: options.inboundMail ?? null,
      ...(options.archives
        ? {
            libraryTransfer: {
              export: true,
              import: true,
              maxUploadBytes: options.archives.maxUploadBytes,
              clientState:
                options.archives.clientState && options.archives.acknowledge ? 1 : undefined,
              recovery: options.archives.recover && options.archives.repair ? 1 : undefined,
            },
          }
        : {}),
    }),
    outboundMail: options.outboundMail,
    inboundEmail: options.inboundEmail,
    sources: new SourceService(database, fetcher),
    feeds: new FeedService(database, fetcher),
    articles: new ArticleService(database, fetcher, now),
    reader: new ReaderService(database, now),
    brews: new BrewService(database, options.clock, {
      ai,
      mail: options.outboundMail,
      fetcher,
      baseUrl: options.publicUrl,
    }),
    rules: new RulesService(
      database,
      fetcher,
      (article) => broker.publish('notification', article),
      options.clock,
    ),
    search: new SearchService(database),
    opml: new OpmlService(database),
    poller,
    data: new NodeApiData(database),
    events: broker,
    fetcher,
  };
}
