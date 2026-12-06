-- Public source text and its translation; never credentials. Publication remains
-- subject to the existing artist identity/revision and provider authorization.
CREATE TABLE metadata_biography_translations (
  cache_key text PRIMARY KEY CHECK (cache_key ~ '^[a-f0-9]{64}$'),
  provider text NOT NULL,
  provider_revision text NOT NULL,
  source_document jsonb NOT NULL,
  source_hash text NOT NULL CHECK (source_hash ~ '^[a-f0-9]{64}$'),
  source_language text NOT NULL,
  target_language text NOT NULL CHECK (target_language='en'),
  translated_text text,
  translated_at timestamptz,
  lease_owner uuid,
  lease_until timestamptz,
  last_failure text,
  credential_revision text,
  retry_at timestamptz NOT NULL DEFAULT '-infinity',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
  CHECK ((translated_text IS NULL) = (translated_at IS NULL)),
  CHECK (translated_text IS NULL OR length(btrim(translated_text)) BETWEEN 1 AND 200000)
);
CREATE TABLE metadata_translation_usage (
  provider text NOT NULL,
  usage_day date NOT NULL,
  reserved_characters integer NOT NULL CHECK (reserved_characters >= 0),
  attempts integer NOT NULL CHECK (attempts > 0),
  PRIMARY KEY(provider,usage_day)
);
-- Reservations count every dispatched attempt, including timeouts; an uncertain
-- upstream result must never refund a potentially billed request.
