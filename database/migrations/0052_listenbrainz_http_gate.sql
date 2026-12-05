-- One durable budget for ListenBrainz API and Labs across Hirmos workers.
-- Existing MusicBrainz HTTP pacing remains independent; local SQL is unaffected.
ALTER TABLE metadata_http_gate DROP CONSTRAINT metadata_http_gate_provider_check;
ALTER TABLE metadata_http_gate ADD CONSTRAINT metadata_http_gate_provider_check
  CHECK (provider IN ('musicbrainz','listenbrainz'));
INSERT INTO metadata_http_gate(provider) VALUES ('listenbrainz');
