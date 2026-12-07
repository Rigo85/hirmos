-- Opt-in connections are generations: reconnect never replays the old outbox.
CREATE TABLE listenbrainz_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username text NOT NULL,
  token_ciphertext bytea,
  key_version integer NOT NULL,
  enabled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disconnected_at timestamptz,
  suspended boolean NOT NULL DEFAULT false,
  CHECK ((disconnected_at IS NULL) = (token_ciphertext IS NOT NULL))
);
CREATE UNIQUE INDEX listenbrainz_current_user ON listenbrainz_connections(user_id) WHERE disconnected_at IS NULL;
-- Existing executions deliberately have no start: never export old activity.
ALTER TABLE playback_activity_instances ADD COLUMN started_at timestamptz;
CREATE TABLE listenbrainz_listens (
  connection_id uuid NOT NULL REFERENCES listenbrainz_connections(id) ON DELETE CASCADE,
  origin text NOT NULL CHECK (origin IN ('online','offline')),
  execution_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  heard_ms bigint NOT NULL CHECK (heard_ms >= 0),
  threshold_ms integer NOT NULL CHECK (threshold_ms > 0),
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'collecting' CHECK (state IN ('collecting','pending','sending','sent','held','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 8),
  eligible_at timestamptz,
  next_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_owner uuid,
  lease_until timestamptz,
  last_error text,
  sent_at timestamptz,
  PRIMARY KEY(connection_id,origin,execution_id),
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);
CREATE INDEX listenbrainz_pending ON listenbrainz_listens(next_at) WHERE state IN ('pending','sending');
