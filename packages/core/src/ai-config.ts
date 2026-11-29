import type { AIPort, AIProvider, AIStatus } from './types/ai.js';
import { AIError } from './types/ai.js';
import { HttpAIPort } from './ai-provider.js';

export interface AIEnvironment {
  BREW_AI_ENABLED?: string;
  BREW_AI_PROVIDER?: string;
  BREW_AI_MODEL?: string;
  BREW_AI_ENDPOINT?: string;
  BREW_AI_API_KEY?: string;
}
export interface AIConfiguration {
  status: AIStatus;
  port: AIPort;
  readStatus?(): Promise<AIStatus>;
  configure?(value: unknown): Promise<AIStatus>;
}
/** Host credentials stay outside capability replies and portable libraries. */
export function configureAI(
  env: AIEnvironment,
  available: AIProvider[],
  fetcher: typeof fetch = globalThis.fetch,
  special?: (provider: AIProvider, model: string) => AIPort,
): AIConfiguration {
  const disabled: AIPort = {
    provider: 'byo',
    model: '',
    generate: async () => {
      throw new AIError(
        'disabled',
        'Briefs are off. Choose and enable a model in Where Brew runs.',
      );
    },
  };
  const provider = available.find((value) => value === env.BREW_AI_PROVIDER);
  if (env.BREW_AI_ENABLED !== '1')
    return {
      status: { available: [...available], configured: false, enabled: false, state: 'off' },
      port: disabled,
    };
  if (!provider || !env.BREW_AI_MODEL)
    return {
      status: {
        available: [...available],
        configured: false,
        enabled: true,
        state: 'needs-setup',
        message: 'Choose an available provider and model.',
      },
      port: disabled,
    };
  try {
    const port =
      provider === 'byo' || provider === 'ollama'
        ? new HttpAIPort(
            provider,
            {
              model: env.BREW_AI_MODEL,
              endpoint:
                env.BREW_AI_ENDPOINT ?? (provider === 'ollama' ? 'http://127.0.0.1:11434' : ''),
              apiKey: env.BREW_AI_API_KEY,
            },
            fetcher,
          )
        : special?.(provider, env.BREW_AI_MODEL);
    if (!port) throw new AIError('unavailable', 'Connect this model on the current instance.');
    return {
      port,
      status: {
        available: [...available],
        configured: true,
        enabled: true,
        state: 'ready',
        provider: port.provider,
        model: port.model,
      },
    };
  } catch (error) {
    return {
      port: disabled,
      status: {
        available: [...available],
        configured: false,
        enabled: true,
        state: 'needs-setup',
        message: error instanceof AIError ? error.message : 'Check the model configuration.',
      },
    };
  }
}
