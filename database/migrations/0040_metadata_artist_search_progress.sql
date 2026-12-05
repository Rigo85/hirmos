-- Diagnostic/continuation state is not an identity confirmation.
CREATE TABLE metadata_artist_search_progress (
  source_id uuid NOT NULL,
  remote_artist_id text NOT NULL,
  context_key text NOT NULL CHECK(context_key ~ '^[0-9a-f]{64}$'),
  revision bigint NOT NULL DEFAULT 1,
  state jsonb NOT NULL CHECK(jsonb_typeof(state)='object'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(source_id,remote_artist_id,context_key),
  FOREIGN KEY(source_id,remote_artist_id) REFERENCES catalog_artists ON DELETE CASCADE
);
