-- Shared public query pages. No credentials, authorization or publication here.
CREATE TABLE metadata_identity_query_cache (
 query_hash text PRIMARY KEY CHECK(query_hash ~ '^[0-9a-f]{64}$'),
 body jsonb NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX metadata_identity_query_cache_expiry ON metadata_identity_query_cache(expires_at);

CREATE OR REPLACE FUNCTION hirmos_invalidate_automatic_artist_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE position_only boolean := false;
BEGIN
 IF TG_OP='INSERT' THEN
  -- New repertoire may reveal another homonym. Reconsider only automatic
  -- catalog-backed links for this artist, never manual/name-only decisions.
  EXECUTE format('UPDATE %1$I.metadata_artist_identity_links l SET state=''needs_review'',revision=l.revision+1,updated_at=clock_timestamp()
   FROM %1$I.metadata_artist_identity_reviews r WHERE l.review_id=r.request_id AND l.source_id=$1 AND l.state=''confirmed''
   AND r.reviewer=''automatic:artist-catalog-v3'' AND EXISTS(SELECT 1 FROM jsonb_array_elements(r.evidence) e WHERE jsonb_array_length(e->''localTrackIds'')>0)
   AND (l.remote_artist_id=$2 OR EXISTS(SELECT 1 FROM %1$I.canonical_artist_members a JOIN %1$I.canonical_artist_members b USING(canonical_artist_id)
     WHERE a.source_id=$1 AND b.source_id=$1 AND a.remote_artist_id=$2 AND b.remote_artist_id=l.remote_artist_id))',TG_TABLE_SCHEMA)
   USING NEW.source_id,NEW.remote_artist_id;
  RETURN NEW;
 END IF;
 IF TG_OP='UPDATE' AND (OLD.source_id,OLD.remote_track_id,OLD.remote_artist_id,OLD.title,OLD.album_name,OLD.remote_album_id,OLD.duration_ms,OLD.release_year,OLD.missing_since IS NULL)
  IS NOT DISTINCT FROM (NEW.source_id,NEW.remote_track_id,NEW.remote_artist_id,NEW.title,NEW.album_name,NEW.remote_album_id,NEW.duration_ms,NEW.release_year,NEW.missing_since IS NULL) THEN
  IF (OLD.track_number,OLD.disc_number) IS NOT DISTINCT FROM (NEW.track_number,NEW.disc_number) THEN RETURN NEW; END IF;
  position_only:=true;
 END IF;
 EXECUTE format('UPDATE %1$I.metadata_artist_identity_links l SET state=''needs_review'',revision=l.revision+1,updated_at=clock_timestamp()
  FROM %1$I.metadata_artist_identity_reviews r WHERE l.review_id=r.request_id AND l.source_id=$1
   AND l.state=''confirmed'' AND r.reviewer LIKE ''automatic:%%''
   AND r.evidence @> jsonb_build_array(jsonb_build_object(''localTrackIds'',jsonb_build_array($2::text)) || CASE WHEN $3 THEN jsonb_build_object(''usesTrackPosition'',true) ELSE ''{}''::jsonb END)',TG_TABLE_SCHEMA)
 USING OLD.source_id,OLD.remote_track_id,position_only;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
CREATE TRIGGER enrichment_new_artist_evidence AFTER INSERT ON catalog_tracks
 FOR EACH ROW EXECUTE FUNCTION hirmos_invalidate_automatic_artist_evidence();

CREATE FUNCTION hirmos_invalidate_artist_album_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND (OLD.name,OLD.artist_name,OLD.release_year,OLD.song_count,OLD.missing_since IS NULL)
  IS NOT DISTINCT FROM (NEW.name,NEW.artist_name,NEW.release_year,NEW.song_count,NEW.missing_since IS NULL) THEN RETURN NEW; END IF;
 EXECUTE format('UPDATE %1$I.metadata_artist_identity_links l SET state=''needs_review'',revision=l.revision+1,updated_at=clock_timestamp()
  FROM %1$I.metadata_artist_identity_reviews r WHERE l.review_id=r.request_id AND l.source_id=$1
   AND l.state=''confirmed'' AND r.reviewer LIKE ''automatic:%%'' AND EXISTS (
    SELECT 1 FROM %1$I.catalog_tracks t WHERE t.source_id=$1 AND t.remote_album_id=$2
     AND r.evidence @> jsonb_build_array(jsonb_build_object(''localTrackIds'',jsonb_build_array(t.remote_track_id),''usesAlbumContext'',true)))',TG_TABLE_SCHEMA)
 USING OLD.source_id,OLD.remote_album_id;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
CREATE TRIGGER enrichment_artist_album_evidence BEFORE UPDATE OR DELETE ON catalog_albums
 FOR EACH ROW EXECUTE FUNCTION hirmos_invalidate_artist_album_evidence();
