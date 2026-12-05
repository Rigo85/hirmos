-- Materialize the eligible manual grants before joining derived selections.
-- The former view repeatedly expanded the complete navigation view for each
-- selection/cache row. Preserve exactly the same authority and membership rules.
CREATE OR REPLACE VIEW hirmos_preserved_artist_metadata AS
 WITH grants AS MATERIALIZED (
  SELECT g.source_id,g.review_id,g.external_id,n.preferred_id
  FROM metadata_manual_identity_grants g
  JOIN metadata_artist_identity_links l ON l.review_id=g.review_id AND l.state='confirmed' AND l.effective_active
  JOIN hirmos_artist_navigation n ON n.source_id=g.source_id AND n.remote_artist_id=g.origin_id
  WHERE g.valid AND g.namespace='musicbrainz' AND n.preferred_id IS NOT NULL AND g.base_members<@n.member_ids
 )
 SELECT DISTINCT g.source_id,g.preferred_id,s.capability,s.remote_artist_id,s.identity_hash,s.selected
 FROM grants g
 JOIN metadata_enrichment_targets t ON t.source_id=g.source_id
 JOIN metadata_enrichment_selections s ON s.source_id=t.source_id AND s.remote_artist_id=t.remote_artist_id AND s.identity_hash=t.identity_hash
 WHERE s.capability IN ('image','biography') AND EXISTS(SELECT 1 FROM jsonb_array_elements(t.context->'confirmedIdentities') i
  WHERE i->>'authority'='manual' AND i->'reference'->>'namespace'='musicbrainz' AND i->'reference'->>'id'=g.external_id
   AND (i->'evidenceIds') ? ('review:'||g.review_id::text));
