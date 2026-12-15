-- Keep accepted listening independent from optional recording enrichment.
ALTER TABLE listenbrainz_listens
  ADD COLUMN source_id uuid,
  ADD COLUMN remote_track_id text,
  ADD COLUMN track_fingerprint text,
  ADD COLUMN payload_frozen_at timestamptz,
  ADD COLUMN metadata_outcome text,
  ADD COLUMN first_dispatch_at timestamptz,
  ADD COLUMN local_failures integer NOT NULL DEFAULT 0 CHECK (local_failures >= 0),
  ADD COLUMN uncertain boolean NOT NULL DEFAULT false;
-- Existing payloads are historical snapshots, even when never dispatched.
UPDATE listenbrainz_listens SET payload_frozen_at=clock_timestamp(),
  metadata_outcome='legacy_frozen',first_dispatch_at=CASE WHEN attempts>0 THEN eligible_at END;
CREATE FUNCTION hirmos_preserve_listen_payload() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.payload_frozen_at IS NOT NULL AND
    (NEW.payload IS DISTINCT FROM OLD.payload OR NEW.payload_frozen_at IS NULL) THEN
    RAISE EXCEPTION 'A prepared listening payload is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER preserve_listen_payload BEFORE UPDATE ON listenbrainz_listens
  FOR EACH ROW EXECUTE FUNCTION hirmos_preserve_listen_payload();

CREATE TABLE listenbrainz_recovery_receipts (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  connection_id uuid NOT NULL REFERENCES listenbrainz_connections(id) ON DELETE CASCADE,
  action text NOT NULL CHECK(action IN ('retry','credential')),
  affected integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(user_id,request_id)
);

-- One failed account must not stall the ordered activity of other accounts.
CREATE TABLE playback_projection_retries (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  failures integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX playback_activity_pending_user ON playback_activity_outbox(user_id,id)
  WHERE processed_at IS NULL;

-- A dispatched permit whose completion cannot be persisted must fail closed.
ALTER TABLE metadata_http_gate ADD COLUMN dispatch_started boolean NOT NULL DEFAULT false;
CREATE TABLE metadata_http_gate_recoveries (
  id uuid PRIMARY KEY,
  provider text NOT NULL,
  previous_owner uuid NOT NULL,
  recovered_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE background_jobs ADD COLUMN local_failures integer NOT NULL DEFAULT 0;
ALTER TABLE metadata_recording_scans ADD COLUMN local_failures integer NOT NULL DEFAULT 0;
