import type { AIPort, AIRequest, AIResult } from '../../../packages/core/src/types/ai.js';
import { AIError } from '../../../packages/core/src/types/ai.js';
import { aiInput, aiModel, aiOperation, aiText } from '../../../packages/core/src/ai-provider.js';

export interface WorkersAIBinding {
  run(
    model: string,
    input: {
      messages: Array<{ role: string; content: string }>;
      stream: false;
      temperature: number;
      max_tokens: number;
    },
  ): Promise<unknown>;
}
export class WorkersAIPort implements AIPort {
  readonly provider = 'workers-ai' as const;
  readonly model: string;
  constructor(
    private readonly binding: WorkersAIBinding,
    model: string,
  ) {
    this.model = aiModel(model);
  }
  async generate(request: AIRequest): Promise<AIResult> {
    const maxTokens = aiInput(request);
    return aiOperation(request, async (signal) => {
      const value = await this.binding.run(this.model, {
        messages: [
          { role: 'system', content: request.instructions },
          { role: 'user', content: request.input },
        ],
        stream: false,
        temperature: 0,
        max_tokens: maxTokens,
      });
      if (signal.aborted) throw new AIError('aborted', 'Model request cancelled.');
      return {
        text: aiText(
          value && typeof value === 'object' && 'response' in value ? value.response : undefined,
        ),
        model: this.model,
        provider: this.provider,
      };
    });
  }
}
