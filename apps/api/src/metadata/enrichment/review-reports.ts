import {createHash} from 'node:crypto';
import type {Database} from '../../db/database.js';
import type {PreparedArtist} from './catalog-context.js';
import type {IdentityLocalTrack,MetadataObservation} from './contracts.js';
import type {EnrichmentJob} from './enrichment-jobs.js';
import {assertEnrichmentLease} from './enrichment-jobs.js';
import type {IdentityPublication} from './artist-identity-publication.js';
import {artistIdentityPolicy} from './artist-identity-resolution.js';
import {identityInputHash} from './identity-input-fence.js';
import {ArtistUnions} from './artist-unions.js';
import {resolveArtistIdentity} from './artist-identity-resolution.js';

type ReviewState='resolved'|'data'|'technical';
export type ReviewChange='new'|'changed'|'resolved'|'reopened'|'unchanged';
export function reviewChange(old:{state:ReviewState;fingerprint:string}|undefined,state:ReviewState,fingerprint:string):ReviewChange{
 if(!old)return state==='resolved'?'unchanged':'new';
 if(old.fingerprint===fingerprint)return 'unchanged';
 if(old.state!=='resolved'&&state==='resolved')return 'resolved';
 if(old.state==='resolved'&&state!=='resolved')return 'reopened';
 return 'changed';
}
function stable(value:unknown):unknown {
 if(Array.isArray(value))return value.map(stable).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stable(v)]));
 return value;
}
export function reviewFingerprint(value:unknown):string{return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');}
const lock=async(tx:Pick<Database,'query'>,source:string)=>{await tx.query("SELECT pg_advisory_xact_lock(hashtextextended(('metadata_review_passes'::regclass::oid)::text||$1,0))",[source]);};

/** Called under the coordinator's catalog/lease fences. A stale result cannot
 * publish a diagnostic any more than it can publish an artist identity. */
export class ReviewReports {
 constructor(private readonly db:Database){}
 /** Called while owning the job, before execution and again at publication.
  * Recovery may happen between scheduler sweeps. A closed pass is immutable. */
 async enrollJob(job:EnrichmentJob):Promise<void>{
  await assertEnrichmentLease(this.db,job);
  const identity=(await this.db.query(`SELECT 1 FROM metadata_enrichment_providers WHERE source_id=$1
   AND provider=$2 AND 'identity'=ANY(capabilities)`,[job.sourceId,job.provider])).rowCount;
  if(!identity)return;
  await lock(this.db,job.sourceId);
  const pass=(await this.db.query<{id:string}>(`INSERT INTO metadata_review_passes(source_id) VALUES($1)
   ON CONFLICT(source_id) WHERE state='running' DO UPDATE SET source_id=EXCLUDED.source_id RETURNING id`,[job.sourceId])).rows[0]!;
  await this.db.query(`INSERT INTO metadata_review_pass_items(pass_id,job_id) VALUES($1,$2) ON CONFLICT DO NOTHING`,[pass.id,job.id]);
 }
 async enroll(sourceId?:string):Promise<void>{
  await this.db.transaction!(async tx=>{
   const sources=(await tx.query<{source_id:string}>(`SELECT DISTINCT s.id source_id FROM music_sources s JOIN background_jobs j ON j.payload->>'sourceId'=s.id::text
    JOIN metadata_enrichment_providers p ON p.source_id=s.id AND p.provider=j.payload->>'provider' AND 'identity'=ANY(p.capabilities)
    WHERE j.kind='metadata_enrichment' AND j.status<>'completed' AND j.last_error_code IS DISTINCT FROM 'operator_paused'
    AND s.enabled AND p.fetch_enabled AND NOT (p.blocked_reason IS NOT NULL AND (p.retry_at IS NULL OR p.retry_at='infinity'::timestamptz))
    AND j.available_at< 'infinity'::timestamptz AND ($1::uuid IS NULL OR s.id=$1) ORDER BY s.id`,[sourceId??null])).rows;
   for(const {source_id:source} of sources){
    // Publication locks job -> pass. Take the same order here, including the
    // implicit FK row lock; freeze IDs before taking the pass lock.
    const jobs=(await tx.query<{id:string}>(`SELECT j.id::text FROM background_jobs j
      JOIN metadata_enrichment_providers p ON p.source_id=$1 AND p.provider=j.payload->>'provider' AND 'identity'=ANY(p.capabilities)
      WHERE j.kind='metadata_enrichment' AND j.payload->>'sourceId'=$1::text AND j.status<>'completed'
      AND p.fetch_enabled AND NOT (p.blocked_reason IS NOT NULL AND (p.retry_at IS NULL OR p.retry_at='infinity'::timestamptz))
      AND j.last_error_code IS DISTINCT FROM 'operator_paused' AND j.available_at<'infinity'::timestamptz ORDER BY j.id FOR KEY SHARE OF j`,[source])).rows;
    if(!jobs.length)continue;await lock(tx,source);
    const pass=(await tx.query<{id:string}>(`INSERT INTO metadata_review_passes(source_id) VALUES($1)
     ON CONFLICT(source_id) WHERE state='running' DO UPDATE SET source_id=EXCLUDED.source_id RETURNING id`,[source])).rows[0]!;
    await tx.query(`INSERT INTO metadata_review_pass_items(pass_id,job_id) SELECT $1,id FROM unnest($2::bigint[]) id
      ON CONFLICT DO NOTHING`,[pass.id,jobs.map(j=>j.id)]);
   }
  });
 }
 async record(p:PreparedArtist,job:EnrichmentJob,catalog:readonly IdentityLocalTrack[],observation:MetadataObservation,
  publication:IdentityPublication|undefined,terminal:boolean):Promise<void>{
  if(observation.capability!=='identity')return;
  await this.enrollJob(job);
  const result=observation.result,candidates=result.status==='found'?result.value:[];
  let state:ReviewState=publication&&publication.status!=='pending'?'resolved':result.status==='failed'||result.status==='unresolved'&&result.reason==='incomplete'?'technical':'data';
  let reason=publication?.reason??(result.status==='failed'?result.diagnostic??result.reason:result.status==='unresolved'?result.reason:result.status==='empty'?'no-evidence':result.status);
  const suspensions=(await this.db.query(`SELECT l.remote_artist_id,l.namespace,l.external_id,s.reason,s.proposed_references
    FROM metadata_artist_identity_links l JOIN metadata_artist_identity_suspensions s ON s.id=l.suspension_id
    WHERE l.source_id=$1 AND l.remote_artist_id=ANY($2::text[]) ORDER BY l.remote_artist_id,l.namespace`,[p.sourceId,p.context.memberIds])).rows;
  const unions=new ArtistUnions(this.db),decision=resolveArtistIdentity(p.context,candidates,catalog);
  if(decision.status==='confirmed'&&decision.candidate.reference.namespace==='musicbrainz'){
   const id=decision.candidate.reference.id;
   const peers=(await this.db.query<{remote_artist_id:string}>(`SELECT remote_artist_id FROM metadata_artist_identity_links
    WHERE source_id=$1 AND namespace='musicbrainz' AND external_id=$2 AND state='confirmed'
    AND NOT(remote_artist_id=ANY($3::text[]))`,[p.sourceId,id,p.context.memberIds])).rows;
   for(const peer of peers)await unions.propose(p.sourceId,p.artistId,peer.remote_artist_id,'same_musicbrainz_identity',{mbid:id});
  }
  const unionProposals=await unions.proposals(p.sourceId,p.context.memberIds);
  const unionReviews=await unions.nameReviews(p.sourceId,p.context.memberIds);
  if(unionReviews.length&&state==='resolved'){state='data';reason='normalized_name_changed';}
  const semantic={state,reason,suspensions,unionProposals,unionReviews,artist:p.context.name,members:p.context.memberIds,tracks:catalog,
   candidates:candidates.map(c=>({reference:c.reference,name:c.name,aliases:c.aliases,attributes:c.attributes,discovery:c.discovery,diagnosticSuggestions:c.diagnosticSuggestions,
    complete:c.corroboration?.comparisonComplete,catalog:c.corroboration?.catalog}))};
  const fingerprint=reviewFingerprint(semantic);
  const payload={...semantic,policy:artistIdentityPolicy,inputHash:identityInputHash(p.context,catalog),identityRevision:p.context.identityRevision,
   targetRevision:p.revision,provider:job.provider,snapshot:'provenance' in result?result.provenance.origin.evidence:null,
   documents:candidates.flatMap(c=>c.corroboration?.documents??[]),
   action:unionReviews.length?'Revisar una unión automática existente: cambiaron sus nombres. No se separó automáticamente.':state==='technical'?'Revisar disponibilidad/perfil y diagnóstico; no corregir tags por este fallo.':unionProposals.length?'Revisar las propuestas de unión de artistas locales; no se aplicaron automáticamente.':state==='data'?'Revisar créditos, versiones y edición; corregir la fuente o registrar una decisión manual.':'Sin intervención pendiente.'};
  await lock(this.db,p.sourceId);
  const old=(await this.db.query<{state:ReviewState;fingerprint:string}>(`SELECT state,fingerprint FROM metadata_review_cases
   WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3 FOR UPDATE`,[p.sourceId,p.artistId,job.provider])).rows[0];
  const change=reviewChange(old,state,fingerprint);
  const row=(await this.db.query<{id:string}>(`INSERT INTO metadata_review_cases(source_id,remote_artist_id,provider,state,reason,fingerprint,payload)
   VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(source_id,remote_artist_id,provider) DO UPDATE SET state=EXCLUDED.state,reason=EXCLUDED.reason,
   revision=metadata_review_cases.revision+CASE WHEN metadata_review_cases.fingerprint<>EXCLUDED.fingerprint THEN 1 ELSE 0 END,
   fingerprint=EXCLUDED.fingerprint,payload=EXCLUDED.payload,last_seen_at=clock_timestamp() RETURNING id`,
   [p.sourceId,p.artistId,job.provider,state,reason,fingerprint,JSON.stringify(payload)])).rows[0]!;
  await this.db.query(`UPDATE metadata_review_pass_items i SET case_id=$2,terminal=$3,payload=$4,
    change=CASE WHEN $5='unchanged' THEN COALESCE(i.change,'unchanged') ELSE $5 END
    FROM metadata_review_passes p WHERE i.pass_id=p.id AND p.state='running' AND p.source_id=$6 AND i.job_id=$1`,
   [job.id,row.id,terminal,JSON.stringify(payload),change,p.sourceId]);
 }
 async reuse(job:EnrichmentJob):Promise<void>{
  await this.enrollJob(job);
  await this.db.query(`UPDATE metadata_review_pass_items i SET case_id=c.id,terminal=true,payload=c.payload,change='unchanged'
    FROM metadata_review_cases c,metadata_review_passes p WHERE i.pass_id=p.id AND p.state='running' AND i.job_id=$1
    AND c.source_id=$2 AND c.remote_artist_id=$3 AND c.provider=$4`,[job.id,job.sourceId,job.artistId,job.provider]);
 }
 async closeReady():Promise<void>{
  await this.db.transaction!(async tx=>{
   for(const p of (await tx.query<{id:string;source_id:string}>("SELECT id,source_id FROM metadata_review_passes WHERE state='running' ORDER BY source_id")).rows){
    await lock(tx,p.source_id);
    if(!(await tx.query("SELECT 1 FROM metadata_review_passes WHERE id=$1 AND state='running' FOR UPDATE",[p.id])).rowCount)continue;
    const items=(await tx.query<{job_id:string;terminal:boolean;change:ReviewChange|null;payload:{state:ReviewState}|null;
      status:string;last_error_code:string|null;paused:boolean;active:boolean;blocked:string|null;artist:string;provider:string}>(`SELECT i.job_id::text,i.terminal,i.change,i.payload,j.status,j.last_error_code,
      (j.available_at='infinity'::timestamptz OR hirmos_metadata_paused(s.id,j.payload->>'remoteId',j.payload->>'provider')) paused,j.status='running' AND j.lease_expires_at>clock_timestamp() active,
      CASE WHEN hirmos_metadata_paused(s.id,j.payload->>'remoteId',j.payload->>'provider') THEN 'operator_paused' WHEN NOT s.enabled THEN 'source_disabled' WHEN NOT ep.fetch_enabled OR ep.provider IS NULL THEN 'provider_disabled'
       WHEN a.remote_artist_id IS NULL OR a.missing_since IS NOT NULL THEN 'artist_missing'
       WHEN ep.blocked_reason IS NOT NULL AND (ep.retry_at IS NULL OR ep.retry_at='infinity'::timestamptz) THEN ep.blocked_reason END blocked,
      COALESCE(a.name,j.payload->>'remoteId') artist,j.payload->>'provider' provider
      FROM metadata_review_pass_items i JOIN background_jobs j ON j.id=i.job_id
      JOIN music_sources s ON s.id=(j.payload->>'sourceId')::uuid
      LEFT JOIN metadata_enrichment_providers ep ON ep.source_id=s.id AND ep.provider=j.payload->>'provider'
      LEFT JOIN catalog_artists a ON a.source_id=s.id AND a.remote_artist_id=j.payload->>'remoteId'
      WHERE i.pass_id=$1`,[p.id])).rows;
    // A finite retry or a live lease still has work to do. A permanent global
    // block closes this report, while jobs stay available for explicit recovery.
    if(!items.length||items.some(i=>i.active||!i.paused&&i.status!=='completed'&&!i.blocked))continue;
    for(const i of items)if(!i.terminal&&i.blocked){
      const payload={state:'technical' as const,reason:i.blocked,artist:i.artist,provider:i.provider,candidates:[],
        action:'Evaluación incompleta. Revisar la causa y reanudar; no corregir tags por este fallo.'};
      await tx.query(`UPDATE metadata_review_pass_items i SET payload=$3 FROM metadata_review_passes p
       WHERE i.pass_id=p.id AND p.state='running' AND i.pass_id=$1 AND i.job_id=$2`,[p.id,i.job_id,JSON.stringify(payload)]);
      i.payload=payload;
    }
    const summary:Record<string,number>={total:items.length,new:0,changed:0,resolved:0,reopened:0,unchanged:0,data:0,technical:0,incomplete:0};
    for(const i of items){if(i.change)summary[i.change]!++;if(!i.terminal||!i.payload)summary.incomplete!++;
     else if(i.payload.state!=='resolved')summary[i.payload.state]!++;}
    await tx.query(`UPDATE metadata_review_passes SET state=$2,closed_at=clock_timestamp(),summary=$3 WHERE id=$1 AND state='running'`,
     [p.id,summary.technical!+summary.incomplete!>0?'partial':'complete',JSON.stringify(summary)]);
   }
  });
 }
 async report(sourceId:string,passId?:string){
  const pass=(await this.db.query(`SELECT * FROM metadata_review_passes WHERE source_id=$1 AND ($2::uuid IS NULL OR id=$2)
    ORDER BY started_at DESC LIMIT 1`,[sourceId,passId??null])).rows[0];if(!pass)return null;
  const items=(await this.db.query(`SELECT case_id,change,terminal,payload FROM metadata_review_pass_items WHERE pass_id=$1 ORDER BY job_id`,[pass.id])).rows;
  const unions=new ArtistUnions(this.db);
  return {pass,items,unionProposalsScope:'current',unionProposalsAsOf:new Date().toISOString(),unionProposals:await unions.proposals(sourceId),unionReviews:await unions.nameReviews(sourceId)};
 }
}
