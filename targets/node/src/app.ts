import { SmtpMail } from './ports/smtp-mail.js';
import type { NodeSmtpConfig } from './outbound-config.js';
import type { ConnectionOptions } from 'node:tls';
import { outputBaseUrl } from '../../../packages/core/src/brew-output-content.js';
import type { ClockPort } from '../../../packages/core/src/ports.js';
import type { OutboundMailPort } from '../../../packages/core/src/types/delivery.js';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { securityHeaders } from '../../../packages/api/src/app.js';
import type { Hono } from 'hono';
import { Hono as Router } from 'hono';
import { openDatabase, type BrewDatabase } from './db/database.js';
import { mountApi } from './hono-transport.js';
import type { ImapClientFactory } from './services/imap-poller.js';
import type { NodeInboundConfig } from './inbound-config.js';
import { createNodeRuntime, type NodeRuntime } from './runtime.js';
import { NodeArchiveOwner } from './ports/archive-owner.js';
import { ArchiveError, type ArchiveReceipt } from '../../../packages/core/src/archive.js';
import { ArchiveJournal } from '../../../packages/db/src/archive-journal.js';
import { nativeArchiveSql } from './ports/archive.js';
import type { ApiServices } from '../../../packages/api/src/ports.js';

export function nodeServices(app: FastifyInstance): ApiServices {
  return app.getDecorator<ApiServices>('brewServices');
}

const webDirectory = fileURLToPath(new URL('../../../packages/web/dist/', import.meta.url));
function unavailableApi(message: string) {
  const api = new Router();
  api.all('*', (c) => {
    c.header('Retry-After', '1');
    c.header('Cache-Control', 'private, no-store');
    return c.json({ error: message }, 503);
  });
  return api;
}
function recoveryApi(api: Hono) {
  const recovery = new Router();
  recovery.all('*', (c) =>
    c.req.path.startsWith('/api/archive/')
      ? api.fetch(c.req.raw)
      : unavailableApi(
          'The library was restored but Brew could not reopen it. Use archive Undo or restart the server.',
        ).fetch(c.req.raw),
  );
  return recovery;
}

export async function createApp(
  options: {
    serveWeb?: boolean;
    publicUrl?: string;
    database?: BrewDatabase;
    fetcher?: typeof fetch;
    startPoller?: boolean;
    clock?: ClockPort;
    outboundMail?: OutboundMailPort;
    smtp?: NodeSmtpConfig | null;
    smtpTls?: Pick<ConnectionOptions, 'ca'>;
    inbound?: NodeInboundConfig | null;
    imapClientFactory?: ImapClientFactory;
    logger?: false;
    webmcp?: boolean;
    ai?: import('../../../packages/core/src/ai-config.js').AIEnvironment | null;
    archiveMaxUploadBytes?: number;
  } = {},
): Promise<FastifyInstance> {
  const publicUrl = outputBaseUrl(options.publicUrl);
  const archiveMaxUploadBytes =
    options.archiveMaxUploadBytes ??
    (process.env.BREW_ARCHIVE_MAX_UPLOAD_BYTES
      ? Number(process.env.BREW_ARCHIVE_MAX_UPLOAD_BYTES)
      : undefined);
  if (
    archiveMaxUploadBytes !== undefined &&
    (!Number.isSafeInteger(archiveMaxUploadBytes) ||
      archiveMaxUploadBytes < 512 ||
      archiveMaxUploadBytes > 0xffffffff)
  )
    throw new Error('BREW_ARCHIVE_MAX_UPLOAD_BYTES must be an integer between 512 and 4294967295.');
  if (options.smtp && !publicUrl)
    throw new Error('BREW_PUBLIC_URL is required for SMTP links and images.');
  if (options.outboundMail?.kind === 'resend' && !publicUrl)
    throw new Error('BREW_PUBLIC_URL is required for Resend links and images.');
  const smtp = options.smtp ? new SmtpMail(options.smtp, options.smtpTls) : undefined;
  const outboundMail = options.outboundMail ?? smtp;
  const loggerEnabled = options.logger ?? process.env.NODE_ENV !== 'test';
  const app = Fastify({
    logger: loggerEnabled
      ? {
          serializers: {
            req: (request) => ({
              method: request.method,
              url: /^\/api\/(?:greader|fever|reader-access)(?:[/.?]|$)/.test(request.url ?? '')
                ? request.url.split('?')[0]
                : request.url,
              host: request.host,
              remoteAddress: request.ip,
              remotePort: request.socket?.remotePort,
            }),
          },
        }
      : false,
  });
  app.addHook('onSend', async (request, reply, payload) => {
    if (
      request.url.split('?')[0] === '/mcp' ||
      request.url.split('?')[0] === '/llms.txt' ||
      /^\/api\/(?:greader|fever|reader-access)(?:[/?]|$)/.test(request.url) ||
      request.url.startsWith('/api/agent-access/') ||
      request.url.startsWith('/api/webmcp/')
    ) {
      reply.header('Cache-Control', 'private, no-store');
      reply.header('X-Robots-Tag', 'noindex, nofollow');
    }
    for (const [name, value] of Object.entries(securityHeaders)) {
      if (name === 'Content-Security-Policy' && reply.hasHeader(name)) continue;
      reply.header(name, value);
    }
    return payload;
  });
  app.addContentTypeParser(
    ['text/xml', 'application/xml', 'text/x-opml'],
    { parseAs: 'string' },
    (_request, body, done) => done(null, body),
  );
  const database = options.database ?? openDatabase();
  const filename =
    database.sqlite.name === ':memory:'
      ? ':memory:'
      : database.sqlite.name
        ? path.resolve(database.sqlite.name)
        : '';
  let runtime: NodeRuntime;
  let switching = false;
  let recoveryOnly = false;
  let transitionNeedsRestart = false;
  const retired = new Set<Promise<void>>();
  const runtimeOptions = {
    ...options,
    publicUrl,
    outboundMail,
    log: app.log,
    webmcp: options.webmcp ?? process.env.BREW_WEBMCP === '1',
  };
  let archives: NodeArchiveOwner | undefined;
  if (filename && filename !== ':memory:')
    archives = new NodeArchiveOwner(
      filename,
      async (apply, activated) => {
        if (switching) throw new ArchiveError(409, 'Another library transfer is still finishing.');
        switching = true;
        const previous = runtime;
        let receipt: ArchiveReceipt | undefined;
        try {
          await previous.pause();
          receipt = apply();
          const nextDatabase = openDatabase(filename);
          let next: NodeRuntime;
          try {
            next = createNodeRuntime(nextDatabase, { ...runtimeOptions, archives });
          } catch (error) {
            nextDatabase.close();
            throw error;
          }
          runtime = next;
          next.startAfterUndoWindow();
          activated?.();
          recoveryOnly = false;
          transitionNeedsRestart = false;
          return receipt;
        } catch (error) {
          if (!receipt) {
            if (!recoveryOnly) await previous.start();
            throw error;
          }
          // The transaction is already durable. Keep owner recovery routes available even if
          // a new runtime cannot be created; never report that the old library was retained.
          recoveryOnly = runtime === previous;
          transitionNeedsRestart = true;
          try {
            activated?.();
          } catch (activationError) {
            app.log.error(activationError);
          }
          app.log.error(error);
          return { ...receipt, restartRequired: true };
        } finally {
          switching = false;
          if (runtime !== previous) {
            const closing = previous.close(true);
            retired.add(closing);
            void closing
              .catch((error) => app.log.error(error))
              .finally(() => retired.delete(closing));
          }
        }
      },
      () => options.clock?.now().getTime() ?? Date.now(),
      archiveMaxUploadBytes,
      () => transitionNeedsRestart,
    );
  const initialize = () => createNodeRuntime(database, { ...runtimeOptions, archives });
  runtime = archives
    ? database.sqlite.transaction(() => {
        const journal = new ArchiveJournal(
          nativeArchiveSql(database.sqlite),
          () => options.clock?.now().getTime() ?? Date.now(),
          () => randomBytes(16).toString('hex'),
        );
        const receipt = journal.recent();
        const next = initialize();
        // Reconcile host activation only when every personal row and sequence
        // still matched the saved import before startup.
        if (receipt?.status === 'complete' && receipt.canUndo) journal.activated(receipt.id);
        return next;
      })()
    : initialize();
  app.decorate('brewServices', { getter: () => runtime.services });
  mountApi(
    app,
    () =>
      switching
        ? unavailableApi('Brew is finishing a library transfer. Retry shortly.')
        : recoveryOnly
          ? recoveryApi(runtime.api)
          : runtime.api,
    archives ? { maxUploadBytes: archives.maxUploadBytes, publicUrl } : undefined,
  );
  await runtime.start();
  app.addHook('preClose', () => runtime.stopStreams());
  app.addHook('onClose', async () => {
    await runtime.close(recoveryOnly);
    await Promise.allSettled(retired);
    smtp?.close();
  });

  if (options.serveWeb) {
    await app.register(fastifyStatic, { root: webDirectory, wildcard: false });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  }
  return app;
}
