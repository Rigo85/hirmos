-- One outbound MusicBrainz gate per Hirmos database, across sources/processes.
-- Network I/O never runs inside a SQL transaction. An expired owner cannot release
-- a newer permit; a crashed process leaves a bounded conservative recovery delay.
CREATE TABLE metadata_http_gate (
  provider text PRIMARY KEY CHECK (provider='musicbrainz'),
  next_at timestamptz NOT NULL DEFAULT '-infinity',
  owner uuid,
  lease_until timestamptz,
  CHECK ((owner IS NULL) = (lease_until IS NULL))
);
INSERT INTO metadata_http_gate(provider) VALUES ('musicbrainz');
