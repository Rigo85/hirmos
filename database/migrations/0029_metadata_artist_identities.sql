-- Explicit reviewed links, independent of providers. No links are inferred/backfilled.
CREATE TABLE metadata_artist_identity_reviews (
  request_id uuid PRIMARY KEY,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  source_id uuid NOT NULL,
  remote_artist_id text NOT NULL,
  namespace text NOT NULL CHECK (namespace ~ '^[a-z][a-z0-9-]{1,63}$'),
  external_id text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 500),
  revision bigint NOT NULL CHECK (revision > 0),
  action text NOT NULL CHECK (action IN ('confirm','revoke')),
  local_identity_revision text NOT NULL CHECK (local_identity_revision ~ '^[0-9a-f]{64}$'),
  catalog_revision bigint NOT NULL,
  reviewer text NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 200),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 4000),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence)='array'
    AND jsonb_array_length(evidence)<=50 AND (action='revoke' OR jsonb_array_length(evidence)>0)),
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (source_id,remote_artist_id,namespace,revision),
  UNIQUE (source_id,remote_artist_id,namespace,request_id,external_id,local_identity_revision),
  FOREIGN KEY (source_id,remote_artist_id) REFERENCES catalog_artists ON DELETE CASCADE
);

CREATE TABLE metadata_artist_identity_links (
  source_id uuid NOT NULL,
  remote_artist_id text NOT NULL,
  namespace text NOT NULL,
  external_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  local_identity_revision text NOT NULL CHECK (local_identity_revision ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('confirmed','revoked','needs_review')),
  review_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source_id,remote_artist_id,namespace),
  FOREIGN KEY (source_id,remote_artist_id,namespace,review_id,external_id,local_identity_revision)
    REFERENCES metadata_artist_identity_reviews(source_id,remote_artist_id,namespace,request_id,external_id,local_identity_revision) ON DELETE CASCADE
);
-- An external artist cannot silently merge two separate local identities.
CREATE UNIQUE INDEX metadata_artist_identity_external_unique
  ON metadata_artist_identity_links(source_id,namespace,external_id) WHERE state='confirmed';

CREATE TRIGGER enrichment_identity_link_gate BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
  ON metadata_artist_identity_links FOR EACH STATEMENT EXECUTE FUNCTION hirmos_enrichment_catalog_gate();
CREATE TRIGGER enrichment_identity_link_changed AFTER INSERT OR UPDATE OR DELETE
  ON metadata_artist_identity_links FOR EACH ROW EXECUTE FUNCTION hirmos_enrichment_catalog_changed();

-- Invalidate before changing/removing members, so the old group is still visible.
-- Returning to the old name/preference must not silently reactivate a stale review.
CREATE FUNCTION hirmos_invalidate_artist_identity_links() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  before_row jsonb;
  after_row jsonb;
  row_data jsonb;
  affected_ids text[];
  group_id uuid;
  source uuid;
BEGIN
  IF TG_OP<>'INSERT' THEN before_row:=to_jsonb(OLD); END IF;
  IF TG_OP<>'DELETE' THEN after_row:=to_jsonb(NEW); END IF;
  IF TG_TABLE_NAME='catalog_artists' AND TG_OP='UPDATE'
    AND (before_row->>'source_id',before_row->>'remote_artist_id',before_row->>'name',before_row->>'musicbrainz_artist_id',before_row->>'missing_since')
      IS NOT DISTINCT FROM
      (after_row->>'source_id',after_row->>'remote_artist_id',after_row->>'name',after_row->>'musicbrainz_artist_id',after_row->>'missing_since') THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='canonical_artist_members' AND TG_OP='UPDATE'
    AND before_row-ARRAY['updated_at','created_at'] IS NOT DISTINCT FROM after_row-ARRAY['updated_at','created_at'] THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='canonical_artists' AND TG_OP='UPDATE'
    AND before_row-ARRAY['updated_at','created_at'] IS NOT DISTINCT FROM after_row-ARRAY['updated_at','created_at'] THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='music_sources' THEN
    IF TG_OP='UPDATE' AND (before_row->>'adapter_type',before_row->>'base_url')
      IS DISTINCT FROM (after_row->>'adapter_type',after_row->>'base_url') THEN
      EXECUTE format('UPDATE %I.metadata_artist_identity_links SET state=''needs_review'',revision=revision+1,updated_at=clock_timestamp()
        WHERE source_id=$1 AND state=''confirmed''',TG_TABLE_SCHEMA) USING OLD.id;
    END IF;
  ELSE
    FOREACH row_data IN ARRAY ARRAY[before_row,after_row] LOOP
      IF row_data IS NULL THEN CONTINUE; END IF;
      source:=(row_data->>'source_id')::uuid;
      group_id:=CASE WHEN TG_TABLE_NAME='canonical_artists' THEN (row_data->>'id')::uuid
        ELSE (row_data->>'canonical_artist_id')::uuid END;
      IF group_id IS NOT NULL THEN
        EXECUTE format('UPDATE %1$I.metadata_artist_identity_links l SET state=''needs_review'',revision=revision+1,updated_at=clock_timestamp()
          WHERE state=''confirmed'' AND EXISTS(SELECT 1 FROM %1$I.canonical_artist_members m
            WHERE m.canonical_artist_id=$1 AND m.source_id=l.source_id AND m.remote_artist_id=l.remote_artist_id)',TG_TABLE_SCHEMA) USING group_id;
      END IF;
      IF row_data->>'remote_artist_id' IS NOT NULL THEN
        EXECUTE format('SELECT array_agg(DISTINCT id) FROM (
          SELECT $2 AS id UNION SELECT sibling.remote_artist_id FROM %1$I.canonical_artist_members m
          JOIN %1$I.canonical_artist_members sibling ON sibling.canonical_artist_id=m.canonical_artist_id AND sibling.source_id=m.source_id
          WHERE m.source_id=$1 AND m.remote_artist_id=$2) members',TG_TABLE_SCHEMA)
          INTO affected_ids USING source,row_data->>'remote_artist_id';
        EXECUTE format('UPDATE %I.metadata_artist_identity_links SET state=''needs_review'',revision=revision+1,updated_at=clock_timestamp()
          WHERE source_id=$1 AND remote_artist_id=ANY($2) AND state=''confirmed''',TG_TABLE_SCHEMA) USING source,affected_ids;
      END IF;
    END LOOP;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
DO $$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY['catalog_artists','canonical_artist_members','canonical_artists','music_sources'] LOOP
    EXECUTE format('CREATE TRIGGER enrichment_identity_invalidation BEFORE UPDATE OR DELETE ON %I
      FOR EACH ROW EXECUTE FUNCTION hirmos_invalidate_artist_identity_links()',name);
    -- AFTER INSERT excludes failed/no-op INSERT branches of normal catalog upserts.
    EXECUTE format('CREATE TRIGGER enrichment_identity_insertion AFTER INSERT ON %I
      FOR EACH ROW EXECUTE FUNCTION hirmos_invalidate_artist_identity_links()',name);
  END LOOP;
END $$;
