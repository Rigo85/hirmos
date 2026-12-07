import {createHash,randomUUID} from 'node:crypto';
import type {Database} from '../../db/database.js';
import {catalogTransaction,prepareArtist,transactionDatabase,type PreparedArtist,CatalogContextChanged} from './catalog-context.js';
import {recordingCatalogColumns,recordingFingerprint,RecordingIdentityRepository,type RecordingCatalogRow} from './recording-identity-repository.js';
import {discoverRecordingCorrespondences} from './musicbrainz-recording-correspondence.js';
import {MusicBrainzSqlError,type MusicBrainzSqlReader} from './musicbrainz-sql-session.js';
import {recordingCorrespondencePolicy} from './recording-correspondence-policy.js';
export interface RecordingPreparation {generation?:string;apply(tx:Pick<Database,'query'>,heartbeat?:()=>Promise<void>):Promise<void>}
export interface RecordingCorrespondences {prepare(p:PreparedArtist,signal:AbortSignal,progress:()=>void):Promise<RecordingPreparation|null>}
const automaticPrefix='automatic:recording-consensus:';
const isAutomatic=(s:string)=>s.startsWith(automaticPrefix)||s.startsWith('automatic:release-consensus:');

/** Artist-wide search, using a corroborated local edition before unrelated ones.
 * Stage SQL outside the publication transaction; apply under its catalog/lease
 * guard. Full evidence and policy remain durable and distinguishable from manual
 * reviews. Nothing writes catalog_tracks or changes its IDs. */
export class RecordingCorrespondenceService implements RecordingCorrespondences {
 constructor(private readonly db:Database,private readonly reader:MusicBrainzSqlReader|null){}
 async prepare(p:PreparedArtist,signal:AbortSignal,progress:()=>void):Promise<RecordingPreparation|null>{
  const identity=p.context.confirmedIdentities.find(i=>i.reference.namespace==='musicbrainz');
  if(!identity)return null;
  if(!this.reader)throw new MusicBrainzSqlError('not-ready');
  const tracks=await catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>(await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns}
   FROM catalog_tracks WHERE source_id=$1 AND missing_since IS NULL AND remote_artist_id=ANY($2::text[])
   ORDER BY remote_track_id`,[p.sourceId,p.context.memberIds])).rows);
  const result=await discoverRecordingCorrespondences(this.reader,identity.reference.id,
   tracks.map(t=>({id:t.remote_track_id,title:t.title,album:t.album_name,durationMs:t.duration_ms,artistNames:[p.context.name,...p.context.aliases,t.artist_name],trackNumber:t.track_number,discNumber:t.disc_number})),signal,progress);
  const document={...result,identity,input:tracks.map(t=>({trackId:t.remote_track_id,fingerprint:recordingFingerprint(t)}))};
  const encoded=JSON.stringify(document),sha=createHash('sha256').update(encoded).digest('hex');
  return {generation:result.generation,apply:async(tx,heartbeat)=>{
   signal.throwIfAborted();const db=transactionDatabase(tx);
   let current=await prepareArtist(db,p.sourceId,p.artistId,p.context.selectionRevision);
   if(current.revision!==p.revision)throw new CatalogContextChanged();
   // The outer exclusive catalog fence also covers other artists on the album.
   await tx.query(`INSERT INTO metadata_recording_correspondence_evidence(sha256,source_id,remote_artist_id,policy,generation,document)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(sha256) DO NOTHING`,[sha,p.sourceId,p.artistId,result.policy,result.generation,encoded]);
   const links=(await tx.query<{remote_track_id:string;revision:string;state:string;reviewer:string;external_id:string;artist_review_id:string;track_fingerprint:string;evidence:{sha256:string}[]}>(`SELECT l.remote_track_id,l.revision::text,l.state,r.reviewer,r.external_id,r.artist_review_id,r.track_fingerprint,r.evidence
    FROM metadata_recording_identity_links l JOIN metadata_recording_identity_reviews r ON r.request_id=l.review_id
    WHERE l.source_id=$1 AND l.namespace='musicbrainz' AND l.remote_track_id=ANY($2::text[])`,[p.sourceId,tracks.map(t=>t.remote_track_id)])).rows;
   const decisions=result.decisions,rows=new Map(tracks.map(t=>[t.remote_track_id,t]));
   let renewedAt=Date.now();
   for(const d of decisions){
    signal.throwIfAborted();
    if(heartbeat&&Date.now()-renewedAt>=10000){await heartbeat();renewedAt=Date.now();}
    const t=rows.get(d.trackId)!;if(!t.remote_artist_id||!p.context.memberIds.includes(t.remote_artist_id))continue;
    const link=links.find(l=>l.remote_track_id===d.trackId);
    // Manual confirmations/revocations are authority. Never rewrite them because
    // an automatic release policy disagrees or was rerun.
    if(link&&!isAutomatic(link.reviewer))continue;
    if(!d.recordingId||!d.observation){
     if(link?.state==='confirmed')await tx.query(`UPDATE metadata_recording_identity_links SET state='needs_review'
      WHERE source_id=$1 AND remote_track_id=$2 AND namespace='musicbrainz'`,[p.sourceId,d.trackId]);
     continue;
    }
    if(link?.state==='revoked')continue;
    if(link?.state==='confirmed'&&link.external_id===d.recordingId&&link.track_fingerprint===recordingFingerprint(t)
     &&identity.evidenceIds.includes(`review:${link.artist_review_id}`)&&link.evidence.some(e=>e.sha256===sha))continue;
    current=await prepareArtist(db,p.sourceId,p.artistId,p.context.selectionRevision);
    const workRows=result.works.filter(w=>w.recording===d.recordingId||d.equivalentRecordings.some(o=>o.recordingId===w.recording)),workIds=[...new Set(workRows.map(w=>w.work))];
    const songReference=workIds.length===1&&!workRows.some(w=>w.partial)?{namespace:'musicbrainz',kind:'work' as const,id:workIds[0]!}:null;
    const reference={namespace:'musicbrainz',kind:'recording' as const,id:d.recordingId};
    const edition=d.observation.edition,release=edition?{namespace:'musicbrainz',kind:'release' as const,id:edition.id}:null;
    const equivalent=d.sharedIsrc?{isrc:d.sharedIsrc,references:d.equivalentRecordings.map(o=>({reference:{namespace:'musicbrainz',kind:'recording' as const,id:o.recordingId},editionDuration:o.edition?{release:{namespace:'musicbrainz',kind:'release' as const,id:o.edition.id},sha256:sha,durationMs:o.durationMs,disc:o.edition.disc,position:o.edition.position,correspondence:'recording' as const,recording:{namespace:'musicbrainz',kind:'recording' as const,id:o.recordingId},trackId:o.edition.trackId}:null}))}:null;
    const references=[reference,...(release?[release]:[]),...(songReference?[songReference]:[]),...(equivalent?.references.flatMap(r=>[r.reference,...(r.editionDuration?[r.editionDuration.release]:[])])??[])];
    await new RecordingIdentityRepository(db).review({requestId:randomUUID(),sourceId:p.sourceId,requestedId:p.artistId,
     selectionRevision:p.context.selectionRevision,trackId:d.trackId,expectedTargetRevision:current.revision,
     expectedIdentityRevision:p.context.identityRevision,expectedTrackFingerprint:recordingFingerprint(t),expectedLinkRevision:link?.revision??null,
     reference,action:'confirm',reviewer:automaticPrefix+recordingCorrespondencePolicy,
     reason:'Artist-wide recording evidence: '+(d.sharedIsrc?'shared ISRC '+d.sharedIsrc:'unique recording')+'; local edition '+d.localEdition.reason+'; title, performance and duration corroborated. SQL snapshot '+result.generation,
     evidence:[...new Map(references.map(r=>[JSON.stringify(r),r])).values()].map(reference=>({sha256:sha,reference})),songReference,recordingEquivalence:equivalent,
     editionDuration:release&&edition?{release,sha256:sha,durationMs:d.observation.durationMs,disc:edition.disc,position:edition.position,
      correspondence:'recording',recording:reference,trackId:edition.trackId}:null});
   }
  }};
 }
}
