import type { StagedArchivePort } from '../../../packages/api/src/staged-archive-port.js';
import { CloudflareArchiveJournal } from './archive-journal.js';
import type { CloudflareStorage } from './storage.js';
import { CloudflareClientStateStore } from './archive-client-state.js';
export function cloudflareArchivePort(
  storage: CloudflareStorage,
  now: () => number,
): StagedArchivePort {
  const journal = new CloudflareArchiveJournal(storage, now),
    snapshots = journal.snapshots;
  return {
    clientState: new CloudflareClientStateStore(storage, now),
    acknowledge: journal.acknowledge.bind(journal),
    recover: journal.recover.bind(journal),
    repair: journal.repair.bind(journal),
    putCellPage: journal.putCellPage.bind(journal),
    cellPage: snapshots.cellPage.bind(snapshots),
    export: journal.export.bind(journal),
    begin: journal.begin.bind(journal),
    putRows: journal.putRows.bind(journal),
    putCells: journal.putCells.bind(journal),
    rows: snapshots.rows.bind(snapshots),
    cells: snapshots.cells.bind(snapshots),
    sequences: snapshots.sequences.bind(snapshots),
    review: journal.review.bind(journal),
    confirm: journal.confirm.bind(journal),
    undo: journal.undo.bind(journal),
    status: journal.status.bind(journal),
    recent: journal.recent.bind(journal),
    previous: journal.previous.bind(journal),
    cancel: journal.cancel.bind(journal),
    epoch: journal.epoch.bind(journal),
  };
}
