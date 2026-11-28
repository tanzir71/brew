import { ArchiveError } from '../../../packages/core/src/archive.js';
export interface WireError {
  name: string;
  message: string;
  sqliteCode?: number;
  archiveStatus?: ArchiveError['status'];
}
export function wireError(error: unknown): WireError {
  return {
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : 'Browser library operation failed.',
    ...(error instanceof ArchiveError ? { archiveStatus: error.status } : {}),
    ...(error instanceof Error &&
    error.name === 'SQLite3Error' &&
    'resultCode' in error &&
    typeof error.resultCode === 'number'
      ? { sqliteCode: error.resultCode }
      : {}),
  };
}
export function fromWire(error: WireError) {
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
