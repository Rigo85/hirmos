-- Proven duplicate recording identifiers, without merging catalog tracks.
-- Kept on the immutable review so revocation and catalog fences cover aliases.
ALTER TABLE metadata_recording_identity_reviews ADD COLUMN recording_equivalence jsonb
 CHECK(recording_equivalence IS NULL OR (jsonb_typeof(recording_equivalence)='object'
  AND recording_equivalence->>'isrc' ~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$'
  AND jsonb_typeof(recording_equivalence->'references')='array'
  AND jsonb_array_length(recording_equivalence->'references') BETWEEN 2 AND 50));
