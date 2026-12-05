-- Reviewed correspondence is enrichment, never a rewrite of source-owned tags.
CREATE TABLE metadata_recording_identity_reviews (
  request_id uuid PRIMARY KEY,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  source_id uuid NOT NULL,
  remote_track_id text NOT NULL,
  remote_artist_id text NOT NULL,
  namespace text NOT NULL CHECK (namespace ~ '^[a-z][a-z0-9-]{1,63}$'),
  external_id text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 500),
  artist_review_id uuid NOT NULL REFERENCES metadata_artist_identity_reviews(request_id) ON DELETE CASCADE,
  track_fingerprint text NOT NULL CHECK (track_fingerprint ~ '^[0-9a-f]{64}$'),
  revision bigint NOT NULL CHECK (revision > 0),
  action text NOT NULL CHECK (action IN ('confirm','revoke')),
  reviewer text NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 200),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 4000),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence)='array' AND jsonb_array_length(evidence)<=50
    AND (action='revoke' OR jsonb_array_length(evidence)>0)),
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(source_id,remote_track_id,namespace,revision),
  UNIQUE(source_id,remote_track_id,namespace,request_id),
  FOREIGN KEY(source_id,remote_track_id) REFERENCES catalog_tracks ON DELETE CASCADE
);
CREATE TABLE metadata_recording_identity_links (
  source_id uuid NOT NULL,
  remote_track_id text NOT NULL,
  namespace text NOT NULL,
  review_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision>0),
  state text NOT NULL CHECK (state IN ('confirmed','revoked','needs_review')),
  PRIMARY KEY(source_id,remote_track_id,namespace),
  FOREIGN KEY(source_id,remote_track_id,namespace,review_id)
    REFERENCES metadata_recording_identity_reviews(source_id,remote_track_id,namespace,request_id) ON DELETE CASCADE
);
CREATE TRIGGER enrichment_recording_link_gate BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
  ON metadata_recording_identity_links FOR EACH STATEMENT EXECUTE FUNCTION hirmos_enrichment_catalog_gate();
CREATE TRIGGER enrichment_recording_link_changed AFTER INSERT OR UPDATE OR DELETE
  ON metadata_recording_identity_links FOR EACH ROW EXECUTE FUNCTION hirmos_enrichment_catalog_changed();

-- Do not revive a review after a local identity changes A -> B -> A.
CREATE FUNCTION hirmos_invalidate_recording_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.source_id,OLD.remote_track_id,OLD.title,OLD.artist_name,OLD.remote_artist_id,
      OLD.album_name,OLD.remote_album_id,OLD.duration_ms,OLD.track_number,OLD.disc_number,
      OLD.musicbrainz_recording_id,OLD.missing_since)
    IS DISTINCT FROM
     (NEW.source_id,NEW.remote_track_id,NEW.title,NEW.artist_name,NEW.remote_artist_id,
      NEW.album_name,NEW.remote_album_id,NEW.duration_ms,NEW.track_number,NEW.disc_number,
      NEW.musicbrainz_recording_id,NEW.missing_since) THEN
    EXECUTE format('UPDATE %I.metadata_recording_identity_links SET state=''needs_review'',revision=revision+1
      WHERE source_id=$1 AND remote_track_id=$2 AND state=''confirmed''',TG_TABLE_SCHEMA)
      USING OLD.source_id,OLD.remote_track_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER enrichment_recording_invalidation BEFORE UPDATE ON catalog_tracks
  FOR EACH ROW EXECUTE FUNCTION hirmos_invalidate_recording_identity();
