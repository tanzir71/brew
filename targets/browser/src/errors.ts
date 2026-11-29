import { ArchiveError } from '../../../packages/core/src/archive.js';
import { AIError } from '../../../packages/core/src/types/ai.js';
export interface WireError {
  name: string;
  message: string;
  sqliteCode?: number;
  archiveStatus?: ArchiveError['status'];
  aiCode?: AIError['code'];
}
export function wireError(error: unknown): WireError {
  return {
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : 'Browser library operation failed.',
    ...(error instanceof ArchiveError ? { archiveStatus: error.status } : {}),
    ...(error instanceof AIError ? { aiCode: error.code } : {}),
    ...(error instanceof Error &&
    error.name === 'SQLite3Error' &&
    'resultCode' in error &&
    typeof error.resultCode === 'number'
      ? { sqliteCode: error.resultCode }
      : {}),
  };
}
export function fromWire(error: WireError) {
  if (
    error.aiCode &&
    ['disabled', 'configuration', 'request', 'response', 'unavailable', 'aborted'].includes(
      error.aiCode,
    )
  )
    return new AIError(error.aiCode, error.message);
  if (error.archiveStatus && [400, 403, 404, 409, 410, 413, 428, 501].includes(error.archiveStatus))
    return new ArchiveError(error.archiveStatus, error.message);
  return Object.assign(
    new Error(error.message),
    { name: error.name },
    error.sqliteCode === undefined ? {} : { resultCode: error.sqliteCode },
  );
}
export const isSqliteConstraint = (error: unknown) =>
  error instanceof Error &&
  error.name === 'SQLite3Error' &&
  'resultCode' in error &&
  typeof error.resultCode === 'number' &&
  (error.resultCode & 255) === 19;
