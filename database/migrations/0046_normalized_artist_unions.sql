-- ADR 0041: artist-only, reversible local name normalization. Never track IDs.
-- Code changes must also invalidate parked SQL decisions without pretending
-- that the physical MusicBrainz snapshot changed.
ALTER TABLE metadata_enrichment_providers ADD COLUMN implementation_revision text;
ALTER TABLE canonical_artist_members DROP CONSTRAINT canonical_artist_members_linked_by_check;
ALTER TABLE canonical_artist_members ADD CHECK (linked_by IN ('musicbrainz','manual','import','normalized-name'));
ALTER TABLE metadata_artist_identity_suspensions DROP CONSTRAINT metadata_artist_identity_suspensions_reason_check;
ALTER TABLE metadata_artist_identity_suspensions ADD CHECK
 (reason IN ('automatic-unconfirmed','automatic-reference-changed','normalized-union'));

CREATE TABLE artist_union_separations (
 source_id uuid NOT NULL REFERENCES music_sources(id) ON DELETE CASCADE,
 left_id text NOT NULL,right_id text NOT NULL,reviewer text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(source_id,left_id,right_id),CHECK(left_id COLLATE "C" < right_id COLLATE "C")
);
CREATE TABLE artist_union_audit (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),source_id uuid NOT NULL REFERENCES music_sources(id),
 canonical_id uuid NOT NULL,normalized_key text NOT NULL,policy text NOT NULL,
 members_before jsonb NOT NULL,members_after jsonb NOT NULL,
 reversed_at timestamptz,reviewer text,created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE artist_union_proposals (
 source_id uuid NOT NULL REFERENCES music_sources(id) ON DELETE CASCADE,
 left_id text NOT NULL,right_id text NOT NULL,reason text NOT NULL,evidence jsonb NOT NULL,
 active boolean NOT NULL DEFAULT true,updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(source_id,left_id,right_id,reason),CHECK(left_id COLLATE "C" < right_id COLLATE "C")
);
