-- Sparse exceptions for confirmed recording IDs in the completed MB snapshot.
-- String = explicit successor; JSON null = missing or contradictory identity.
ALTER TABLE metadata_recording_scans ADD COLUMN listen_gid_exceptions jsonb NOT NULL
  DEFAULT '{}'::jsonb CHECK (jsonb_typeof(listen_gid_exceptions)='object');
