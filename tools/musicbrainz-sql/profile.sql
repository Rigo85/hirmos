-- Run explicitly in the dedicated imported MusicBrainz database, never Hirmos.
-- The application reader cannot install this profile. No global server settings.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15min';
SET LOCAL maintenance_work_mem = '32MB';
SET LOCAL max_parallel_maintenance_workers = 0;
SET LOCAL search_path = pg_catalog;
DO $$ BEGIN
 IF current_database() !~ '^hirmos_(musicbrainz|mb_test_[a-z0-9_]+)$' THEN
  RAISE EXCEPTION 'Expected a dedicated Hirmos MusicBrainz database';
 END IF;
 IF (SELECT count(*) FROM musicbrainz.replication_control WHERE current_schema_sequence=31
     AND current_replication_sequence IS NOT NULL)<>1 THEN RAISE EXCEPTION 'Incomplete or unsupported import'; END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS hirmos_mb_search;
CREATE FUNCTION hirmos_mb_search.key_v1(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
 SELECT trim(regexp_replace(lower(musicbrainz.musicbrainz_unaccent(
   replace(normalize(value,NFKD),'&',' and '))),'[^[:alnum:]]+',' ','g'))
$$;
CREATE FUNCTION hirmos_mb_search.album_key_v1(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
 SELECT regexp_replace(regexp_replace(hirmos_mb_search.key_v1(value),'\mvol\M','volume','g'),'\m0+([0-9]+)\M','\1','g')
$$;
CREATE INDEX hirmos_artist_name_v1 ON musicbrainz.artist(hirmos_mb_search.key_v1(name));
CREATE INDEX hirmos_artist_alias_v1 ON musicbrainz.artist_alias(hirmos_mb_search.key_v1(name));
CREATE INDEX hirmos_artist_credit_v1 ON musicbrainz.artist_credit_name(hirmos_mb_search.key_v1(name));
CREATE INDEX hirmos_release_name_v1 ON musicbrainz.release(hirmos_mb_search.album_key_v1(name));
CREATE TABLE hirmos_mb_search.profile (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 revision text NOT NULL, generation uuid NOT NULL DEFAULT gen_random_uuid(),
 schema_sequence integer NOT NULL, replication_sequence bigint NOT NULL,
 ready boolean NOT NULL DEFAULT false,
 function_hashes jsonb NOT NULL, index_hashes jsonb NOT NULL,
 collation_version text, installed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO hirmos_mb_search.profile(revision,schema_sequence,replication_sequence,ready,function_hashes,index_hashes,collation_version)
 SELECT 'mb-sql-v1',r.current_schema_sequence,r.current_replication_sequence,true,
 (SELECT jsonb_object_agg(p.oid::regprocedure::text,md5(pg_get_functiondef(p.oid))) FROM pg_proc p
   WHERE p.oid IN ('hirmos_mb_search.key_v1(text)'::regprocedure,'hirmos_mb_search.album_key_v1(text)'::regprocedure,
     'musicbrainz.musicbrainz_unaccent(text)'::regprocedure)),
 (SELECT jsonb_object_agg(c.relname,md5(pg_get_indexdef(c.oid))) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='musicbrainz' AND c.relname IN ('hirmos_artist_name_v1','hirmos_artist_alias_v1','hirmos_artist_credit_v1','hirmos_release_name_v1')),
 pg_database_collation_actual_version(d.oid)
 FROM musicbrainz.replication_control r CROSS JOIN pg_database d WHERE d.datname=current_database();
REVOKE ALL ON SCHEMA hirmos_mb_search FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA hirmos_mb_search FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA hirmos_mb_search FROM PUBLIC;
COMMIT;
ANALYZE musicbrainz.artist;
ANALYZE musicbrainz.artist_alias;
ANALYZE musicbrainz.artist_credit_name;
ANALYZE musicbrainz.release;
