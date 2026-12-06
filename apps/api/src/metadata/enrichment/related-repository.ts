import type {Database} from '../../db/database.js';
import type {MetadataValues,Provenance} from './contracts.js';
import {catalogTransaction,CatalogContextChanged,type PreparedArtist} from './catalog-context.js';
import {eligible} from './enrichment-repository.js';
import {resolveRelated,type RelatedEntry} from './related-resolution.js';

type Tx=Pick<Database,'query'>;
export interface RelatedSelection {value:{entries:RelatedEntry[]};validatedAt:string|null;
  provenance:Omit<Provenance,'observedAt'>&{observedAt:string|null}}
interface SelectionRow {revision:string;identity_hash:string;selected:RelatedSelection;previous:RelatedSelection|null;
  previous_identity_hash:string|null;previous_until:Date|null;publication_paused:boolean}
interface EvidenceRow {positive:{value:MetadataValues['related'];provenance:Provenance};provider:string;
  last_success_at:Date;allowed_origins:string[]}
export type RelatedPublication='published'|'validated'|'retained'|'paused';

/** Opt-in selection, no new catalog artists and no writes to the legacy detail. */
export class RelatedRepository {
  public constructor(private readonly db:Database){}
  public async publish(p:PreparedArtist,key:string,order:readonly string[]):Promise<RelatedPublication>{
    return this.select(p,key,order,false);
  }
  /** A local closing pass re-resolves a still-valid observation against today's
   * identities. It never rewrites the historical HTTP attempt or its expiry. */
  public async revalidate(p:PreparedArtist,key:string,order:readonly string[]):Promise<RelatedPublication>{
    return this.select(p,key,order,true);
  }
  private async select(p:PreparedArtist,key:string,order:readonly string[],cached:boolean):Promise<RelatedPublication>{
    if(!/^[a-f0-9]{64}$/.test(key)||!order.length||order.length>32||new Set(order).size!==order.length)throw Error('Invalid related policy');
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      await tx.query('SELECT provider FROM metadata_enrichment_providers WHERE source_id=$1 ORDER BY provider FOR UPDATE',[p.sourceId]);
      const target=await currentTarget(tx,p),current=await selected(tx,p);
      if(current?.identity_hash===target.identity_hash&&current.publication_paused)return 'paused';
      const evidence=(await tx.query<EvidenceRow>(`SELECT e.provider,e.positive,e.last_success_at,p.allowed_origins
        FROM metadata_enrichment_evidence e JOIN metadata_enrichment_providers p USING(source_id,provider)
        WHERE e.source_id=$1 AND e.remote_artist_id=$2 AND e.capability='related' AND e.context_key=$3
          AND e.last_outcome='found' AND e.positive IS NOT NULL AND e.positive_identity_hash=$4
          AND e.positive_expires_at>clock_timestamp()
          AND (($6::boolean AND p.fetch_enabled AND NOT hirmos_metadata_paused(e.source_id,e.remote_artist_id,e.provider))
            OR (NOT $6::boolean AND e.attempt_target_revision=$5::bigint))
          AND e.attempt_provider_revision=p.revision AND 'related'=ANY(p.capabilities)`,
      [p.sourceId,p.artistId,key,target.identity_hash,p.revision,cached])).rows;
      for(const provider of order){
        const candidate=evidence.find(e=>e.provider===provider);
        if(!candidate||!eligible(candidate.positive.provenance,candidate.allowed_origins))continue;
        const resolution=await resolveRelated(tx,p.context,candidate.positive.value);
        if(!resolution.entries.length)continue;
        const value:RelatedSelection={value:{entries:resolution.entries.slice(0,50)},
          provenance:candidate.positive.provenance,validatedAt:candidate.last_success_at.toISOString()};
        const sameIdentity=current?.identity_hash===target.identity_hash;
        if(sameIdentity&&canonical(value)===canonical(current.selected))return 'retained';
        const unchanged=sameIdentity&&content(value)===content(current.selected);
        if(unchanged){
          await tx.query(`UPDATE metadata_enrichment_selections SET selected=$3,revision=revision+1
            WHERE source_id=$1 AND remote_artist_id=$2 AND capability='related'`,[p.sourceId,p.artistId,JSON.stringify(value)]);
          return 'validated';
        }
        const previous=current?.selected??await legacy(tx,p);
        await tx.query(`INSERT INTO metadata_enrichment_selections
          (source_id,remote_artist_id,capability,identity_hash,selected,previous,previous_identity_hash,previous_until)
          VALUES ($1,$2,'related',$3,$4,$5,$6,CASE WHEN $5::jsonb IS NULL THEN NULL ELSE clock_timestamp()+interval '30 days' END)
          ON CONFLICT(source_id,remote_artist_id,capability) DO UPDATE SET revision=metadata_enrichment_selections.revision+1,
            identity_hash=EXCLUDED.identity_hash,selected=EXCLUDED.selected,previous=EXCLUDED.previous,
            previous_identity_hash=EXCLUDED.previous_identity_hash,previous_until=EXCLUDED.previous_until,
            publication_paused=false,published_at=clock_timestamp()`,
        [p.sourceId,p.artistId,target.identity_hash,JSON.stringify(value),previous?JSON.stringify(previous):null,
          previous?current?.identity_hash??target.identity_hash:null]);
        return 'published';
      }
      return 'retained';
    });
  }

  public async read(p:PreparedArtist){
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p),stored=await selected(tx,p);
      if(stored&&stored.identity_hash!==target.identity_hash)return null;
      const value=stored?.selected??await legacy(tx,p);if(!value)return null;
      const entries=await available(tx,p,value);
      return {kind:stored?'selected' as const:'legacy' as const,revision:stored?.revision??null,
        selection:{...value,value:{entries}}};
    });
  }

  public async restore(p:PreparedArtist,revision:string):Promise<boolean>{
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p),stored=await selected(tx,p);
      if(!stored||stored.revision!==revision||!stored.previous||stored.previous_identity_hash!==target.identity_hash
        ||!stored.previous_until||stored.previous_until.getTime()<=Date.now())return false;
      if(!(await available(tx,p,stored.previous)).length)return false;
      await tx.query(`UPDATE metadata_enrichment_selections SET selected=previous,identity_hash=previous_identity_hash,
        previous=selected,previous_identity_hash=identity_hash,previous_until=clock_timestamp()+interval '30 days',
        publication_paused=true,revision=revision+1,published_at=clock_timestamp()
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='related'`,[p.sourceId,p.artistId]);return true;
    });
  }
  public async resume(p:PreparedArtist,revision:string):Promise<boolean>{
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p);
      return !!(await tx.query(`UPDATE metadata_enrichment_selections SET publication_paused=false,revision=revision+1
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='related' AND revision=$3::bigint AND identity_hash=$4 RETURNING 1`,
      [p.sourceId,p.artistId,revision,target.identity_hash])).rowCount;
    });
  }
}

async function available(tx:Tx,p:PreparedArtist,value:RelatedSelection){
  const resolved=await resolveRelated(tx,p.context,value.value.entries.map(e=>({reference:e.reference,name:'stored-reference'})));
  const oldIds=await resolveRelated(tx,p.context,value.value.entries.map(e=>({reference:{sourceId:p.sourceId,kind:'artist',id:e.remoteArtistId},name:'stored-id'})));
  return resolved.entries.flatMap(now=>{
    const old=value.value.entries[now.position-1]!,local=oldIds.entries.find(e=>e.position===now.position);
    // A revoked/reassigned external link cannot change the target of a stored relation.
    if(now.identityProof!==old.identityProof||now.remoteArtistId!==local?.remoteArtistId)return [];
    return [{...now,position:old.position}];
  });
}
async function currentTarget(tx:Tx,p:PreparedArtist){
  const row=(await tx.query<{revision:string;identity_hash:string}>(`SELECT revision::text,identity_hash FROM metadata_enrichment_targets
    WHERE source_id=$1 AND remote_artist_id=$2 FOR UPDATE`,[p.sourceId,p.artistId])).rows[0];
  if(!row||row.revision!==p.revision)throw new CatalogContextChanged();return row;
}
async function selected(tx:Tx,p:PreparedArtist){return (await tx.query<SelectionRow>(`SELECT revision::text,identity_hash,selected,previous,
  previous_identity_hash,previous_until,publication_paused FROM metadata_enrichment_selections
  WHERE source_id=$1 AND remote_artist_id=$2 AND capability='related' FOR UPDATE`,[p.sourceId,p.artistId])).rows[0];}
async function legacy(tx:Tx,p:PreparedArtist):Promise<RelatedSelection|null>{
  const row=(await tx.query<{similar_artists:Array<{id:string;name:string}>;detail_fetched_at:Date|null}>(
    'SELECT similar_artists,detail_fetched_at FROM catalog_artists WHERE source_id=$1 AND remote_artist_id=$2',[p.sourceId,p.artistId])).rows[0];
  if(!row?.similar_artists.length)return null;
  const resolved=await resolveRelated(tx,p.context,row.similar_artists.map(a=>({reference:{sourceId:p.sourceId,kind:'artist',id:a.id},name:a.name})));
  if(!resolved.entries.length)return null;
  return {value:{entries:resolved.entries},validatedAt:null,provenance:{provider:'legacy-opensubsonic',observedAt:row.detail_fetched_at?.toISOString()??null,
    origin:{certainty:'unknown',providers:[],evidence:['existing-related-artists']},attribution:[{name:'OpenSubsonic',url:null,license:null}],persistence:'review_required'}};
}
function content(s:RelatedSelection){const {observedAt:_,...p}=s.provenance;return canonical([s.value,p]);}
function canonical(v:unknown):string{const sorted=(x:unknown):unknown=>Array.isArray(x)?x.map(sorted):x&&typeof x==='object'
  ?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,sorted(v)])):x;return JSON.stringify(sorted(v));}
