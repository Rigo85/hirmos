-- One active representative, independent from membership and manual authority.
CREATE FUNCTION hirmos_artist_spaces(value text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT btrim(regexp_replace(value, U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+', ' ', 'g'))
$$;
-- NFD leaves Latin/Greek base letters followed by their combining accents.
-- Other scripts keep their marks (dakuten, vowel signs, Cyrillic letters, etc.).
CREATE FUNCTION hirmos_artist_diacritics(value text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT regexp_replace(normalize(value,NFD) COLLATE "C",
   '([A-Za-zªºÀ-ÖØ-öø-ʸˠ-ˤͰ-ͳ͵-ͷͺ-ͽͿ΄ΆΈ-ΊΌΎ-ΡΣ-ϡϰ-Ͽᴀ-ᴪᴬ-ᵷᵹ-ᶿḀ-ἕἘ-Ἕἠ-ὅὈ-Ὅὐ-ὗὙὛὝὟ-ώᾀ-ᾴᾶ-ῄῆ-ΐῖ-Ί῝-`ῲ-ῴῶ-῾ⁱⁿₐ-ₜΩK-ÅℲⅎⅠ-ↈⱠ-ⱿꜢ-ꞇꞋ-Ƛ꟱-ꟿꬰ-ꭚꭜ-ꭩﬀ-ﬆＡ-Ｚａ-ｚ𐅀-𐆎𐆠𐞀-𐞅𐞇-𐞰𐞲-𐞺𝈀-𝉅𝼀-𝼞𝼥-𝼪])[̀-ͯ]+', '\1', 'g')
$$;
CREATE FUNCTION hirmos_artist_union_key(value text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT hirmos_artist_spaces(replace(lower(hirmos_artist_diacritics(value)), U&'\03C2', U&'\03C3'))
$$;
CREATE VIEW hirmos_artist_navigation AS
 WITH members AS MATERIALIZED (
  SELECT a.source_id,a.remote_artist_id,a.name,a.missing_since,m.canonical_artist_id,m.linked_by,
   COALESCE(m.preferred_for_navigation,false) preferred,
   COALESCE('group:'||m.canonical_artist_id::text,'artist:'||a.remote_artist_id) group_key
  FROM catalog_artists a LEFT JOIN canonical_artist_members m USING(source_id,remote_artist_id)
 ), groups AS MATERIALIZED (
  SELECT source_id,group_key,array_agg(remote_artist_id ORDER BY remote_artist_id COLLATE "C") member_ids,
   bool_or(linked_by='normalized-name' OR preferred) choose_one
  FROM members GROUP BY source_id,group_key
 ), ranked AS MATERIALIZED (
  SELECT m.*,row_number() OVER(PARTITION BY source_id,group_key ORDER BY
   (preferred AND linked_by<>'normalized-name') DESC,
   (name=hirmos_artist_spaces(name)) DESC,
   (length(normalize(name,NFD))-length(hirmos_artist_diacritics(name))) DESC,
   (name=upper(name) AND name<>lower(name)),remote_artist_id COLLATE "C") position
  FROM members m WHERE missing_since IS NULL
 ) SELECT m.source_id,m.remote_artist_id,m.canonical_artist_id,m.group_key,g.member_ids,
  CASE WHEN g.choose_one THEN r.remote_artist_id WHEN m.missing_since IS NULL THEN m.remote_artist_id END preferred_id
 FROM members m JOIN groups g USING(source_id,group_key)
 LEFT JOIN ranked r ON r.source_id=m.source_id AND r.group_key=m.group_key AND r.position=1;

-- Pauses belong to members, survive splits, and block every current group peer.
CREATE TABLE metadata_artist_pauses (
 source_id uuid NOT NULL REFERENCES music_sources(id),remote_artist_id text NOT NULL,provider text NOT NULL,
 reviewer text NOT NULL,active boolean NOT NULL DEFAULT true,updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(source_id,remote_artist_id,provider)
);
CREATE TABLE artist_group_actions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),source_id uuid NOT NULL REFERENCES music_sources(id),
 action text NOT NULL,reviewer text NOT NULL,members text[] NOT NULL,payload jsonb NOT NULL DEFAULT '{}',
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION hirmos_artist_member_ids(s uuid,a text) RETURNS text[] LANGUAGE sql STABLE AS $$
 SELECT COALESCE((SELECT array_agg(peer.remote_artist_id ORDER BY peer.remote_artist_id COLLATE "C")
  FROM canonical_artist_members origin JOIN canonical_artist_members peer USING(source_id,canonical_artist_id)
  WHERE origin.source_id=s AND origin.remote_artist_id=a),ARRAY[a])
$$;
CREATE FUNCTION hirmos_metadata_paused(s uuid,a text,p text) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM metadata_artist_pauses pause WHERE pause.source_id=s AND pause.provider=p AND pause.active
  AND (pause.remote_artist_id=a OR EXISTS(SELECT 1 FROM canonical_artist_members origin
   JOIN canonical_artist_members peer USING(source_id,canonical_artist_id)
   WHERE origin.source_id=s AND origin.remote_artist_id=a AND peer.remote_artist_id=pause.remote_artist_id)))
$$;
INSERT INTO metadata_artist_pauses(source_id,remote_artist_id,provider,reviewer)
 SELECT DISTINCT (j.payload->>'sourceId')::uuid,member.id,j.payload->>'provider','operator:existing-pause'
 FROM background_jobs j CROSS JOIN LATERAL unnest(hirmos_artist_member_ids(
  (j.payload->>'sourceId')::uuid,j.payload->>'remoteId')) member(id)
 WHERE j.kind='metadata_enrichment' AND j.last_error_code='operator_paused' ON CONFLICT DO NOTHING;
CREATE FUNCTION hirmos_capture_artist_pause() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.kind='metadata_enrichment' AND NEW.last_error_code='operator_paused' THEN
  INSERT INTO metadata_artist_pauses(source_id,remote_artist_id,provider,reviewer)
   SELECT (NEW.payload->>'sourceId')::uuid,id,NEW.payload->>'provider','operator:job-pause'
   FROM unnest(hirmos_artist_member_ids((NEW.payload->>'sourceId')::uuid,NEW.payload->>'remoteId')) id
   ON CONFLICT(source_id,remote_artist_id,provider) DO UPDATE SET active=true,updated_at=clock_timestamp();
 END IF;RETURN NEW;
END $$;
CREATE TRIGGER hirmos_capture_artist_pause AFTER INSERT OR UPDATE ON background_jobs
 FOR EACH ROW EXECUTE FUNCTION hirmos_capture_artist_pause();

-- Original receipts are immutable. This ledger authorizes their projection over
-- automatic membership changes without manufacturing a new operator review.
CREATE TABLE metadata_manual_identity_grants (
 review_id uuid PRIMARY KEY REFERENCES metadata_artist_identity_reviews(request_id) ON DELETE CASCADE,
 source_id uuid NOT NULL,origin_id text NOT NULL,namespace text NOT NULL,external_id text NOT NULL,
 base_members text[] NOT NULL,valid boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX metadata_manual_identity_grants_active_origin
 ON metadata_manual_identity_grants(source_id,origin_id) WHERE valid;
INSERT INTO metadata_manual_identity_grants(review_id,source_id,origin_id,namespace,external_id,base_members)
 SELECT l.review_id,l.source_id,l.remote_artist_id,l.namespace,l.external_id,
  COALESCE((SELECT array_agg(m.remote_artist_id ORDER BY m.remote_artist_id COLLATE "C") FROM canonical_artist_members origin
   JOIN canonical_artist_members m USING(source_id,canonical_artist_id) WHERE origin.source_id=l.source_id
    AND origin.remote_artist_id=l.remote_artist_id AND origin.linked_by<>'normalized-name' AND m.linked_by<>'normalized-name'),ARRAY[l.remote_artist_id])
 FROM metadata_artist_identity_links l JOIN metadata_artist_identity_reviews r ON r.request_id=l.review_id
 WHERE l.state='confirmed' AND r.reviewer NOT LIKE 'automatic:%';
CREATE TABLE metadata_manual_projection_events (
 review_id uuid NOT NULL REFERENCES metadata_artist_identity_reviews(request_id) ON DELETE CASCADE,source_id uuid NOT NULL,
 representative_id text NOT NULL,identity_revision text NOT NULL,members text[] NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(review_id,representative_id,identity_revision)
);
ALTER TABLE metadata_artist_identity_links ADD COLUMN effective_active boolean NOT NULL DEFAULT true;
DROP INDEX metadata_artist_identity_external_unique;
CREATE UNIQUE INDEX metadata_artist_identity_external_unique ON metadata_artist_identity_links(source_id,namespace,external_id)
 WHERE state='confirmed' AND effective_active;

-- Proposal rejections are durable pair decisions; display state is not a refusal.
ALTER TABLE artist_union_separations ADD COLUMN reason text NOT NULL DEFAULT 'separated';
ALTER TABLE artist_union_audit ADD COLUMN display_name_before text, ADD COLUMN display_name_after text;
CREATE FUNCTION hirmos_artist_union_denied(s uuid,a text,b text) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM artist_union_separations d WHERE d.source_id=s AND
  ((d.left_id=ANY(hirmos_artist_member_ids(s,a))
    AND d.right_id=ANY(hirmos_artist_member_ids(s,b)))
   OR (d.right_id=ANY(hirmos_artist_member_ids(s,a))
    AND d.left_id=ANY(hirmos_artist_member_ids(s,b)))))
$$;
CREATE TABLE artist_union_scan_state(source_id uuid PRIMARY KEY REFERENCES music_sources(id),fingerprint text NOT NULL);

CREATE FUNCTION hirmos_invalidate_identity_set(s uuid,ids text[],keep_manual boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF NOT keep_manual THEN UPDATE metadata_manual_identity_grants SET valid=false WHERE source_id=s AND origin_id=ANY(ids) AND valid; END IF;
 UPDATE metadata_artist_identity_links l SET state='needs_review',revision=revision+1,updated_at=clock_timestamp()
 WHERE l.source_id=s AND l.remote_artist_id=ANY(ids) AND l.state='confirmed'
 AND NOT (keep_manual AND EXISTS(SELECT 1 FROM metadata_manual_identity_grants g WHERE g.review_id=l.review_id AND g.valid));
END $$;
CREATE OR REPLACE FUNCTION hirmos_invalidate_artist_identity_links() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE before_row jsonb;after_row jsonb;row_data jsonb;ids text[];group_id uuid;s uuid;keep_manual boolean:=false;
BEGIN
 IF TG_OP<>'INSERT' THEN before_row:=to_jsonb(OLD);END IF;
 IF TG_OP<>'DELETE' THEN after_row:=to_jsonb(NEW);END IF;
 IF TG_OP='UPDATE' AND TG_TABLE_NAME='catalog_artists' AND
  (before_row->>'source_id',before_row->>'remote_artist_id',before_row->>'name',before_row->>'musicbrainz_artist_id',before_row->>'missing_since') IS NOT DISTINCT FROM
  (after_row->>'source_id',after_row->>'remote_artist_id',after_row->>'name',after_row->>'musicbrainz_artist_id',after_row->>'missing_since') THEN RETURN NEW;END IF;
 IF TG_OP='UPDATE' AND TG_TABLE_NAME IN ('canonical_artist_members','canonical_artists') AND
  before_row-ARRAY['updated_at','created_at'] IS NOT DISTINCT FROM after_row-ARRAY['updated_at','created_at'] THEN RETURN NEW;END IF;
 keep_manual:=COALESCE(current_setting('hirmos.union_change',true),'')='automatic' AND TG_TABLE_NAME='canonical_artist_members';
 IF TG_OP='UPDATE' AND TG_TABLE_NAME='catalog_artists' THEN
  keep_manual:=(before_row->>'source_id',before_row->>'remote_artist_id',hirmos_artist_union_key(before_row->>'name'),before_row->>'musicbrainz_artist_id') IS NOT DISTINCT FROM
   (after_row->>'source_id',after_row->>'remote_artist_id',hirmos_artist_union_key(after_row->>'name'),after_row->>'musicbrainz_artist_id')
   AND EXISTS(SELECT 1 FROM canonical_artist_members a JOIN canonical_artist_members b USING(source_id,canonical_artist_id)
    WHERE a.source_id=OLD.source_id AND a.remote_artist_id=OLD.remote_artist_id AND b.linked_by='normalized-name');
 END IF;
 IF TG_TABLE_NAME='music_sources' THEN
  IF TG_OP='UPDATE' AND (before_row->>'adapter_type',before_row->>'base_url') IS DISTINCT FROM (after_row->>'adapter_type',after_row->>'base_url') THEN
   SELECT array_agg(remote_artist_id) INTO ids FROM catalog_artists WHERE source_id=OLD.id;
   PERFORM hirmos_invalidate_identity_set(OLD.id,ids,false);
  END IF;
 ELSE
  FOREACH row_data IN ARRAY ARRAY[before_row,after_row] LOOP
   IF row_data IS NULL THEN CONTINUE;END IF;s:=(row_data->>'source_id')::uuid;
   group_id:=CASE WHEN TG_TABLE_NAME='canonical_artists' THEN (row_data->>'id')::uuid ELSE (row_data->>'canonical_artist_id')::uuid END;
   IF group_id IS NOT NULL THEN
    FOR s IN SELECT DISTINCT source_id FROM canonical_artist_members WHERE canonical_artist_id=group_id LOOP
     SELECT array_agg(remote_artist_id) INTO ids FROM canonical_artist_members WHERE source_id=s AND canonical_artist_id=group_id;
     PERFORM hirmos_invalidate_identity_set(s,ids,keep_manual);
    END LOOP;
   END IF;
   s:=(row_data->>'source_id')::uuid;
   IF row_data->>'remote_artist_id' IS NOT NULL THEN
    PERFORM hirmos_invalidate_identity_set(s,hirmos_artist_member_ids(s,row_data->>'remote_artist_id'),keep_manual);
   END IF;
  END LOOP;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD;ELSE RETURN NEW;END IF;
END $$;
-- Activity needs only existence, not a ranked display name. Keep this equivalent
-- to preferred_id IS NOT NULL without evaluating the whole navigation view.
CREATE FUNCTION hirmos_artist_is_active(s uuid,a text) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM catalog_artists artist WHERE artist.source_id=s AND artist.remote_artist_id=a
  AND (artist.missing_since IS NULL OR EXISTS(
   SELECT 1 FROM canonical_artist_members origin
    JOIN canonical_artist_members peer USING(source_id,canonical_artist_id)
    JOIN catalog_artists other ON other.source_id=peer.source_id AND other.remote_artist_id=peer.remote_artist_id
   WHERE origin.source_id=s AND origin.remote_artist_id=a
   HAVING bool_or(other.missing_since IS NULL)
    AND bool_or(peer.linked_by='normalized-name' OR peer.preferred_for_navigation))))
$$;
CREATE FUNCTION hirmos_refresh_manual_activity_for(s uuid,ids text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE l record;live boolean;conflict boolean;
BEGIN
 FOR l IN SELECT link.* FROM metadata_artist_identity_links link JOIN metadata_manual_identity_grants g ON g.review_id=link.review_id
  WHERE g.valid AND g.source_id=s AND g.origin_id=ANY(ids) AND link.state='confirmed'
  ORDER BY link.source_id,link.remote_artist_id,link.namespace LOOP
  live:=hirmos_artist_is_active(l.source_id,l.remote_artist_id);
  SELECT EXISTS(SELECT 1 FROM metadata_artist_identity_links other WHERE other.source_id=l.source_id AND other.namespace=l.namespace
   AND other.external_id=l.external_id AND other.state='confirmed' AND other.effective_active AND other.remote_artist_id<>l.remote_artist_id) INTO conflict;
  IF live AND NOT l.effective_active AND conflict THEN
   UPDATE metadata_manual_identity_grants SET valid=false WHERE review_id=l.review_id;
   UPDATE metadata_artist_identity_links SET state='needs_review',revision=revision+1 WHERE source_id=l.source_id AND remote_artist_id=l.remote_artist_id AND namespace=l.namespace;
  ELSIF live IS DISTINCT FROM l.effective_active THEN
   UPDATE metadata_artist_identity_links SET effective_active=live,revision=revision+1 WHERE source_id=l.source_id AND remote_artist_id=l.remote_artist_id AND namespace=l.namespace;
  END IF;
 END LOOP;
END $$;

-- Transition tables bound this work to changed groups, once per statement.
-- Include OLD membership: a move/deletion must also refresh the group left behind.
CREATE FUNCTION hirmos_refresh_manual_activity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE columns text;changed text;peers text;scope record;
BEGIN
 IF TG_TABLE_NAME='catalog_artists' THEN
  columns:='source_id,remote_artist_id,missing_since IS NULL AS live';
  peers:='SELECT peer.source_id,peer.remote_artist_id FROM changed c
   JOIN canonical_artist_members origin USING(source_id,remote_artist_id)
   JOIN canonical_artist_members peer USING(source_id,canonical_artist_id)';
 ELSE
  columns:='source_id,remote_artist_id,canonical_artist_id,linked_by,preferred_for_navigation';
  peers:='SELECT peer.source_id,peer.remote_artist_id FROM changed c
   JOIN canonical_artist_members peer USING(source_id,canonical_artist_id)';
 END IF;
 IF TG_OP='INSERT' THEN changed:='SELECT '||columns||' FROM new_rows';
 ELSIF TG_OP='DELETE' THEN changed:='SELECT '||columns||' FROM old_rows';
 ELSE
  changed:='(SELECT '||columns||' FROM old_rows EXCEPT SELECT '||columns||' FROM new_rows)
   UNION (SELECT '||columns||' FROM new_rows EXCEPT SELECT '||columns||' FROM old_rows)';
 END IF;
 FOR scope IN EXECUTE 'WITH changed AS MATERIALIZED ('||changed||'), affected AS (
   SELECT source_id,remote_artist_id FROM changed UNION '||peers||')
   SELECT source_id,array_agg(remote_artist_id ORDER BY remote_artist_id COLLATE "C") ids
   FROM affected GROUP BY source_id ORDER BY source_id'
 LOOP
  PERFORM hirmos_refresh_manual_activity_for(scope.source_id,scope.ids);
 END LOOP;
 RETURN NULL;
END $$;
DO $$ DECLARE table_name text; BEGIN
 FOREACH table_name IN ARRAY ARRAY['catalog_artists','canonical_artist_members'] LOOP
  EXECUTE format('CREATE TRIGGER hirmos_manual_activity_insert AFTER INSERT ON %I
   REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION hirmos_refresh_manual_activity()',table_name);
  EXECUTE format('CREATE TRIGGER hirmos_manual_activity_update AFTER UPDATE ON %I
   REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION hirmos_refresh_manual_activity()',table_name);
  EXECUTE format('CREATE TRIGGER hirmos_manual_activity_delete AFTER DELETE ON %I
   REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION hirmos_refresh_manual_activity()',table_name);
 END LOOP;
END $$;

-- Read-side and GC continuity before a new representative is materialized.
-- Only a still-current manual receipt can authorize an older selection.
CREATE VIEW hirmos_preserved_artist_metadata AS
 SELECT DISTINCT g.source_id,n.preferred_id,s.capability,s.remote_artist_id,s.identity_hash,s.selected
 FROM metadata_manual_identity_grants g
 JOIN metadata_artist_identity_links l ON l.review_id=g.review_id AND l.state='confirmed' AND l.effective_active
 JOIN hirmos_artist_navigation n ON n.source_id=g.source_id AND n.remote_artist_id=g.origin_id
 JOIN metadata_enrichment_targets t ON t.source_id=g.source_id
 JOIN metadata_enrichment_selections s ON s.source_id=t.source_id AND s.remote_artist_id=t.remote_artist_id AND s.identity_hash=t.identity_hash
 WHERE g.valid AND g.namespace='musicbrainz' AND n.preferred_id IS NOT NULL AND g.base_members<@n.member_ids
  AND s.capability IN ('image','biography') AND EXISTS(SELECT 1 FROM jsonb_array_elements(t.context->'confirmedIdentities') i
   WHERE i->>'authority'='manual' AND i->'reference'->>'namespace'='musicbrainz' AND i->'reference'->>'id'=g.external_id
    AND (i->'evidenceIds') ? ('review:'||g.review_id::text));
