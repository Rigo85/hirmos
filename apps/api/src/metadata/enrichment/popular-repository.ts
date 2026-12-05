import {createHash} from 'node:crypto';
import type {Database} from '../../db/database.js';
import type {ArtistContext,PopularRanking,Provenance,RecordingCandidate} from './contracts.js';
import {catalogTransaction,CatalogContextChanged,type PreparedArtist} from './catalog-context.js';
import {eligible} from './enrichment-repository.js';
import {resolveCatalogRanking,validPopularIds,type RecordingProof} from './popular-resolution.js';
import type {PopularChoice} from './recording-matcher.js';

type Tx=Pick<Database,'query'>;
export interface PopularSelection {
  value:{trackIds:string[];entries:Array<{trackId:string;position:number;value:number|null;reference:RecordingCandidate['reference'];proof?:RecordingProof;choice?:PopularChoice}>;
    coverage?:{received:number;matched:number;unresolved:number;unavailable:number;represented?:number};
    context:PopularRanking['context']|null;matchPolicy:string|null};
  provenance:Omit<Provenance,'observedAt'>&{observedAt:string|null};validatedAt:string|null;
}
interface SelectionRow {revision:string;identity_hash:string;selected:PopularSelection;previous:PopularSelection|null;
  previous_identity_hash:string|null;previous_until:Date|null;publication_paused:boolean}
interface EvidenceRow {provider:string;provider_revision:string;positive:{value:PopularRanking;provenance:Provenance};
  last_success_at:Date;observation_time:string;allowed_origins:string[]}
export type PopularPublication='published'|'validated'|'retained'|'needs_review'|'suspect'|'paused'|'already_observed';

/** Experimental single publisher. Activate only after retiring the legacy writer.
 * Catalog IDs remain authoritative; selection stores no stale copies of track data.
 */
export class PopularRepository {
  public constructor(private readonly db:Database){}

  public async publish(prepared:PreparedArtist,contextKey:string,providerOrder:readonly string[]):Promise<PopularPublication>{
    return this.publishSelection(prepared,contextKey,providerOrder,false);
  }

  /** Re-evaluate a still-valid ranking against today's library/selection policy.
   * This is not a new provider observation: keep its success/expiry timestamps.
   * Identity chains, provider revisions, scope and catalog locks remain mandatory.
   */
  public async reselectCached(prepared:PreparedArtist,contextKey:string,providerOrder:readonly string[]):Promise<PopularPublication>{
    return this.publishSelection(prepared,contextKey,providerOrder,true);
  }

  private async publishSelection(prepared:PreparedArtist,contextKey:string,providerOrder:readonly string[],cached:boolean):Promise<PopularPublication>{
    if(!/^[0-9a-f]{64}$/.test(contextKey)||!providerOrder.length||providerOrder.length>32
      ||new Set(providerOrder).size!==providerOrder.length)throw new Error('Invalid popularity publication policy');
    return catalogTransaction(this.db,prepared.sourceId,prepared.epoch,async tx=>{
      await tx.query('SELECT provider FROM metadata_enrichment_providers WHERE source_id=$1 ORDER BY provider FOR UPDATE',[prepared.sourceId]);
      const target=await currentTarget(tx,prepared);
      const current=await selection(tx,prepared);
      if(current?.publication_paused&&current.identity_hash===target.identity_hash)return 'paused';
      const candidates=(await tx.query<EvidenceRow>(`SELECT e.provider,p.revision::text provider_revision,e.positive,e.last_success_at,
        e.last_success_at::text observation_time,p.allowed_origins
        FROM metadata_enrichment_evidence e JOIN metadata_enrichment_providers p USING(source_id,provider)
        WHERE e.source_id=$1 AND e.remote_artist_id=$2 AND e.capability='popular' AND e.context_key=$3
          AND e.last_outcome='found' AND e.positive IS NOT NULL AND e.positive_identity_hash=$4
          AND e.positive_expires_at>clock_timestamp()
          AND ($6::boolean OR e.attempt_target_revision=$5::bigint) AND e.attempt_provider_revision=p.revision
          AND 'popular'=ANY(p.capabilities)`,
      [prepared.sourceId,prepared.artistId,contextKey,target.identity_hash,prepared.revision,cached])).rows;
      let reviewNeeded=false;
      const baseline=current?(current.identity_hash===target.identity_hash
        ?[...await validPopularIds(tx,target.context,current.selected.value)]:[]):await projectedIds(tx,prepared);
      for(const provider of providerOrder){
        const candidate=candidates.find(c=>c.provider===provider);
        if(!candidate||!eligible(candidate.positive.provenance,candidate.allowed_origins))continue;
        const resolved=await resolveCatalogRanking(tx,target.context,candidate.positive.value,baseline);
        if(!resolved.trackIds.length){
          if(resolved.requiresReview){reviewNeeded=true;continue;}
          await retryAfter(tx,prepared,provider,contextKey,24);
          continue; // Nonempty upstream with no available local tracks is not a deletion.
        }
        const ids=resolved.trackIds.slice(0,50);
        // A clean pilot may publish confirmed entries despite unrelated ambiguity.
        // Prior entries must still resolve, including those beyond the display limit.
        // A confirmed rank movement out of the first 50 is not an ambiguous loss.
        // An explicitly proven song/copy can represent a previous ID. This is not
        // permission to lose an unrelated unresolved song or to trust stale groups.
        if(resolved.requiresReview&&baseline.some(id=>!resolved.representedTrackIds.includes(id))){reviewNeeded=true;continue;}
        const matches=new Map(resolved.matches.filter(m=>m.localTrackId).map(m=>[m.position,m]));
        const next:PopularSelection={value:{trackIds:ids,context:candidate.positive.value.context,matchPolicy:resolved.policy,
          coverage:{received:resolved.matches.length,matched:resolved.trackIds.length,
            unresolved:resolved.matches.filter(m=>m.status==='unresolved').length,
            unavailable:resolved.matches.filter(m=>m.status==='unavailable').length,
            represented:resolved.matches.filter(m=>m.status==='represented').length},
          entries:candidate.positive.value.entries.flatMap(e=>{
            const match=matches.get(e.position),trackId=match?.localTrackId;return trackId&&ids.includes(trackId)
              ?[{trackId,position:e.position,value:e.value,reference:e.recording.reference,proof:resolved.proofs.get(trackId)!,choice:match.choice!}]:[];
          })},provenance:candidate.positive.provenance,validatedAt:candidate.last_success_at.toISOString()};
        await ensureState(tx,prepared);
        const state=(await tx.query<{candidate_hash:string|null;consecutive_weak_observations:number;enrichment_observation_key:string|null}>(
          `SELECT candidate_hash,consecutive_weak_observations,enrichment_observation_key FROM artist_top_songs_state
            WHERE source_id=$1 AND remote_artist_id=$2 FOR UPDATE`,[prepared.sourceId,prepared.artistId])).rows[0]!;
        // Preserve PostgreSQL timestamp precision when identifying observations.
        const observationKey=hash([candidate.provider,candidate.provider_revision,candidate.observation_time,candidate.positive,next.value]);
        if(state.enrichment_observation_key===observationKey)return 'already_observed';
        // The confirmation includes provider, identity, catalog, policy and ranking
        // scope. Another provider/region/metric or the same replay cannot confirm it.
        const contractionHash=hash([candidate.provider,candidate.provider_revision,target.identity_hash,prepared.epoch,
          target.context.selectionRevision,contextKey,next.value.context,resolved.policy,ids]);
        if(baseline.length>=10&&ids.length<baseline.length*.25
          &&!(state.candidate_hash===contractionHash&&state.consecutive_weak_observations>=1)){
          await tx.query(`UPDATE artist_top_songs_state SET last_check_outcome='suspect',last_checked_at=clock_timestamp(),
            next_refresh_at=clock_timestamp()+interval '1 hour',candidate_hash=$3,consecutive_weak_observations=1,
            enrichment_observation_key=$4 WHERE source_id=$1 AND remote_artist_id=$2`,
          [prepared.sourceId,prepared.artistId,contractionHash,observationKey]);
          await retryAfter(tx,prepared,provider,contextKey,1);return 'suspect';
        }
        const retained=current?.identity_hash===target.identity_hash?current.selected:null;
        const unchanged=retained&&content(retained)===content(next);
        const previous=current?.selected??await legacySelection(tx,prepared);
        if(unchanged){
          await tx.query(`UPDATE metadata_enrichment_selections SET selected=$3,revision=revision+1
            WHERE source_id=$1 AND remote_artist_id=$2 AND capability='popular'`,[prepared.sourceId,prepared.artistId,JSON.stringify(next)]);
        }else{
          await tx.query(`INSERT INTO metadata_enrichment_selections
            (source_id,remote_artist_id,capability,identity_hash,selected,previous,previous_identity_hash,previous_until)
            VALUES ($1,$2,'popular',$3,$4,$5,$6,CASE WHEN $5::jsonb IS NULL THEN NULL ELSE clock_timestamp()+interval '30 days' END)
            ON CONFLICT(source_id,remote_artist_id,capability) DO UPDATE SET revision=metadata_enrichment_selections.revision+1,
              identity_hash=EXCLUDED.identity_hash,selected=EXCLUDED.selected,previous=EXCLUDED.previous,
              previous_identity_hash=EXCLUDED.previous_identity_hash,previous_until=EXCLUDED.previous_until,
              publication_paused=false,published_at=clock_timestamp()`,
          [prepared.sourceId,prepared.artistId,target.identity_hash,JSON.stringify(next),previous?JSON.stringify(previous):null,
            previous?current?.identity_hash??target.identity_hash:null]);
        }
        await writeProjection(tx,prepared,next,observationKey);
        return unchanged?'validated':'published';
      }
      return reviewNeeded?'needs_review':'retained';
    });
  }

  public async read(prepared:PreparedArtist):Promise<{kind:'selected'|'legacy';revision:string|null;selection:PopularSelection}|null>{
    return catalogTransaction(this.db,prepared.sourceId,prepared.epoch,async tx=>{
      const target=await currentTarget(tx,prepared),stored=await selection(tx,prepared);
      if(stored&&stored.identity_hash!==target.identity_hash)return null; // Do not recertify an invalid selection through legacy IDs.
      const value=stored?.selected??await legacySelection(tx,prepared);
      if(!value)return null;
      const active=await validPopularIds(tx,prepared.context,value.value);
      return {kind:stored?'selected':'legacy',revision:stored?.revision??null,selection:{...value,value:{...value.value,
        trackIds:value.value.trackIds.filter(id=>active.has(id)),entries:value.value.entries.filter(e=>active.has(e.trackId))}}};
    });
  }

  public async restore(prepared:PreparedArtist,expectedSelectionRevision:string):Promise<boolean>{
    return catalogTransaction(this.db,prepared.sourceId,prepared.epoch,async tx=>{
      const target=await currentTarget(tx,prepared),stored=await selection(tx,prepared);
      if(!stored||stored.revision!==expectedSelectionRevision||!stored.previous||stored.previous_identity_hash!==target.identity_hash
        ||!stored.previous_until||stored.previous_until.getTime()<=Date.now())return false;
      if(!(await validPopularIds(tx,prepared.context,stored.previous.value)).size)return false;
      await tx.query(`UPDATE metadata_enrichment_selections SET selected=previous,identity_hash=previous_identity_hash,
        previous=selected,previous_identity_hash=identity_hash,previous_until=clock_timestamp()+interval '30 days',
        publication_paused=true,revision=revision+1,published_at=clock_timestamp()
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='popular'`,[prepared.sourceId,prepared.artistId]);
      await writeProjection(tx,prepared,stored.previous,null);return true;
    });
  }

  public async resume(prepared:PreparedArtist,expectedSelectionRevision:string):Promise<boolean>{
    return catalogTransaction(this.db,prepared.sourceId,prepared.epoch,async tx=>{
      const target=await currentTarget(tx,prepared);
      const changed=await tx.query(`UPDATE metadata_enrichment_selections SET publication_paused=false,revision=revision+1
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='popular' AND revision=$3::bigint
          AND identity_hash=$4 RETURNING 1`,[prepared.sourceId,prepared.artistId,expectedSelectionRevision,target.identity_hash]);
      return !!changed.rowCount;
    });
  }
}

async function currentTarget(tx:Tx,p:PreparedArtist){
  const row=(await tx.query<{revision:string;identity_hash:string;context:ArtistContext}>(`SELECT revision::text,identity_hash,context
    FROM metadata_enrichment_targets WHERE source_id=$1 AND remote_artist_id=$2 FOR UPDATE`,[p.sourceId,p.artistId])).rows[0];
  if(!row||row.revision!==p.revision)throw new CatalogContextChanged();return row;
}
async function selection(tx:Tx,p:PreparedArtist){return (await tx.query<SelectionRow>(`SELECT revision::text,identity_hash,selected,
  previous,previous_identity_hash,previous_until,publication_paused FROM metadata_enrichment_selections
  WHERE source_id=$1 AND remote_artist_id=$2 AND capability='popular' FOR UPDATE`,[p.sourceId,p.artistId])).rows[0];}
async function projectedIds(tx:Tx,p:PreparedArtist){return (await tx.query<{remote_track_id:string}>(`SELECT i.remote_track_id
  FROM artist_top_songs_items i JOIN catalog_tracks t USING(source_id,remote_track_id)
  WHERE i.source_id=$1 AND i.remote_artist_id=$2 AND t.missing_since IS NULL ORDER BY i.rank`,[p.sourceId,p.artistId])).rows.map(r=>r.remote_track_id);}
async function ensureState(tx:Tx,p:PreparedArtist){await tx.query(`INSERT INTO artist_top_songs_state(source_id,remote_artist_id)
  VALUES ($1,$2) ON CONFLICT DO NOTHING`,[p.sourceId,p.artistId]);}
async function legacySelection(tx:Tx,p:PreparedArtist):Promise<PopularSelection|null>{
  const ids=await projectedIds(tx,p);if(!ids.length)return null;
  const state=(await tx.query<{validated_at:Date|null}>(`SELECT validated_at FROM artist_top_songs_state WHERE source_id=$1 AND remote_artist_id=$2`,[p.sourceId,p.artistId])).rows[0];
  return {value:{trackIds:ids,entries:ids.map((trackId,index)=>({trackId,position:index+1,value:null,
    reference:{kind:'local',value:{sourceId:p.sourceId,kind:'track',id:trackId}}})),context:null,matchPolicy:null},validatedAt:state?.validated_at?.toISOString()??null,
    provenance:{provider:'legacy-opensubsonic',observedAt:null,origin:{certainty:'unknown',providers:[],evidence:['existing-popular-projection']},
      attribution:[{name:'OpenSubsonic',url:null,license:null}],persistence:'review_required'}};
}
async function retryAfter(tx:Tx,p:PreparedArtist,provider:string,contextKey:string,hours:number){
  await tx.query(`UPDATE metadata_enrichment_evidence SET next_attempt_at=LEAST(next_attempt_at,clock_timestamp()+$5*interval '1 hour')
    WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3 AND capability='popular' AND context_key=$4`,[p.sourceId,p.artistId,provider,contextKey,hours]);
}
async function writeProjection(tx:Tx,p:PreparedArtist,value:PopularSelection,observationKey:string|null){
  await ensureState(tx,p);
  const valid=await validPopularIds(tx,p.context,value.value);
  await tx.query(`DELETE FROM artist_top_songs_items WHERE source_id=$1 AND remote_artist_id=$2`,[p.sourceId,p.artistId]);
  await tx.query(`INSERT INTO artist_top_songs_items(source_id,remote_artist_id,remote_track_id,rank)
    SELECT $1,$2,t.remote_track_id,requested.rank::integer FROM unnest($3::text[]) WITH ORDINALITY requested(id,rank)
      JOIN catalog_tracks t ON t.source_id=$1 AND t.remote_track_id=requested.id AND t.missing_since IS NULL
      WHERE requested.rank<=50 AND (NOT $4::boolean OR t.remote_artist_id=ANY($5::text[]))`,
  [p.sourceId,p.artistId,value.value.trackIds.filter(id=>valid.has(id)),value.value.matchPolicy!==null,p.context.memberIds]);
  await tx.query(`UPDATE artist_top_songs_state SET last_check_outcome='nonempty',last_checked_at=clock_timestamp(),
    last_nonempty_at=$3,validated_at=$3,next_refresh_at=clock_timestamp()+interval '7 days',content_hash=$4,
    candidate_hash=NULL,consecutive_weak_observations=0,enrichment_observation_key=$5,
    source_metadata_generation=(SELECT metadata_generation FROM music_sources WHERE id=$1)
    WHERE source_id=$1 AND remote_artist_id=$2`,[p.sourceId,p.artistId,value.validatedAt,hash(value.value.trackIds),observationKey]);
}
function content(value:PopularSelection){
  const {observedAt:_,...provenance}=value.provenance;
  // Selecting an existing copy becomes "previous_copy" on refresh. Record that
  // explanation without rotating the rollback backup for identical content.
  const entries=value.value.entries.map(e=>{
    if(!e.choice)return e;
    const {reason:_,...choice}=e.choice;return {...e,choice};
  });
  return canonical([{...value.value,entries},provenance]);
}
function hash(value:unknown){return createHash('sha256').update(canonical(value)).digest('hex');}
function canonical(value:unknown):string{const normalize=(v:unknown):unknown=>Array.isArray(v)?v.map(normalize):v&&typeof v==='object'
  ?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,normalize(x)])):v;return JSON.stringify(normalize(value));}
