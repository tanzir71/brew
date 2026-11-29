import type { AIConfiguration } from './ai-config.js';
import { AIError } from './types/ai.js';
import type { AsyncBrewStoragePort, BrewCandidate, ClockPort } from './ports.js';
import type { BrewSnapshotSection } from './types/brew.js';
import type { BriefCacheRow, BrewBrief } from './types/brief.js';
import {
  BRIEF_INSTRUCTIONS,
  briefCache,
  briefId,
  briefInput,
  makeBrief,
  readBriefResponse,
  restoreBrief,
} from './briefs.js';

export type BriefInferenceGuard = (id: string) => Promise<'start' | 'interrupted' | 'wait'>;

/** Previews can read a verified cache. Only explicit generation performs inference. */
export class BriefService {
  private readonly resolved = new Map<string, BriefCacheRow>();
  constructor(
    private readonly storage: Pick<AsyncBrewStoragePort, 'briefs'>,
    private readonly clock: ClockPort,
    private readonly ai?: AIConfiguration,
    private readonly beforeGenerate?: BriefInferenceGuard,
    completed: readonly BrewBrief[] = [],
  ) {
    for (const brief of completed) this.resolved.set(brief.id, briefCache(brief));
  }
  async resolve(
    section: BrewSnapshotSection,
    rows: readonly BrewCandidate[],
    generate = false,
  ): Promise<BrewSnapshotSection> {
    if (section.depth !== 'brief') return section;
    const status = (await this.ai?.readStatus?.()) ?? this.ai?.status;
    if (!this.ai || !status?.configured)
      return {
        ...section,
        briefStatus: {
          state: 'needs-model',
          message: status?.message ?? 'Brief needs a configured AI provider.',
        },
      };
    if (!rows.length) return section;
    const selected = {
      provider: this.ai.port.provider,
      model: this.ai.port.model,
      cacheIdentity: this.ai.port.cacheIdentity,
    };
    const request = briefInput(section.title, rows);
    const id = await briefId(
      selected,
      request.input,
      rows.map((row) => row.id),
    );
    const cached =
      this.resolved.get(id) ?? (await this.storage.briefs?.([id]))?.find((row) => row.id === id);
    if (cached) {
      try {
        const brief = restoreBrief(cached, id, selected, rows);
        this.resolved.set(id, cached);
        return { ...section, brief };
      } catch {
        /* An invalid cache is never displayed or repaired by a preview. */
      }
    }
    if (!generate)
      return {
        ...section,
        briefStatus: {
          state: 'pending',
          message:
            'Make an issue to generate this Brief. Previewing does not send stories to the model.',
        },
      };
    const admission = (await this.beforeGenerate?.(id)) ?? 'start';
    if (admission !== 'start')
      return {
        ...section,
        briefStatus:
          admission === 'wait'
            ? { state: 'pending', message: 'Waiting for the model connection.' }
            : {
                state: 'failed',
                message: 'A previous model request did not finish. Make a new issue to try again.',
              },
      };
    try {
      const result = await this.ai.port.generate({
        instructions: BRIEF_INSTRUCTIONS,
        input: request.input,
        maxTokens: 2048,
      });
      if (
        result.provider !== selected.provider ||
        result.model !== selected.model ||
        this.ai.port.cacheIdentity !== selected.cacheIdentity
      )
        throw new AIError(
          'aborted',
          'The model connection changed. Generate the issue again with the current model.',
        );
      const brief = makeBrief(
        id,
        selected,
        rows,
        readBriefResponse(result.text, rows),
        this.clock.now().toISOString(),
      );
      this.resolved.set(id, briefCache(brief));
      return { ...section, brief };
    } catch (error) {
      if (!this.beforeGenerate || (error instanceof AIError && error.code === 'aborted'))
        throw error;
      return {
        ...section,
        briefStatus: {
          state: 'failed',
          message:
            error instanceof AIError
              ? error.message
              : 'The model did not return a usable Brief. Make a new issue to try again.',
        },
      };
    }
  }
}
