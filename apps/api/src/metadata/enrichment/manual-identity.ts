import type {Database} from '../../db/database.js';
import type {ArtistContext} from './contracts.js';
type Tx=Pick<Database,'query'>;

export async function manualLinks(tx:Tx,source:string,ids:readonly string[]){
 return (await tx.query<{remote_artist_id:string;namespace:string;external_id:string;review_id:string;reviewer:string;revision:string;base_members:string[]}>(`
  SELECT l.remote_artist_id,l.namespace,l.external_id,l.review_id,r.reviewer,l.revision::text,g.base_members
  FROM metadata_artist_identity_links l JOIN metadata_manual_identity_grants g ON g.review_id=l.review_id AND g.valid
  JOIN metadata_artist_identity_reviews r ON r.request_id=l.review_id
  WHERE l.source_id=$1 AND l.remote_artist_id=ANY($2::text[]) AND l.state='confirmed' AND l.effective_active
   AND g.base_members<@$2::text[] ORDER BY l.namespace,l.remote_artist_id COLLATE "C"`,[source,ids])).rows;
}

/** Carry only published text/image under the SAME surviving manual receipt.
 * Keep original bytes, timestamps and provenance. Repertoire-derived selections
 * never cross membership changes. Old worker tickets still lose their fence. */
export async function carryManualSelections(tx:Tx,context:ArtistContext,nextHash:string,
 before:{context:ArtistContext;identity_hash:string}|undefined){
 const authority=context.confirmedIdentities.find(i=>i.authority==='manual'&&i.reference.namespace==='musicbrainz');
 if(!authority)return;
 const receipts=authority.evidenceIds.filter(id=>id.startsWith('review:')).map(id=>id.slice(7));
 if(!receipts.length)return;
 const manual=await manualLinks(tx,context.sourceId,context.memberIds);
 if(!manual.some(l=>receipts.includes(l.review_id)&&l.external_id===authority.reference.id))return;
 const compatible=(c:ArtistContext)=>c.confirmedIdentities.some(i=>i.authority==='manual'
  &&i.reference.namespace==='musicbrainz'&&i.reference.id===authority.reference.id&&i.evidenceIds.some(id=>authority.evidenceIds.includes(id)));
 const candidates=(await tx.query<{remote_artist_id:string;context:ArtistContext;identity_hash:string}>(`
  SELECT remote_artist_id,context,identity_hash FROM metadata_enrichment_targets WHERE source_id=$1
   AND (remote_artist_id=ANY($2::text[]) OR EXISTS(SELECT 1 FROM jsonb_array_elements(context->'confirmedIdentities') i WHERE (i->'evidenceIds') ?| $3::text[])) ORDER BY remote_artist_id COLLATE "C"`,[context.sourceId,context.memberIds,authority.evidenceIds])).rows;
 if(before&&compatible(before.context))candidates.unshift({remote_artist_id:context.preferredId,...before});
 const usable=candidates.filter(c=>compatible(c.context)).map(c=>({id:c.remote_artist_id,hash:c.identity_hash}));
 for(const capability of ['biography','image']){
  if((await tx.query(`SELECT 1 FROM metadata_enrichment_selections WHERE source_id=$1 AND remote_artist_id=$2
   AND capability=$3 AND identity_hash=$4`,[context.sourceId,context.preferredId,capability,nextHash])).rowCount)continue;
  await tx.query(`INSERT INTO metadata_enrichment_selections
   (source_id,remote_artist_id,capability,identity_hash,selected,previous,previous_identity_hash,previous_until,publication_paused,published_at)
   SELECT source_id,$2,capability,$4,selected,previous,CASE WHEN previous_identity_hash=identity_hash THEN $4 ELSE previous_identity_hash END,
    previous_until,publication_paused,published_at FROM (
     SELECT s.* FROM metadata_enrichment_selections s JOIN jsonb_to_recordset($5::jsonb) old(id text,hash text)
      ON old.id=s.remote_artist_id AND old.hash=s.identity_hash
     WHERE s.source_id=$1 AND s.capability=$3 ORDER BY s.published_at DESC,s.revision DESC,s.remote_artist_id COLLATE "C" LIMIT 1
    ) chosen
   ON CONFLICT(source_id,remote_artist_id,capability) DO UPDATE SET revision=metadata_enrichment_selections.revision+1,
    identity_hash=EXCLUDED.identity_hash,selected=EXCLUDED.selected,previous=EXCLUDED.previous,
    previous_identity_hash=EXCLUDED.previous_identity_hash,previous_until=EXCLUDED.previous_until,
    publication_paused=EXCLUDED.publication_paused,published_at=EXCLUDED.published_at`,
   [context.sourceId,context.preferredId,capability,nextHash,JSON.stringify(usable)]);
 }
 for(const l of manual)await tx.query(`INSERT INTO metadata_manual_projection_events(review_id,source_id,representative_id,identity_revision,members)
  VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[l.review_id,context.sourceId,context.preferredId,context.identityRevision,context.memberIds]);
}
