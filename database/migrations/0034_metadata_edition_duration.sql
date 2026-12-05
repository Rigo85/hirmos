-- Corroboration from the exact reviewed release track, not recording-wide length.
ALTER TABLE metadata_recording_identity_reviews ADD COLUMN edition_duration jsonb
  CHECK (edition_duration IS NULL OR COALESCE((
    jsonb_typeof(edition_duration)='object'
    AND edition_duration ?& ARRAY['release','sha256','durationMs','disc','position']
    AND edition_duration->'release'->>'kind'='release'
    AND edition_duration->'release'->>'namespace' ~ '^[a-z][a-z0-9-]{1,63}$'
    AND length(edition_duration->'release'->>'id') BETWEEN 1 AND 500
    AND edition_duration->>'sha256' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(edition_duration->'durationMs')='number'
    AND (edition_duration->>'durationMs')::numeric BETWEEN 1 AND 86400000
    AND jsonb_typeof(edition_duration->'disc')='number'
    AND (edition_duration->>'disc')::numeric BETWEEN 1 AND 1000
    AND jsonb_typeof(edition_duration->'position')='number'
    AND (edition_duration->>'position')::numeric BETWEEN 1 AND 10000
  ),false));
