-- Administrative diagnostics, separate from published metadata. No recipients
-- or channels are inferred by this migration.
CREATE TABLE metadata_review_passes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_id uuid NOT NULL REFERENCES music_sources(id) ON DELETE CASCADE,
 state text NOT NULL DEFAULT 'running' CHECK(state IN ('running','complete','partial')),
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(), closed_at timestamptz,
 summary jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX metadata_review_one_pass ON metadata_review_passes(source_id) WHERE state='running';
CREATE TABLE metadata_review_cases (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),source_id uuid NOT NULL, remote_artist_id text NOT NULL,provider text NOT NULL,
 state text NOT NULL CHECK(state IN ('resolved','data','technical')),reason text NOT NULL,
 fingerprint text NOT NULL,revision bigint NOT NULL DEFAULT 1,payload jsonb NOT NULL,
 first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(source_id,remote_artist_id,provider),
 FOREIGN KEY(source_id,remote_artist_id) REFERENCES catalog_artists(source_id,remote_artist_id) ON DELETE CASCADE
);
CREATE TABLE metadata_review_pass_items (
 pass_id uuid NOT NULL REFERENCES metadata_review_passes(id) ON DELETE CASCADE,
 job_id bigint NOT NULL REFERENCES background_jobs(id) ON DELETE CASCADE,
 case_id uuid REFERENCES metadata_review_cases(id) ON DELETE SET NULL,
 change text CHECK(change IN ('new','changed','resolved','reopened','unchanged')),
 terminal boolean NOT NULL DEFAULT false,payload jsonb,
 PRIMARY KEY(pass_id,job_id)
);
CREATE TABLE metadata_review_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),pass_id uuid NOT NULL REFERENCES metadata_review_passes(id) ON DELETE CASCADE,
 channel text NOT NULL CHECK(channel IN ('email','telegram')),destination_hash text NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','failed','uncertain')),
 attempts integer NOT NULL DEFAULT 0,available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 lease_id uuid,lease_until timestamptz,last_error text,sent_at timestamptz,
 UNIQUE(pass_id,channel,destination_hash)
);
