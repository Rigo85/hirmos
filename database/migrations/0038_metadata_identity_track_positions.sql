-- Automatic identity decisions depend on explicit local supporting tracks.
-- A material edit/removal invalidates that proof permanently until review;
-- timestamps/upserts and unrelated tracks do not. Manual decisions are separate.
CREATE OR REPLACE FUNCTION hirmos_invalidate_automatic_artist_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE position_only boolean := false;
BEGIN
  IF TG_OP='UPDATE' AND (OLD.source_id,OLD.remote_track_id,OLD.remote_artist_id,OLD.title,OLD.album_name,OLD.duration_ms,OLD.missing_since IS NULL)
    IS NOT DISTINCT FROM
    (NEW.source_id,NEW.remote_track_id,NEW.remote_artist_id,NEW.title,NEW.album_name,NEW.duration_ms,NEW.missing_since IS NULL) THEN
    IF (OLD.track_number,OLD.disc_number) IS NOT DISTINCT FROM (NEW.track_number,NEW.disc_number) THEN RETURN NEW; END IF;
    position_only := true;
  END IF;
  EXECUTE format('UPDATE %1$I.metadata_artist_identity_links l SET state=''needs_review'',revision=l.revision+1,updated_at=clock_timestamp()
    FROM %1$I.metadata_artist_identity_reviews r WHERE l.review_id=r.request_id AND l.source_id=$1
      AND l.state=''confirmed'' AND r.reviewer LIKE ''automatic:%%''
      AND r.evidence @> jsonb_build_array(jsonb_build_object(''localTrackIds'',jsonb_build_array($2::text)) || CASE WHEN $3 THEN jsonb_build_object(''usesTrackPosition'',true) ELSE ''{}''::jsonb END)',TG_TABLE_SCHEMA)
    USING OLD.source_id,OLD.remote_track_id,position_only;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
