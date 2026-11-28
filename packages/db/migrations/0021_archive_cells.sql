-- Keep large text snapshots as bytes without JSON escaping or row-size inflation.
-- Personal rows remain in __brew_archive_rows as typed scalar/length descriptors.
CREATE TABLE __brew_archive_cells (
  job_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position>=0),
  column_position INTEGER NOT NULL CHECK(column_position>=0),
  part INTEGER NOT NULL CHECK(part>=0),
  data BLOB NOT NULL CHECK(length(data)>0 AND length(data)<=32768),
  PRIMARY KEY(job_id,table_name,position,column_position,part),
  FOREIGN KEY(job_id,table_name,position) REFERENCES __brew_archive_rows(job_id,table_name,position) ON DELETE CASCADE
);
