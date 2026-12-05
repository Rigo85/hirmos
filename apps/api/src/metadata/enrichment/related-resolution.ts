import type {Database} from '../../db/database.js';
import type {ArtistContext,MetadataValues} from './contracts.js';

export interface RelatedEntry {
  position:number;remoteArtistId:string;reference:MetadataValues['related'][number]['reference'];
  identityProof:string|null;
}
export interface RelatedResolution {entries:RelatedEntry[];unmapped:number;duplicates:number;self:number}

/** Relationships never create catalog membership or infer identity from names. */
export async function resolveRelated(tx:Pick<Database,'query'>,context:ArtistContext,value:MetadataValues['related']):Promise<RelatedResolution>{
  if(value.length>1000)throw new Error('Related evidence exceeds its budget');
  const local=value.flatMap(e=>'sourceId'in e.reference?[e.reference.id]:[]);
  if(value.some(e=>e.reference.kind!=='artist'||'sourceId'in e.reference&&e.reference.sourceId!==context.sourceId))
    throw new Error('Invalid related artist reference');
  const external=value.flatMap(e=>'namespace'in e.reference?[e.reference]:[]);
  const rows=(await tx.query<{id:string;preferred_id:string;namespace:string|null;external_id:string|null;review_id:string|null}>(`
    WITH linked AS (SELECT l.remote_artist_id,l.namespace,l.external_id,l.review_id::text FROM metadata_artist_identity_links l
      JOIN jsonb_to_recordset($3::jsonb) requested(namespace text,id text) ON requested.namespace=l.namespace AND requested.id=l.external_id
      WHERE l.source_id=$1 AND l.state='confirmed' AND l.effective_active), ids AS (
      SELECT unnest($2::text[]) id UNION SELECT remote_artist_id FROM linked
    ), members AS (SELECT n.remote_artist_id id,n.preferred_id FROM ids JOIN hirmos_artist_navigation n
       ON n.source_id=$1 AND n.remote_artist_id=ids.id WHERE n.preferred_id IS NOT NULL)

    SELECT m.*,l.namespace,l.external_id,l.review_id FROM members m
      JOIN catalog_artists preferred ON preferred.source_id=$1 AND preferred.remote_artist_id=m.preferred_id AND preferred.missing_since IS NULL
      LEFT JOIN linked l ON l.remote_artist_id=m.id`,[context.sourceId,local,JSON.stringify(external)])).rows;
  const result:RelatedResolution={entries:[],unmapped:0,duplicates:0,self:0},seen=new Set<string>();
  value.forEach((item,index)=>{
    const ref=item.reference;
    const candidates=rows.filter(r=>'sourceId'in ref?r.id===ref.id:r.namespace===ref.namespace&&r.external_id===ref.id);
    const ids=[...new Set(candidates.map(c=>c.preferred_id))];
    if(ids.length!==1){result.unmapped++;return;}
    const id=ids[0]!;
    if(context.memberIds.includes(id)){result.self++;return;}
    if(seen.has(id)){result.duplicates++;return;}seen.add(id);
    result.entries.push({position:index+1,remoteArtistId:id,reference:ref,
      identityProof:'sourceId'in ref?null:candidates[0]!.review_id});
  });return result;
}
