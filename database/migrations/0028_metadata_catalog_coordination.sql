-- Source-scoped generation; no catalog content or existing selections are rewritten.
CREATE TABLE metadata_enrichment_revisions (
  source_id uuid PRIMARY KEY REFERENCES music_sources(id) ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0)
);
INSERT INTO metadata_enrichment_revisions (source_id) SELECT id FROM music_sources;

-- Acquire before row locks, including legacy writers and the identity-link tool.
-- Shared readers hold this only for short SQL transactions, NEVER during HTTP.
-- Hirmos currently has one active source; writes across sources serialize here.
CREATE FUNCTION hirmos_enrichment_catalog_gate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'TRUNCATE bypasses catalog revision tracking; use transactional DELETE';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    (format('%I.catalog_artists',TG_TABLE_SCHEMA)::regclass::oid)::text || ':hirmos-enrichment',0));
  RETURN NULL;
END $$;

CREATE FUNCTION hirmos_enrichment_catalog_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  before_row jsonb;
  after_row jsonb;
  affected uuid;
  ignored text[] := ARRAY['last_seen_at','first_seen_at','missing_syncs','detail_fetched_at',
    'play_count','last_played_at','updated_at','created_at','last_synced_at','last_checked_at'];
BEGIN
  IF TG_OP <> 'INSERT' THEN before_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN after_row := to_jsonb(NEW); END IF;
  IF TG_OP='UPDATE' AND before_row-ignored IS NOT DISTINCT FROM after_row-ignored THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME='canonical_artists' THEN
    FOR affected IN EXECUTE format('SELECT DISTINCT source_id FROM %I.canonical_artist_members
      WHERE canonical_artist_id IN ($1,$2) ORDER BY source_id',TG_TABLE_SCHEMA)
      USING (before_row->>'id')::uuid,(after_row->>'id')::uuid
    LOOP
      EXECUTE format('UPDATE %I.metadata_enrichment_revisions SET revision=revision+1 WHERE source_id=$1',TG_TABLE_SCHEMA) USING affected;
    END LOOP;
  ELSIF TG_TABLE_NAME='music_sources' THEN
    IF TG_OP='INSERT' THEN
      EXECUTE format('INSERT INTO %I.metadata_enrichment_revisions (source_id) VALUES ($1)',TG_TABLE_SCHEMA) USING NEW.id;
    ELSIF TG_OP='UPDATE' THEN
      EXECUTE format('UPDATE %I.metadata_enrichment_revisions SET revision=revision+1 WHERE source_id=$1',TG_TABLE_SCHEMA) USING NEW.id;
    END IF;
  ELSE
    FOR affected IN SELECT DISTINCT id FROM unnest(ARRAY[(before_row->>'source_id')::uuid,(after_row->>'source_id')::uuid]) AS ids(id)
      WHERE id IS NOT NULL ORDER BY id
    LOOP
      EXECUTE format('UPDATE %I.metadata_enrichment_revisions SET revision=revision+1 WHERE source_id=$1',TG_TABLE_SCHEMA) USING affected;
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

DO $$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members'] LOOP
    EXECUTE format('CREATE TRIGGER enrichment_catalog_gate BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I
      FOR EACH STATEMENT EXECUTE FUNCTION hirmos_enrichment_catalog_gate()',name);
    EXECUTE format('CREATE TRIGGER enrichment_catalog_changed AFTER INSERT OR UPDATE OR DELETE ON %I
      FOR EACH ROW EXECUTE FUNCTION hirmos_enrichment_catalog_changed()',name);
  END LOOP;
END $$;

ALTER TABLE background_jobs DROP CONSTRAINT background_jobs_kind_check;
ALTER TABLE background_jobs ADD CONSTRAINT background_jobs_kind_check CHECK (kind IN (
  'catalog_sync','metadata_refresh','lyrics_upgrade','cache_gc','image_warm','top_songs_refresh','metadata_enrichment'
));
CREATE INDEX background_jobs_enrichment_due ON background_jobs (available_at,priority DESC,id)
  WHERE kind='metadata_enrichment' AND status IN ('pending','failed','running');
