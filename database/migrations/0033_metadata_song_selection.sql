-- Song relationships only affect the Popular selection. Source tracks never merge.
-- Reuse the audited, versioned recording review and its invalidation/locking gates.
ALTER TABLE metadata_recording_identity_reviews
  ADD COLUMN song_reference jsonb,
  ADD COLUMN original_album boolean NOT NULL DEFAULT false,
  ADD COLUMN version_label text CHECK (version_label IS NULL OR length(version_label) BETWEEN 1 AND 200),
  ADD CONSTRAINT metadata_review_song_reference CHECK (song_reference IS NULL OR COALESCE((
    jsonb_typeof(song_reference)='object'
    AND song_reference ?& ARRAY['namespace','kind','id']
    AND song_reference->>'kind'='work'
    AND song_reference->>'namespace' ~ '^[a-z][a-z0-9-]{1,63}$'
    AND length(song_reference->>'id') BETWEEN 1 AND 500
  ),false));
