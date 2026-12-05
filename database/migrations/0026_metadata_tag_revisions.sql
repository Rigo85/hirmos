-- Publish only against the revision observed before the provider fetch.
-- Additive: preserve all historical evidence and cache dates.
ALTER TABLE metadata_provider_cache
  ADD COLUMN revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0);
