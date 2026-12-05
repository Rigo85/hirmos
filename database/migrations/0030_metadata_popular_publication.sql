-- Reuse the existing projection; prevent replay of one observation from confirming
-- a suspicious contraction. Values/attribution/backups live in enrichment selections.
ALTER TABLE artist_top_songs_state ADD COLUMN enrichment_observation_key text
  CHECK (enrichment_observation_key IS NULL OR enrichment_observation_key ~ '^[0-9a-f]{64}$');
