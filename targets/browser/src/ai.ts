import type { AIPort, AIRequest, AIResult } from '../../../packages/core/src/types/ai.js';
import { AIError } from '../../../packages/core/src/types/ai.js';
import { aiInput, aiOperation, aiText } from '../../../packages/core/src/ai-provider.js';

export type ModelAvailability = 'unavailable' | 'downloadable' | 'downloading' | 'available';
export interface ChromeModelSession {
  prompt(input: string, options: { signal: AbortSignal }): Promise<string>;
  destroy(): void;
}
export interface ChromeLanguageModel {
  availability(): Promise<ModelAvailability>;
  create(options: {
    initialPrompts: Array<{ role: 'system'; content: string }>;
    samplingMode: 'most-predictable';
    signal: AbortSignal;
    monitor?: (monitor: EventTarget) => void;
  }): Promise<ChromeModelSession>;
}
/** The page owns this port; create/download requires an explicit owner gesture. */
export class ChromeAIPort implements AIPort {
  readonly provider = 'chrome-builtin' as const;
  readonly model = 'Chrome built-in';
  constructor(private readonly languageModel: ChromeLanguageModel) {}
  availability() {
    return this.languageModel.availability();
  }
  async generate(request: AIRequest): Promise<AIResult> {
    aiInput(request);
    return aiOperation(request, async (signal) => {
      if ((await this.availability()) !== 'available')
        throw new AIError(
          'unavailable',
          'Download the browser model from its setup control before generating Briefs.',
        );
      if (signal.aborted) throw new AIError('aborted', 'Model request cancelled.');
      const session = await this.languageModel.create({
        initialPrompts: [{ role: 'system', content: request.instructions }],
        samplingMode: 'most-predictable',
        signal,
      });
      try {
        if (signal.aborted) throw new AIError('aborted', 'Model request cancelled.');
        return {
          text: aiText(await session.prompt(request.input, { signal })),
          provider: this.provider,
          model: this.model,
        };
      } finally {
        session.destroy();
      }
    });
  }
  /** No article input is supplied while preparing the on-device model. */
  async prepare(signal: AbortSignal, onProgress: (fraction: number) => void) {
    if (signal.aborted) throw new AIError('aborted', 'Model setup cancelled.');
    let session: ChromeModelSession | undefined;
    try {
      session = await this.languageModel.create({
        initialPrompts: [],
        samplingMode: 'most-predictable',
        signal,
        monitor: (monitor) =>
          monitor.addEventListener('downloadprogress', (event) => {
            const loaded = (event as Event & { loaded?: number }).loaded;
            if (typeof loaded === 'number' && Number.isFinite(loaded))
              onProgress(Math.max(0, Math.min(1, loaded)));
          }),
      });
    } finally {
      session?.destroy();
    }
  }
}
