import type { BrewSnapshot } from '../../../packages/core/src/types/brew.js';

export class PublishError extends Error {}
export interface PublishedBrew {
  id: number;
  slug: string;
  name: string;
  updatedAt: string;
  issues: Array<{ snapshot: BrewSnapshot; privateSections: number }>;
}
export interface PublishOptions {
  database: string;
  output: string;
  baseUrl: string;
  title?: string;
  description?: string;
  schedule?: string;
  brewId?: number;
  privateSections?: ReadonlySet<string>;
  builtAt?: string;
}
export function publicBase(value: string) {
  try {
    const url = new URL(value);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /%(?:2f|5c)/i.test(url.pathname)
    )
      throw new Error();
    url.pathname = url.pathname.replace(/\/+$/, '') + '/';
    return url;
  } catch {
    throw new PublishError(
      'Use an HTTP(S) public base URL without credentials, query or fragment.',
    );
  }
}
export const slugFor = (name: string, id: number) =>
  name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/, 'brew-$&') || `brew-${id}`;
