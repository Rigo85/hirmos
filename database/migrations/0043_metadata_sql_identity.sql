-- Hirmos state only. The imported MusicBrainz search profile is installed
-- independently with tools/musicbrainz-sql/profile.sql.
ALTER TABLE background_jobs ADD COLUMN metadata_failures integer NOT NULL DEFAULT 0 CHECK(metadata_failures>=0);
ALTER TABLE metadata_enrichment_providers ADD COLUMN data_generation text;
ALTER TABLE metadata_enrichment_providers ADD COLUMN data_ready boolean;
ALTER TABLE metadata_enrichment_evidence ADD COLUMN artist_input_revision text;
-- Retire the HTML/HTTP relation resolver while preserving its cached evidence.
UPDATE metadata_enrichment_providers SET fetch_enabled=false,revision=revision+1
 WHERE provider='musicbrainz-resolved' AND fetch_enabled;
UPDATE background_jobs SET status='completed',lease_owner=NULL,lease_expires_at=NULL,last_error_code='provider_retired'
 WHERE kind='metadata_enrichment' AND payload->>'provider'='musicbrainz-resolved'
 AND last_error_code IS DISTINCT FROM 'operator_paused' AND status<>'running';

CREATE TABLE metadata_artist_input_revisions (
 source_id uuid NOT NULL, remote_artist_id text NOT NULL, revision bigint NOT NULL DEFAULT 1,
 PRIMARY KEY(source_id,remote_artist_id),
 FOREIGN KEY(source_id,remote_artist_id) REFERENCES catalog_artists(source_id,remote_artist_id) ON DELETE CASCADE
);
INSERT INTO metadata_artist_input_revisions(source_id,remote_artist_id) SELECT source_id,remote_artist_id FROM catalog_artists;

CREATE FUNCTION hirmos_artist_input_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b jsonb; a jsonb; ids text[]; sources uuid[]; src uuid; relevant text[];
BEGIN
 IF TG_OP<>'INSERT' THEN b:=to_jsonb(OLD); END IF;
 IF TG_OP<>'DELETE' THEN a:=to_jsonb(NEW); END IF;
 IF TG_TABLE_NAME='catalog_artists' THEN relevant:=ARRAY['name','musicbrainz_artist_id','missing_since'];
 ELSIF TG_TABLE_NAME='catalog_tracks' THEN relevant:=ARRAY['remote_artist_id','title','album_name','remote_album_id','duration_ms','release_year','track_number','disc_number','missing_since'];
 ELSIF TG_TABLE_NAME='catalog_albums' THEN relevant:=ARRAY['name','artist_name','song_count','release_year','missing_since'];
 ELSE relevant:=NULL; END IF;
 IF TG_OP='UPDATE' AND relevant IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM unnest(relevant) k WHERE b->k IS DISTINCT FROM a->k) THEN RETURN NULL; END IF;
 sources:=ARRAY[(b->>'source_id')::uuid,(a->>'source_id')::uuid];
 FOR src IN SELECT DISTINCT s FROM unnest(sources) s WHERE s IS NOT NULL LOOP
  ids:=ARRAY[b->>'remote_artist_id',a->>'remote_artist_id'];
  IF TG_TABLE_NAME='catalog_albums' THEN
   EXECUTE format('SELECT array_agg(DISTINCT remote_artist_id) FROM %I.catalog_tracks WHERE source_id=$1 AND remote_album_id=ANY($2)',TG_TABLE_SCHEMA)
    INTO ids USING src,ARRAY[b->>'remote_album_id',a->>'remote_album_id'];
  ELSIF TG_TABLE_NAME='canonical_artist_members' THEN
   EXECUTE format('SELECT $3 || COALESCE(array_agg(remote_artist_id),ARRAY[]::text[]) FROM %I.canonical_artist_members WHERE source_id=$1 AND canonical_artist_id=ANY($2)',TG_TABLE_SCHEMA)
    INTO ids USING src,ARRAY[(b->>'canonical_artist_id')::uuid,(a->>'canonical_artist_id')::uuid],ids;
  END IF;
  EXECUTE format('INSERT INTO %1$I.metadata_artist_input_revisions(source_id,remote_artist_id)
   SELECT source_id,remote_artist_id FROM %1$I.catalog_artists WHERE source_id=$1 AND (remote_artist_id=ANY($2)
    OR remote_artist_id IN (SELECT peer.remote_artist_id FROM %1$I.canonical_artist_members member JOIN %1$I.canonical_artist_members peer
     ON peer.source_id=member.source_id AND peer.canonical_artist_id=member.canonical_artist_id
     WHERE member.source_id=$1 AND member.remote_artist_id=ANY($2)))
   ON CONFLICT(source_id,remote_artist_id) DO UPDATE SET revision=metadata_artist_input_revisions.revision+1',TG_TABLE_SCHEMA) USING src,ids;
 END LOOP;
 RETURN NULL;
END $$;
DO $$ DECLARE name text; BEGIN
 FOREACH name IN ARRAY ARRAY['catalog_artists','catalog_albums','catalog_tracks','canonical_artist_members','metadata_artist_identity_links'] LOOP
  EXECUTE format('CREATE TRIGGER metadata_artist_inputs AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION hirmos_artist_input_changed()',name);
 END LOOP;
END $$;

CREATE TABLE metadata_artist_sql_relations (
 source_id uuid NOT NULL, remote_artist_id text NOT NULL, external_id uuid NOT NULL,
 identity_revision text NOT NULL, generation text NOT NULL, links jsonb NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(source_id,remote_artist_id),
 FOREIGN KEY(source_id,remote_artist_id) REFERENCES catalog_artists(source_id,remote_artist_id) ON DELETE CASCADE
);

-- Extend automatic invalidation without changing applied migration 0042.
DO $$ DECLARE definition text; BEGIN
 definition:=pg_get_functiondef('hirmos_invalidate_automatic_artist_evidence()'::regprocedure);
 definition:=replace(definition,'r.reviewer=''''automatic:artist-catalog-v3''''',
   'r.reviewer IN (''''automatic:artist-catalog-v3'''',''''automatic:artist-catalog-v4'''')');
 EXECUTE definition;
END $$;
