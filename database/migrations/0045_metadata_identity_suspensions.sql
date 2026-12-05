-- Suspension retires authority, not historical evidence or cached content.
CREATE TABLE metadata_artist_identity_suspensions (
 id uuid PRIMARY KEY,
 source_id uuid NOT NULL REFERENCES music_sources(id),
 remote_artist_id text NOT NULL,
 reason text NOT NULL CHECK (reason IN ('automatic-unconfirmed','automatic-reference-changed')),
 policy text NOT NULL,
 previous_links jsonb NOT NULL,
 proposed_references jsonb NOT NULL,
 evidence jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE metadata_artist_identity_links ADD COLUMN suspension_id uuid
 REFERENCES metadata_artist_identity_suspensions(id);
