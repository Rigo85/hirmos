ALTER TABLE metadata_enrichment_evidence
 ADD COLUMN last_diagnostic text CHECK(last_diagnostic ~ '^[a-z][a-z0-9_-]{0,79}$'),
 ADD COLUMN invalid_recheck_used boolean NOT NULL DEFAULT false;
