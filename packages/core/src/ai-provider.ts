import { AIError, type AIPort, type AIRequest, type AIResult } from './types/ai.js';

export const AI_REQUEST_BYTES = 131072;
export const AI_RESPONSE_BYTES = 262144;
export const AI_TIMEOUT_MS = 30000;
function hasControls(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}
export function aiModel(value: string): string {
  if (!value || value.length > 200 || /\s/.test(value) || hasControls(value))
    throw new AIError('configuration', 'Choose a model identifier without whitespace.');
  return value;
}
export function aiInput(request: AIRequest) {
  if (
    !request ||
    typeof request.instructions !== 'string' ||
    typeof request.input !== 'string' ||
    !request.instructions.trim() ||
    !request.input.trim() ||
    request.instructions.length + request.input.length > AI_REQUEST_BYTES ||
    new TextEncoder().encode(request.instructions + request.input).byteLength > AI_REQUEST_BYTES
  )
    throw new AIError('request', 'Choose nonempty model input within the request limit.');
  const maxTokens = request.maxTokens ?? 1024;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096)
    throw new AIError('request', 'Choose an output limit between 1 and 4096 tokens.');
  if (request.signal?.aborted) throw new AIError('aborted', 'Model request cancelled.');
  return maxTokens;
}
export function aiText(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > AI_RESPONSE_BYTES ||
    !value.trim() ||
    new TextEncoder().encode(value).byteLength > AI_RESPONSE_BYTES
  )
    throw new AIError('response', 'The model returned an empty or oversized response.');
  return value.trim();
}
export function aiEndpoint(value: string, path: string, localServer = false): string {
  if (!value || value.length > 4096 || /\s/.test(value) || hasControls(value))
    throw new AIError('configuration', 'Choose a model server URL within 4096 characters.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AIError('configuration', 'Choose an absolute model server URL.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && (loopback || localServer))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new AIError(
      'configuration',
      'Use HTTPS or localhost for the model server, without credentials, query or fragment.',
    );
  return url.href.replace(/\/+$/, '') + path;
}
/** Deadline and cancellation also cover non-cooperative fetchers and stalled bodies. */
export async function aiOperation<T>(
  request: AIRequest,
  work: (signal: AbortSignal) => Promise<T>,
  timeout = AI_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        if (controller.signal.aborted || request.signal?.aborted)
          throw new AIError('aborted', 'Model request cancelled.');
        return work(controller.signal);
      }),
      new Promise<never>((_, reject) => {
        cancel = () => {
          controller.abort();
          reject(new AIError('aborted', 'Model request cancelled.'));
        };
        request.signal?.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new AIError(
              'request',
              'The model did not respond in time. Retry when it is available.',
            ),
          );
        }, timeout);
      }),
    ]);
  } catch (error) {
    if (error instanceof AIError) throw error;
    throw new AIError(
      'request',
      'Could not reach the configured model. Check its connection and credentials.',
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (cancel) request.signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
}
export async function aiJson(
  response: Response,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (signal.aborted) {
    await response.body?.cancel().catch(() => {});
    throw new AIError('aborted', 'Model request cancelled.');
  }
  if (
    !response.ok ||
    response.redirected ||
    Number(response.headers.get('content-length')) > AI_RESPONSE_BYTES
  ) {
    await response.body?.cancel().catch(() => {});
    throw new AIError(
      'response',
      'The model rejected the request or returned an oversized response. Check its setup.',
    );
  }
  const reader = response.body?.getReader();
  if (!reader) throw new AIError('response', 'The model returned no response.');
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    let size = 0,
      text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (;;) {
      const chunk = await reader.read();
      if (signal.aborted) throw new AIError('aborted', 'Model request cancelled.');
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > AI_RESPONSE_BYTES)
        throw new AIError('response', 'The model response exceeded the limit.');
      text += decoder.decode(chunk.value, { stream: true });
    }
    const value: unknown = JSON.parse(text + decoder.decode());
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid JSON');
    return value as Record<string, unknown>;
  } finally {
    signal.removeEventListener('abort', cancel);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export class HttpAIPort implements AIPort {
  readonly model: string;
  private readonly endpoint: string;
  constructor(
    readonly provider: 'byo' | 'ollama',
    config: { endpoint: string; model: string; apiKey?: string },
    private readonly fetcher: typeof fetch = globalThis.fetch,
    private readonly timeout = AI_TIMEOUT_MS,
  ) {
    this.model = aiModel(config.model);
    this.endpoint = aiEndpoint(
      config.endpoint,
      provider === 'byo' ? '/chat/completions' : '/api/chat',
      provider === 'ollama',
    );
    if (
      config.apiKey &&
      (config.apiKey.length > 8192 || /\s/.test(config.apiKey) || hasControls(config.apiKey))
    )
      throw new AIError('configuration', 'Choose a valid model API key.');
    this.key = config.apiKey;
  }
  private readonly key?: string;
  get cacheIdentity() {
    return this.endpoint;
  }
  async generate(request: AIRequest): Promise<AIResult> {
    const maxTokens = aiInput(request);
    return aiOperation(
      request,
      async (signal) => {
        const messages = [
          { role: 'system', content: request.instructions },
          { role: 'user', content: request.input },
        ];
        const upstream = this.fetcher;
        const response = await upstream(this.endpoint, {
          method: 'POST',
          credentials: 'omit',
          redirect: 'manual',
          signal,
          headers: {
            'Content-Type': 'application/json',
            ...(this.key ? { Authorization: `Bearer ${this.key}` } : {}),
          },
          body: JSON.stringify(
            this.provider === 'byo'
              ? {
                  model: this.model,
                  messages,
                  stream: false,
                  store: false,
                  max_completion_tokens: maxTokens,
                }
              : {
                  model: this.model,
                  messages,
                  stream: false,
                  think: false,
                  options: { temperature: 0, num_predict: maxTokens },
                },
          ),
        });
        const value = await aiJson(response, signal);
        let text: unknown;
        if (this.provider === 'byo') {
          const choices = value.choices as
            Array<{ message?: { content?: unknown }; finish_reason?: unknown }> | undefined;
          if (
            !Array.isArray(choices) ||
            choices.length !== 1 ||
            choices[0]?.finish_reason !== 'stop'
          )
            throw new AIError('response', 'The model did not finish a complete text response.');
          text = choices[0]?.message?.content;
        } else {
          if (
            value.done !== true ||
            (value.done_reason !== undefined && value.done_reason !== 'stop')
          )
            throw new AIError('response', 'The model did not finish a complete text response.');
          text = (value.message as { content?: unknown } | undefined)?.content;
        }
        return { text: aiText(text), provider: this.provider, model: this.model };
      },
      this.timeout,
    );
  }
}
