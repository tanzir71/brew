import type { AIProvider } from './ai.js';

export interface BriefSentence {
  text: string;
  citations: number[];
}
export interface BriefCitation {
  number: number;
  articleId: number;
}
export interface BrewBrief {
  version: 1;
  id: string;
  provider: AIProvider;
  model: string;
  createdAt: string;
  /** Every supplied source, including sources not cited in the finished paragraph. */
  sourceIds: number[];
  clusters: number[][];
  sentences: BriefSentence[];
  citations: BriefCitation[];
  contentMd: string;
}
export interface BriefCacheRow {
  id: string;
  provider: AIProvider;
  model: string;
  contentMd: string;
  citationsJson: string;
  createdAt: number;
}
