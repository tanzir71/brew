import type { AIProvider } from '@brew/core/types/ai';

export const providerNames: Record<AIProvider, string> = {
  byo: 'Your own provider',
  ollama: 'Ollama',
  'workers-ai': 'Workers AI',
  'chrome-builtin': 'Chrome built-in',
};
