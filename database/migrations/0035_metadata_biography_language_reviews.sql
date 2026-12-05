-- Optional, reviewed language exceptions. No provider may write these decisions.
CREATE TABLE metadata_biography_language_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id uuid NOT NULL UNIQUE,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  source_id uuid NOT NULL,
  remote_artist_id text NOT NULL,
  identity_hash text NOT NULL CHECK (identity_hash ~ '^[0-9a-f]{64}$'),
  language text CHECK (language = 'en'),
  reviewer text NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 200),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 4000),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) BETWEEN 1 AND 20),
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (source_id,remote_artist_id) REFERENCES metadata_enrichment_targets(source_id,remote_artist_id) ON DELETE CASCADE
);
CREATE INDEX metadata_biography_language_reviews_target
  ON metadata_biography_language_reviews(source_id,remote_artist_id,id DESC);
