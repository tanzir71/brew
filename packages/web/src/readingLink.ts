import { outputUrl } from '../../core/src/brew-output-content';

/** Restored metadata is untrusted too; never send an active or local-file URL to a browser. */
export const readingLink = (value: string | null | undefined): string | undefined =>
  value?.trim() ? (outputUrl(value) ?? undefined) : undefined;
