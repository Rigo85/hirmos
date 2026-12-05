-- Fetch eligibility follows the artist's actual inputs, independently of the
-- source-wide generation used to reject in-flight catalog races.
ALTER TABLE metadata_enrichment_evidence ADD COLUMN identity_input_fence jsonb
  CHECK (identity_input_fence IS NULL OR jsonb_typeof(identity_input_fence)='object');
