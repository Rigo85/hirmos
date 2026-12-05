CREATE TABLE metadata_artist_identity_corrections (
  request_id uuid PRIMARY KEY,
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
