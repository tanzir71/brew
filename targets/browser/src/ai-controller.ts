import type { AIRequest, AIStatus } from '../../../packages/core/src/types/ai.js';
import { AIError } from '../../../packages/core/src/types/ai.js';
import { HttpAIPort, aiOperation } from '../../../packages/core/src/ai-provider.js';
import { libraryRevision } from '../../../packages/db/src/async-storage.js';
import { BrowserSqlStorage } from './sql-storage.js';
import { ChromeAIPort, type ChromeLanguageModel } from './ai.js';

const key = 'ai_provider_settings';
type Settings = {
  enabled: boolean;
  provider: 'byo' | 'chrome-builtin';
  model: string;
  endpoint: string;
  apiKey: string;
};
export type AIHostOperation =
  | { kind: 'status' }
  | { kind: 'configure'; value: unknown }
  | { kind: 'generate'; request: Omit<AIRequest, 'signal'> };
/** Only the owning page can use the native model. Keys never enter capability replies. */
export class BrowserAIController {
  private lifetime = new AbortController();
  private generation = new AbortController();
  private saved: Settings | undefined;
  private invalid = false;
  private queue = Promise.resolve();
  readonly chrome?: ChromeAIPort;
  constructor(
    private readonly storage: BrowserSqlStorage,
    languageModel?: ChromeLanguageModel,
    private readonly fetcher: typeof fetch = globalThis.fetch,
  ) {
    if (
      languageModel &&
      typeof languageModel.availability === 'function' &&
      typeof languageModel.create === 'function'
    )
      this.chrome = new ChromeAIPort(languageModel);
  }
  async initialize() {
    const row = await this.storage.first<{ value: string }>(
      'SELECT value FROM settings WHERE key=?',
      [key],
    );
    if (row) {
      try {
        this.saved = this.validate(JSON.parse(row.value));
      } catch {
        this.invalid = true;
      }
    }
    return this.status();
  }
  private validate(value: unknown): Settings {
    if (
      !value ||
      typeof value !== 'object' ||
      !('enabled' in value) ||
      typeof value.enabled !== 'boolean' ||
      !('provider' in value) ||
      !['byo', 'chrome-builtin'].includes(String(value.provider))
    )
      throw new AIError('configuration', 'Choose a provider and whether Briefs are enabled.');
    const input = value as Record<string, unknown>;
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : '';
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey : '';
    if (input.provider === 'byo') new HttpAIPort('byo', { model, endpoint, apiKey }, this.fetcher);
    else if (!this.chrome)
      throw new AIError(
        'unavailable',
        'Use a browser that supports the built-in model, or choose your own provider.',
      );
    return {
      enabled: input.enabled as boolean,
      provider: input.provider as Settings['provider'],
      model: input.provider === 'byo' ? model : 'Chrome built-in',
      endpoint: input.provider === 'byo' ? endpoint : '',
      apiKey: input.provider === 'byo' ? apiKey : '',
    };
  }
  async status(): Promise<AIStatus> {
    const available: AIStatus['available'] = [
      'byo',
      ...(this.chrome ? ['chrome-builtin' as const] : []),
    ];
    const current = this.saved;
    const base: AIStatus = {
      available,
      configured: false,
      enabled: current?.enabled ?? false,
      state: this.invalid ? 'needs-setup' : 'off',
      manage: true,
      nativeDownload: !!this.chrome,
      ...(current
        ? {
            provider: current.provider,
            model: current.model,
            endpoint: current.endpoint,
            hasKey: !!current.apiKey,
          }
        : {}),
    };
    if (this.invalid)
      return {
        ...base,
        message: 'Saved model settings could not be read. Choose the connection again.',
      };
    if (!current?.enabled) return base;
    if (current.provider === 'chrome-builtin') {
      try {
        const availability = await aiOperation(
          { instructions: 'Check model availability.', input: 'No articles.' },
          () => this.chrome!.availability(),
          3000,
        );
        if (availability !== 'available')
          return {
            ...base,
            state: 'needs-setup',
            message:
              availability === 'unavailable'
                ? 'The built-in model is unavailable on this device. Choose another provider.'
                : 'Download the browser model before using Briefs.',
          };
      } catch {
        return {
          ...base,
          state: 'needs-setup',
          message:
            'Browser model availability could not be checked. Retry or choose another provider.',
        };
      }
    }
    if (this.lifetime.signal.aborted) return { ...base, configured: false, state: 'off' };
    return { ...base, state: 'ready', configured: true };
  }
  configure(value: unknown): Promise<AIStatus> {
    const work = this.queue.then(async () => {
      if (this.lifetime.signal.aborted)
        throw new AIError('aborted', 'The library connection was closed.');
      const input = value && typeof value === 'object' ? { ...value } : value;
      if (
        input &&
        typeof input === 'object' &&
        'provider' in input &&
        input.provider === 'byo' &&
        'endpoint' in input &&
        input.endpoint === this.saved?.endpoint &&
        !('apiKey' in input && input.apiKey)
      )
        Object.assign(input, { apiKey: this.saved?.apiKey ?? '' });
      const saved = this.validate(input);
      await this.storage.batch([
        this.storage.statement(
          'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
          [key, JSON.stringify(saved)],
        ),
        libraryRevision(this.storage),
      ]);
      this.generation.abort();
      this.generation = new AbortController();
      this.saved = saved;
      this.invalid = false;
      return this.status();
    });
    this.queue = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  async generate(request: Omit<AIRequest, 'signal'>) {
    const saved = this.saved,
      generation = this.generation;
    const status = await this.status();
    if (!status.configured || !saved)
      throw new AIError('disabled', 'Enable a configured model before generating Briefs.');
    if (saved !== this.saved || generation.signal.aborted || this.lifetime.signal.aborted)
      throw new AIError('aborted', 'The model connection changed. Retry with the current model.');
    const port =
      saved.provider === 'chrome-builtin'
        ? this.chrome!
        : new HttpAIPort('byo', saved, this.fetcher);
    return port.generate({
      ...request,
      signal: AbortSignal.any([this.lifetime.signal, generation.signal]),
    });
  }
  run(operation: AIHostOperation) {
    if (this.lifetime.signal.aborted)
      return Promise.reject(new AIError('aborted', 'The library connection was closed.'));
    switch (operation.kind) {
      case 'status':
        return this.status();
      case 'configure':
        return this.configure(operation.value);
      case 'generate':
        return this.generate(operation.request);
    }
  }
  prepare(signal: AbortSignal, progress: (fraction: number) => void) {
    if (!this.chrome)
      return Promise.reject(
        new AIError('unavailable', 'The built-in model is unavailable in this browser.'),
      );
    return this.chrome.prepare(AbortSignal.any([signal, this.lifetime.signal]), progress);
  }
  close() {
    this.generation.abort();
    this.lifetime.abort();
  }
}
