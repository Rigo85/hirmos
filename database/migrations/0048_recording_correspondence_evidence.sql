-- Reproducible SQL observations for automatic, release-level correspondence.
-- These are enrichment proofs, not source-library edits or manual adjudication.
CREATE TABLE metadata_recording_correspondence_evidence (
  sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  source_id uuid NOT NULL REFERENCES music_sources(id) ON DELETE CASCADE,
  remote_artist_id text NOT NULL,
  policy text NOT NULL,
  generation text NOT NULL,
  document jsonb NOT NULL CHECK (jsonb_typeof(document)='object'),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX metadata_recording_correspondence_artist ON metadata_recording_correspondence_evidence(source_id,remote_artist_id,observed_at DESC);
