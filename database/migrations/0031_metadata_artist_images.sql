-- Stable internal reference, independent from provider URLs and cover-art IDs.
ALTER TABLE metadata_enrichment_targets
  ADD COLUMN image_reference uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX metadata_enrichment_image_reference ON metadata_enrichment_targets(image_reference);

-- Preserve one canonical artist image even under quota pressure. Existing cover
-- entries retain their current eviction policy; no objects are copied or purged.
ALTER TABLE cache_entries ADD COLUMN image_owner_artist_id text;
ALTER TABLE cache_entries ADD CONSTRAINT cache_image_owner
  FOREIGN KEY (source_id,image_owner_artist_id)
  REFERENCES catalog_artists(source_id,remote_artist_id) ON DELETE CASCADE;
ALTER TABLE cache_entries ADD CONSTRAINT cache_image_owner_namespace
  CHECK (image_owner_artist_id IS NULL OR (namespace='image' AND source_id IS NOT NULL
    AND entity_type IS NOT NULL AND entity_type='artist' AND remote_entity_id IS NOT NULL
    AND remote_entity_id ~ '^hirmos-meta:artist-image:[0-9a-f-]{36}$'));
