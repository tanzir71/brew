import type { Context } from 'hono';
import { ArchiveError } from '../../../core/src/archive.js';
function decode(bytes: Uint8Array): Record<string, unknown> {
  if (bytes.length > 600 * 1024)
    throw new ArchiveError(413, 'This archive part is too large. Upload bounded archive pieces.');
  if (!bytes.length) return {};
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ArchiveError(400, 'Use valid archive transfer data.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ArchiveError(400, 'Use valid archive transfer data.');
  return value as Record<string, unknown>;
}
/** Hex envelopes contain at most 256 KiB of original bytes and bounded metadata. */
export async function archiveInput(c: Context): Promise<Record<string, unknown>> {
  const reader = c.req.raw.body?.getReader();
  // Firefox's synthetic Request retains bytes through arrayBuffer() without exposing body.
  // In that in-process path the bridge has already materialized the input; retain the same bound.
  if (!reader) return decode(new Uint8Array(await c.req.raw.arrayBuffer()));
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 600 * 1024) {
      await reader.cancel();
      throw new ArchiveError(413, 'This archive part is too large. Upload bounded archive pieces.');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return decode(bytes);
}
