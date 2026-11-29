import { wireError, fromWire } from './errors.js';
import { BrowserDatabase } from './index.js';
import type { OpenOptions } from './protocol.js';
import type { FetchCycle, RelayStatus } from './fetching.js';
import type { RelayConfig } from './relay.js';
import type { LibraryOperation, LibraryReply, WorkerRequest } from './library-protocol.js';
import type { NotificationPort } from '../../../packages/core/src/ports.js';
import type { BrowserHttpResponse } from './api.js';
import { createApiBase } from '../../../packages/api/src/api-base.js';
import { registerArchiveRoutes } from '../../../packages/api/src/routes/archives.js';
import { registerLibraryEpoch } from '../../../packages/api/src/library-epoch.js';
import type { ArchiveReceipt } from '../../../packages/core/src/archive.js';
import { BrowserArchiveOwner } from './archive-owner.js';
import { localHttpRequest } from './http-request.js';
import { BrowserAIController } from './ai-controller.js';
import { BrowserSqlStorage } from './sql-storage.js';
import type { ChromeLanguageModel } from './ai.js';

export interface BrowserLibraryOptions extends OpenOptions {
  assetBase?: string;
  webmcp?: boolean;
  timezone?: string;
  notifications?: NotificationPort;
  onCycle?(result: FetchCycle): void;
  onError?(message: string): void;
}
export class BrowserLibrary {
  private worker = new Worker(new URL('./library.worker.ts', import.meta.url), { type: 'module' });
  private pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  private nextId = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private due: Promise<FetchCycle> | undefined;
  private closing: Promise<void> | undefined;
  private changing = false;
  private transfer: Promise<ArchiveReceipt> | undefined;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private archiveApp: ReturnType<typeof createApiBase>;
  private dead = false;
  private ai?: BrowserAIController;
  private wake = () => {
    if (document.visibilityState !== 'hidden') this.background();
  };
  private constructor(
    private currentStorage: BrowserDatabase,
    private options: BrowserLibraryOptions,
  ) {
    this.archiveApp = createApiBase();
    const archiveScope = () => this.storage.archiveScope;
    registerLibraryEpoch(this.archiveApp, {
      get libraryEpoch() {
        return archiveScope().epoch;
      },
      get requireLibraryEpoch() {
        return archiveScope().requireLibraryEpoch;
      },
    });
    registerArchiveRoutes(this.archiveApp, {
      outputBaseUrl: window.location.origin,
      archives: new BrowserArchiveOwner(
        () => this.storage,
        (work) => this.transition(work),
        () => this.dead,
      ),
    });
    this.bindWorker();
  }
  get storage() {
    return this.currentStorage;
  }
  private bindWorker() {
    const storage = this.storage,
      options = this.options,
      worker = this.worker;
    worker.onmessage = async ({ data }: MessageEvent<LibraryReply | WorkerRequest>) => {
      if ('kind' in data) {
        try {
          if (data.kind === 'ai' && (worker !== this.worker || this.changing || this.dead))
            throw new Error('The model connection was retired.');
          if (data.kind === 'notify' && !options.notifications)
            throw new Error('Enable browser notifications before using a notify rule.');
          const value =
            data.kind === 'sql'
              ? await storage.execute(data.queries)
              : data.kind === 'ai'
                ? await this.ai!.run(data.operation)
                : await options.notifications?.notify(data.article);
          worker.postMessage({ kind: 'reply', id: data.id, ok: true, value });
        } catch (error) {
          worker.postMessage({
            kind: 'reply',
            id: data.id,
            ok: false,
            error: wireError(error),
          });
        }
      } else {
        if (worker !== this.worker) return;
        const pending = this.pending.get(data.id);
        this.pending.delete(data.id);
        if (data.ok) pending?.resolve(data.value);
        else pending?.reject(fromWire(data.error));
      }
    };
    worker.onerror = () => {
      if (worker === this.worker) this.fail(new Error('Browser fetching worker failed.'));
    };
    worker.onmessageerror = () => {
      if (worker === this.worker)
        this.fail(new Error('Browser fetching returned an unreadable message.'));
    };
  }
  static async open(options: BrowserLibraryOptions = {}) {
    const storage = await BrowserDatabase.open({
      name: options.name,
      persistence: options.persistence,
    });
    let library: BrowserLibrary | undefined;
    try {
      library = new BrowserLibrary(storage, options);
      await library.initializeRuntime();
      return library;
    } catch (error) {
      library?.fail(new Error('Browser library could not open.'));
      await storage.close();
      throw error;
    }
  }
  private async initializeRuntime() {
    this.ai = new BrowserAIController(
      new BrowserSqlStorage((queries) => this.storage.execute(queries)),
      (globalThis as typeof globalThis & { LanguageModel?: ChromeLanguageModel }).LanguageModel,
    );
    const ai = await this.ai.initialize();
    await this.request<RelayStatus>({
      kind: 'initialize',
      options: {
        origin: window.location.origin,
        assetBase: this.options.assetBase ?? new URL('./', window.location.href).href,
        timezone: this.options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        webmcp: this.options.webmcp === true,
        ai,
        libraryEpoch: this.storage.archiveScope.epoch,
        requireLibraryEpoch: this.storage.archiveScope.requireLibraryEpoch,
      },
    });
    this.timer = setInterval(() => this.background(), 60_000);
    window.addEventListener('online', this.wake);
    window.addEventListener('pageshow', this.wake);
    document.addEventListener('visibilitychange', this.wake);
    this.background();
  }
  private request<T>(operation: LibraryOperation): Promise<T> {
    if (this.dead) return Promise.reject(new Error('Browser library is closed.'));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.worker.postMessage({ id, operation });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  private background() {
    if (this.closing || this.changing || this.dead) return;
    const remaining = Math.min(30_000, this.storage.archiveScope.undoUntil - Date.now());
    if (remaining > 0) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = setTimeout(() => this.background(), remaining);
      return;
    }
    void this.refreshDue().catch((error) =>
      this.options.onError?.(error instanceof Error ? error.message : 'Browser fetching failed.'),
    );
  }
  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (this.closing) throw new Error('Browser library is closed.');
    const request =
      input instanceof Request
        ? new Request(input, init)
        : new Request(new URL(String(input), window.location.origin), init);
    if (request.signal.aborted) throw request.signal.reason;
    const url = new URL(request.url);
    if (url.origin !== window.location.origin) throw new Error('Use the local library API.');
    const headers = new Headers(request.headers);
    for (const [name, value] of new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    ))
      headers.set(name, value);
    if (!['GET', 'HEAD'].includes(request.method) && !headers.has('Origin'))
      headers.set('Origin', window.location.origin);
    // Transfers cannot execute inside the worker whose in-flight requests must drain.
    if (url.pathname.startsWith('/api/archive/'))
      return this.archiveApp.fetch(localHttpRequest(request, headers));
    if (this.changing || this.dead)
      return Response.json(
        { error: 'Brew is reopening the library. Use library transfer recovery or reload.' },
        { status: 503, headers: { 'Retry-After': '1', 'Cache-Control': 'no-store' } },
      );
    const body = ['GET', 'HEAD'].includes(request.method)
      ? undefined
      : new Uint8Array(await request.arrayBuffer());
    if (this.closing) throw new Error('Browser library is closed.');
    const pending = this.request<BrowserHttpResponse>({
      kind: 'http',
      request: {
        url: request.url,
        method: request.method,
        headers: [...headers],
        body,
      },
    });
    const result = await new Promise<BrowserHttpResponse>((resolve, reject) => {
      const abort = () => {
        request.signal.removeEventListener('abort', abort);
        reject(request.signal.reason);
      };
      request.signal.addEventListener('abort', abort, { once: true });
      if (request.signal.aborted) abort();
      pending.then(
        (value) => {
          request.signal.removeEventListener('abort', abort);
          resolve(value);
        },
        (error) => {
          request.signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
    });
    return new Response(
      request.method === 'HEAD' || [204, 205, 304].includes(result.status)
        ? null
        : (result.body as BodyInit),
      result,
    );
  }
  refreshDue(): Promise<FetchCycle> {
    if (this.closing || this.changing || this.dead)
      return Promise.reject(new Error('Browser library is closed.'));
    if (!this.due)
      this.due = this.cycle().finally(() => {
        this.due = undefined;
      });
    return this.due;
  }
  private async cycle(feedId?: number) {
    const result = await this.request<FetchCycle>({ kind: 'refresh', feedId });
    this.options.onCycle?.(result);
    return result;
  }
  refreshFeed(feedId: number) {
    if (this.closing || this.changing || this.dead)
      return Promise.reject(new Error('Browser library is closed.'));
    if (!Number.isSafeInteger(feedId) || feedId <= 0)
      return Promise.reject(new TypeError('Use a positive feed ID.'));
    return this.cycle(feedId);
  }
  prepareAI(signal: AbortSignal, progress: (fraction: number) => void) {
    if (this.closing || this.changing || this.dead || !this.ai)
      return Promise.reject(new Error('The model connection is closed.'));
    return this.ai.prepare(signal, progress);
  }
  async configureRelay(config: RelayConfig | null) {
    if (this.closing || this.changing || this.dead) throw new Error('Browser library is closed.');
    this.worker.postMessage({ kind: 'abort' });
    return this.request<RelayStatus>({ kind: 'configure', config });
  }
  close() {
    return (this.closing ??= (async () => {
      await this.transfer?.catch(() => undefined);
      try {
        await this.stopRuntime();
      } finally {
        await this.storage.close();
      }
    })());
  }
  private async stopRuntime() {
    if (this.dead) return;
    this.ai?.close();
    this.worker.postMessage({ kind: 'halt' });
    try {
      await this.request({ kind: 'close' });
    } finally {
      this.fail(new Error('Browser library services were retired.'));
    }
  }
  private transition(work: () => Promise<ArchiveReceipt>) {
    const pending = this.replaceRuntime(work);
    this.transfer = pending;
    const clear = () => {
      if (this.transfer === pending) this.transfer = undefined;
    };
    void pending.then(clear, clear);
    return pending;
  }
  private async replaceRuntime(work: () => Promise<ArchiveReceipt>) {
    this.changing = true;
    let receipt: ArchiveReceipt | undefined;
    let failure: unknown;
    try {
      await this.stopRuntime();
      receipt = await work();
    } catch (error) {
      failure = error;
    }
    try {
      this.currentStorage = await this.storage.renewArchiveScope();
      this.worker = new Worker(new URL('./library.worker.ts', import.meta.url), { type: 'module' });
      this.dead = false;
      this.bindWorker();
      await this.initializeRuntime();
    } catch (error) {
      this.fail(
        new Error('The saved library could not reopen. Use transfer recovery or reload Brew.'),
      );
      this.options.onError?.(
        error instanceof Error ? error.message : 'The saved library could not reopen.',
      );
      if (receipt) return { ...receipt, restartRequired: true };
      throw failure ?? error;
    } finally {
      this.changing = false;
      this.background();
    }
    if (failure) throw failure;
    return receipt!;
  }
  private fail(error: Error) {
    this.ai?.close();
    this.dead = true;
    this.worker.terminate();
    clearInterval(this.timer);
    clearTimeout(this.resumeTimer);
    window.removeEventListener('online', this.wake);
    window.removeEventListener('pageshow', this.wake);
    document.removeEventListener('visibilitychange', this.wake);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
export const openBrowserLibrary = (options: BrowserLibraryOptions = {}) =>
  BrowserLibrary.open(options);
