-- Additive staging store. Existing catalog/tag/image/top-song writers are unchanged.
-- Do not activate publication until those writers participate in context revisions.
CREATE TABLE metadata_enrichment_providers (
  source_id uuid NOT NULL REFERENCES music_sources(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,63}$'),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  configuration_revision text NOT NULL CHECK (length(configuration_revision) BETWEEN 1 AND 200),
  capabilities text[] NOT NULL CHECK (cardinality(capabilities) > 0 AND
    capabilities <@ ARRAY['identity','biography','image','genres','related','popular']::text[]),
  fetch_enabled boolean NOT NULL,
  allowed_origins text[] NOT NULL DEFAULT '{}',
  blocked_reason text CHECK (blocked_reason IN ('authorization','configuration','rate_limited')),
  retry_at timestamptz,
  PRIMARY KEY (source_id, provider)
);

CREATE TABLE metadata_enrichment_targets (
  source_id uuid NOT NULL,
  remote_artist_id text NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  context jsonb NOT NULL CHECK (jsonb_typeof(context) = 'object'),
  identity_hash text NOT NULL CHECK (identity_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (source_id, remote_artist_id),
  FOREIGN KEY (source_id, remote_artist_id)
    REFERENCES catalog_artists(source_id, remote_artist_id) ON DELETE CASCADE
);

CREATE TABLE metadata_enrichment_evidence (
  source_id uuid NOT NULL,
  remote_artist_id text NOT NULL,
  provider text NOT NULL,
  capability text NOT NULL CHECK (capability IN ('identity','biography','image','genres','related','popular')),
  context_key text NOT NULL CHECK (context_key ~ '^[0-9a-f]{64}$'),
  attempt_id uuid,
  attempt_target_revision bigint,
  attempt_provider_revision bigint,
  attempt_deadline timestamptz,
  last_attempt_at timestamptz,
  last_outcome text CHECK (last_outcome IN ('pending','found','empty','unresolved','failed','unsupported','disabled','policy_blocked')),
  last_reason text,
  next_attempt_at timestamptz,
  positive jsonb CHECK (positive IS NULL OR jsonb_typeof(positive) = 'object'),
  positive_identity_hash text,
  last_success_at timestamptz,
  positive_expires_at timestamptz,
  CHECK ((positive IS NULL AND positive_identity_hash IS NULL AND last_success_at IS NULL AND positive_expires_at IS NULL)
    OR (positive IS NOT NULL AND positive_identity_hash IS NOT NULL AND positive_identity_hash ~ '^[0-9a-f]{64}$'
      AND last_success_at IS NOT NULL AND positive_expires_at IS NOT NULL)),
  PRIMARY KEY (source_id, remote_artist_id, provider, capability, context_key),
  FOREIGN KEY (source_id, remote_artist_id) REFERENCES metadata_enrichment_targets ON DELETE CASCADE,
  FOREIGN KEY (source_id, provider) REFERENCES metadata_enrichment_providers ON DELETE CASCADE
);

-- One authority per field. Initially only biography has a publisher; raw rankings
-- cannot be inserted here through the repository's public methods.
CREATE TABLE metadata_enrichment_selections (
  source_id uuid NOT NULL,
  remote_artist_id text NOT NULL,
  capability text NOT NULL CHECK (capability IN ('biography','image','genres','related','popular')),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  identity_hash text NOT NULL CHECK (identity_hash ~ '^[0-9a-f]{64}$'),
  selected jsonb NOT NULL CHECK (jsonb_typeof(selected) = 'object'),
  published_at timestamptz NOT NULL DEFAULT now(),
  publication_paused boolean NOT NULL DEFAULT false,
  previous jsonb,
  previous_identity_hash text,
  previous_until timestamptz,
  CHECK ((previous IS NULL AND previous_identity_hash IS NULL AND previous_until IS NULL)
    OR (previous IS NOT NULL AND jsonb_typeof(previous) = 'object' AND previous_identity_hash IS NOT NULL
      AND previous_identity_hash ~ '^[0-9a-f]{64}$' AND previous_until IS NOT NULL)),
  PRIMARY KEY (source_id, remote_artist_id, capability),
  FOREIGN KEY (source_id, remote_artist_id) REFERENCES metadata_enrichment_targets ON DELETE CASCADE
);
