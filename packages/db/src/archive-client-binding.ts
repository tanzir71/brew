import { ArchiveError } from '../../core/src/archive.js';
import type { ArchiveSql } from './archive-sql.js';
import type { ClientStateStatement } from './archive-client-state.js';
import { archiveCellBytes } from '../../core/src/archive-transfer.js';

export interface ArchiveClientBinding {
  protocol: 1;
  incoming?: string;
  before?: string;
  after?: string;
  acknowledged?: string;
  recoveryOnly?: boolean;
}
export type { ArchiveClientConfirmation } from '../../core/src/archive.js';
export const clientStateReference = (value: unknown) => {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value))
    throw new ArchiveError(400, 'Choose a valid browser-data snapshot.');
  return value;
};
/** Admission is executed inside the caller's replacement transaction/native D1 batch. */
export function clientStateBindingStatements(
  id: string,
  recovery: boolean,
  epoch: string,
  now: number,
  expires: number,
): ClientStateStatement[] {
  clientStateReference(id);
  return [
    {
      sql: "SELECT json_extract('[]',CASE WHEN EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND kind='export' AND state='ready' AND epoch=? AND expires_at>? AND json_extract(manifest_json,'$.format')='brew-client-state' AND json_extract(manifest_json,'$.version')=1 AND json_extract(manifest_json,'$.recovery')=?) THEN '$' ELSE 'brew_client_state_binding' END)",
      values: [id, epoch, now, recovery ? 1 : 0],
    },
    {
      sql: 'UPDATE __brew_archive_jobs SET expires_at=max(expires_at,?) WHERE id=?',
      values: [expires, id],
    },
  ];
}
export function bindClientState(
  sql: ArchiveSql,
  id: string,
  recovery: boolean,
  epoch: string,
  now: number,
  expires: number,
) {
  try {
    for (const statement of clientStateBindingStatements(id, recovery, epoch, now, expires))
      sql.run(statement.sql, statement.values);
  } catch (error) {
    if (error instanceof Error && error.message.includes('brew_client_state_binding'))
      throw new ArchiveError(
        409,
        'This browser-data snapshot expired, changed scope or belongs to a different library. Start the transfer again.',
      );
    throw error;
  }
}
export function assertClientStateScope(
  sql: ArchiveSql,
  id: string,
  recovery: boolean,
  epoch: string,
  now: number,
) {
  const statement = clientStateBindingStatements(id, recovery, epoch, now, now)[0]!;
  try {
    sql.run(statement.sql, statement.values);
  } catch (error) {
    if (error instanceof Error && error.message.includes('brew_client_state_binding'))
      throw new ArchiveError(
        409,
        'The library changed. Capture browser data again before exporting.',
      );
    throw error;
  }
}
/** Exact bounded-key lookup per piece; no re-encoding, hashes or full-state Worker allocation. */
const stateComparison = (condition: string) =>
  `EXISTS(SELECT 1 FROM (SELECT ? AS left_id,? AS right_id) ids CROSS JOIN __brew_archive_jobs a CROSS JOIN __brew_archive_jobs b WHERE a.id=ids.left_id AND b.id=ids.right_id AND a.state='ready' AND b.state='ready' AND json_extract(a.manifest_json,'$.format')='brew-client-state' AND json_extract(b.manifest_json,'$.format')='brew-client-state' AND (${condition}))`;
const sameBytes = `json_extract(a.manifest_json,'$.bytes')=json_extract(b.manifest_json,'$.bytes') AND json_extract(a.manifest_json,'$.entries')=json_extract(b.manifest_json,'$.entries') AND NOT EXISTS(SELECT 1 FROM __brew_archive_cells x WHERE x.job_id=ids.left_id AND NOT EXISTS(SELECT 1 FROM __brew_archive_cells y WHERE y.job_id=ids.right_id AND y.table_name=x.table_name AND y.position=x.position AND y.column_position=x.column_position AND y.part=x.part AND y.data=x.data)) AND (SELECT count(*) FROM __brew_archive_cells WHERE job_id=ids.left_id)=(SELECT count(*) FROM __brew_archive_cells WHERE job_id=ids.right_id)`;
export const sameClientStateSql = stateComparison(sameBytes);
// Canonical admission sorts all local entries before the single permitted session entry.
// Omitting that final entry leaves exactly the candidate's bytes except its closing ]}.
// Compare that prefix through indexed bounded BLOB pieces, including split suffixes.
const portableBytes = `json_extract(a.manifest_json,'$.recovery')=1 AND json_extract(b.manifest_json,'$.recovery')=1 AND coalesce(json_extract(a.manifest_json,'$.stream.previous'),'')!='session:brew:saved-search-undo' AND json_extract(b.manifest_json,'$.stream.previous')='session:brew:saved-search-undo' AND json_extract(a.manifest_json,'$.entries')+1=json_extract(b.manifest_json,'$.entries') AND json_extract(a.manifest_json,'$.bytes')<json_extract(b.manifest_json,'$.bytes') AND (SELECT count(*) FROM __brew_archive_cells WHERE job_id=ids.left_id)=(json_extract(a.manifest_json,'$.bytes')+${archiveCellBytes - 1})/${archiveCellBytes} AND (SELECT count(*) FROM __brew_archive_cells WHERE job_id=ids.right_id)=(json_extract(b.manifest_json,'$.bytes')+${archiveCellBytes - 1})/${archiveCellBytes} AND NOT EXISTS(SELECT 1 FROM __brew_archive_cells x WHERE x.job_id=ids.left_id AND x.part*${archiveCellBytes}<json_extract(a.manifest_json,'$.bytes')-2 AND NOT EXISTS(SELECT 1 FROM __brew_archive_cells y WHERE y.job_id=ids.right_id AND y.table_name=x.table_name AND y.position=x.position AND y.column_position=x.column_position AND y.part=x.part AND substr(y.data,1,min(length(x.data),json_extract(a.manifest_json,'$.bytes')-2-x.part*${archiveCellBytes}))=substr(x.data,1,min(length(x.data),json_extract(a.manifest_json,'$.bytes')-2-x.part*${archiveCellBytes}))))`;
/** Undo may restore exact local strings without copying another tab's session Undo. */
export const sameUndoClientStateSql = stateComparison(`(${sameBytes}) OR (${portableBytes})`);
/** Retire already-admitted reviews without ever deleting/replacing their cancellation nonce. */
export function retireClientReviewsStatements(epoch: string, now: number): ClientStateStatement[] {
  const pending = "kind='import' AND state IN ('ready','uploading') AND epoch=?";
  return [
    {
      sql: `DELETE FROM __brew_archive_jobs WHERE id IN (SELECT undo_id FROM __brew_archive_jobs WHERE ${pending})`,
      values: [epoch],
    },
    {
      sql: `DELETE FROM __brew_archive_rows WHERE job_id IN (SELECT id FROM __brew_archive_jobs WHERE ${pending})`,
      values: [epoch],
    },
    {
      sql: `UPDATE __brew_archive_jobs SET kind='export',state='complete',manifest_json=?,counts_json='{}',undo_id=NULL,expires_at=? WHERE ${pending}`,
      values: ['{"format":"brew-archive-cancelled"}', now + 86400000, epoch],
    },
  ];
}
export const currentClientRepairSql = `EXISTS(SELECT 1 FROM __brew_library_identity i WHERE i.id=1 AND i.epoch=? AND NOT EXISTS(SELECT 1 FROM __brew_archive_jobs j WHERE j.kind='import' AND j.state IN ('complete','undone') AND j.epoch=i.epoch AND json_type(j.manifest_json,'$.client')='object' AND json_extract(j.manifest_json,'$.client.acknowledged') IS NULL))`;
export const clientRepairManifest = '{"format":"brew-browser-repair"}';
export function repairClientStatements(
  id: string,
  epoch: string,
  now: number,
): ClientStateStatement[] {
  return [
    ...retireClientReviewsStatements(epoch, now),
    {
      sql: "UPDATE __brew_archive_jobs SET manifest_json=json_set(manifest_json,'$.recoveryOnly',json('true')),expires_at=min(expires_at,?) WHERE kind='import' AND state IN ('complete','undone') AND epoch=?",
      values: [now, epoch],
    },
    {
      sql: "INSERT INTO __brew_archive_jobs(id,kind,state,created_at,expires_at,epoch,manifest_json,counts_json) VALUES(?,'export','complete',?,?,?,?,'{}')",
      values: [id, now, now + 86400000, epoch, clientRepairManifest],
    },
  ];
}
/** Cancellation and repair nonces remain reserved while their namespace is current. */
export const retainedClientControlSql = `kind='export' AND coalesce(json_extract(manifest_json,'$.format'),'') IN ('brew-archive-cancelled','brew-client-undo-cancelled','brew-browser-repair') AND epoch=(SELECT epoch FROM __brew_library_identity WHERE id=1)`;
export function sameClientState(sql: ArchiveSql, a: string, b: string, allowPortable = false) {
  return (
    sql.all<{ same: number }>(
      `SELECT (${allowPortable ? sameUndoClientStateSql : sameClientStateSql}) AS same`,
      [clientStateReference(a), clientStateReference(b)],
    )[0]?.same === 1
  );
}
/** Invalidate an uncommitted Undo proof so an already-sent request cannot restore later. */
export function cancelClientUndoStatements(
  proof: string,
  importId: string,
  epoch: string,
  now: number,
): ClientStateStatement[] {
  clientStateReference(proof);
  clientStateReference(importId);
  const cancelled = JSON.stringify({ format: 'brew-client-undo-cancelled', importId });
  return [
    {
      sql: "SELECT json_extract('[]',CASE WHEN NOT EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=?) OR EXISTS(SELECT 1 FROM __brew_archive_jobs WHERE id=? AND kind='export' AND ((epoch=? AND json_extract(manifest_json,'$.format')='brew-client-state' AND json_extract(manifest_json,'$.recovery')=1) OR manifest_json=?)) THEN '$' ELSE 'brew_client_state_binding' END)",
      values: [proof, proof, epoch, cancelled],
    },
    { sql: 'DELETE FROM __brew_archive_rows WHERE job_id=?', values: [proof] },
    {
      sql: "INSERT INTO __brew_archive_jobs(id,kind,state,created_at,expires_at,epoch,manifest_json,counts_json) VALUES(?,'export','complete',?,?,?,?,'{}') ON CONFLICT(id) DO UPDATE SET state='complete',expires_at=excluded.expires_at,manifest_json=excluded.manifest_json,counts_json='{}'",
      values: [proof, now, now + 86400000, epoch, cancelled],
    },
  ];
}
