-- Automatic identity decisions depend on explicit local supporting tracks.
-- A material edit/removal invalidates that proof permanently until review;
-- timestamps/upserts and unrelated tracks do not. Manual decisions are separate.
CREATE FUNCTION hirmos_invalidate_automatic_artist_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.source_id,OLD.remote_track_id,OLD.remote_artist_id,OLD.title,OLD.album_name,OLD.duration_ms,OLD.missing_since IS NULL)
    IS NOT DISTINCT FROM
    (NEW.source_id,NEW.remote_track_id,NEW.remote_artist_id,NEW.title,NEW.album_name,NEW.duration_ms,NEW.missing_since IS NULL) THEN RETURN NEW; END IF;
  EXECUTE format('UPDATE %1$I.metadata_artist_identity_links l SET state=''needs_review'',revision=l.revision+1,updated_at=clock_timestamp()
    FROM %1$I.metadata_artist_identity_reviews r WHERE l.review_id=r.request_id AND l.source_id=$1
      AND l.state=''confirmed'' AND r.reviewer LIKE ''automatic:%%''
      AND r.evidence @> jsonb_build_array(jsonb_build_object(''localTrackIds'',jsonb_build_array($2::text)))',TG_TABLE_SCHEMA)
    USING OLD.source_id,OLD.remote_track_id;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
CREATE TRIGGER enrichment_automatic_artist_evidence BEFORE UPDATE OR DELETE ON catalog_tracks
  FOR EACH ROW EXECUTE FUNCTION hirmos_invalidate_automatic_artist_evidence();
