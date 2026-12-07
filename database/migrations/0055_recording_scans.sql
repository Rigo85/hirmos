-- Durable, independent recording discovery. No dependency on external rankings.
CREATE TABLE metadata_recording_scans (
 source_id uuid NOT NULL REFERENCES music_sources(id) ON DELETE CASCADE,
 remote_artist_id text NOT NULL,
 wanted_key text NOT NULL,
 completed_key text,
 generation text NOT NULL,
 lease_owner uuid,
 lease_until timestamptz,
 next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 attempts integer NOT NULL DEFAULT 0,
 last_error text,
 completed_at timestamptz,
 PRIMARY KEY(source_id,remote_artist_id),
 FOREIGN KEY(source_id,remote_artist_id) REFERENCES catalog_artists(source_id,remote_artist_id) ON DELETE CASCADE,
 CHECK ((lease_owner IS NULL)=(lease_until IS NULL))
);

-- Track/album changes advance input revisions; membership and manual decisions
-- also change this signature. Unchanged catalog syncs do not schedule SQL work.
CREATE VIEW hirmos_recording_scan_inputs AS
 SELECT n.source_id,n.preferred_id remote_artist_id,
 md5(jsonb_build_array(n.member_ids,
   (SELECT jsonb_agg(jsonb_build_array(t.remote_track_id,t.artist_name,t.musicbrainz_recording_id) ORDER BY t.remote_track_id)
    FROM catalog_tracks t WHERE t.source_id=n.source_id AND t.remote_artist_id=ANY(n.member_ids) AND t.missing_since IS NULL),
   (SELECT jsonb_agg(jsonb_build_array(id,coalesce(r.revision,0)) ORDER BY id)
    FROM unnest(n.member_ids) id LEFT JOIN metadata_artist_input_revisions r
    ON r.source_id=n.source_id AND r.remote_artist_id=id),
   (SELECT jsonb_agg(jsonb_build_array(l.remote_artist_id,l.review_id,l.revision,l.state,l.effective_active,l.local_identity_revision) ORDER BY l.remote_artist_id)
    FROM metadata_artist_identity_links l WHERE l.source_id=n.source_id AND l.remote_artist_id=ANY(n.member_ids) AND l.namespace='musicbrainz'))::text) input_key
 FROM hirmos_artist_navigation n JOIN music_sources s ON s.id=n.source_id AND s.enabled
 JOIN catalog_artists a ON a.source_id=n.source_id AND a.remote_artist_id=n.preferred_id AND a.missing_since IS NULL
 WHERE n.remote_artist_id=n.preferred_id
 AND EXISTS(SELECT 1 FROM metadata_artist_identity_links l WHERE l.source_id=n.source_id
  AND l.remote_artist_id=ANY(n.member_ids) AND l.namespace='musicbrainz' AND l.state='confirmed' AND l.effective_active)
 AND EXISTS(SELECT 1 FROM catalog_tracks t WHERE t.source_id=n.source_id AND t.remote_artist_id=ANY(n.member_ids) AND t.missing_since IS NULL);
