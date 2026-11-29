export type AIProvider = 'byo' | 'ollama' | 'workers-ai' | 'chrome-builtin';
export interface AIRequest {
  instructions: string;
  input: string;
  maxTokens?: number;
  signal?: AbortSignal;
}
export interface AIResult {
  text: string;
  provider: AIProvider;
  model: string;
}
/** A provider performs one isolated request, with no conversation or telemetry. */
export interface AIPort {
  readonly provider: AIProvider;
  readonly model: string;
  /** Non-secret destination identity used to keep cached responses on the chosen provider. */
  readonly cacheIdentity?: string;
  generate(request: AIRequest): Promise<AIResult>;
}
export interface AIStatus {
  available: AIProvider[];
  configured: boolean;
  enabled?: boolean;
  state: 'off' | 'ready' | 'needs-setup';
  provider?: AIProvider;
  model?: string;
  message?: string;
  manage?: boolean;
  nativeDownload?: boolean;
  endpoint?: string;
  hasKey?: boolean;
}
export class AIError extends Error {
  constructor(
    readonly code:
      'disabled' | 'configuration' | 'request' | 'response' | 'unavailable' | 'aborted',
    message: string,
  ) {
    super(message);
    this.name = 'AIError';
  }
}
