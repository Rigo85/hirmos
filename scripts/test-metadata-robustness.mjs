import assert from 'node:assert/strict';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {RecordingCorrespondenceService} from '../apps/api/dist/metadata/enrichment/recording-correspondence-service.js';
import {PostgresMusicBrainzReader} from '../apps/api/dist/metadata/enrichment/musicbrainz-sql-session.js';
import {catalogTransaction} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {reviewedRecordingReferences,recordingCatalogColumns,recordingFingerprint,RecordingIdentityRepository} from '../apps/api/dist/metadata/enrichment/recording-identity-repository.js';
import {resolveCatalogRanking,validPopularIds} from '../apps/api/dist/metadata/enrichment/popular-resolution.js';
import {randomUUID} from 'node:crypto';

export async function testMetadataRobustness({db,mbUrl}){
 const a=(await db.query("SELECT source_id,remote_artist_id FROM catalog_artists WHERE name='Queensrÿche' AND missing_since IS NULL")).rows[0],key=enrichmentContextKey(['en'],'US');
 const p=await prepareArtist(db,a.source_id,a.remote_artist_id,'metadata-en-sql-v4'),repo=new EnrichmentRepository(db);
 const observe=async result=>{const begun=await repo.begin(p,'listenbrainz','popular',key,p.revision,60000,true);assert.equal(begun.status,'started');await repo.complete(begun.ticket,{capability:'popular',result},168);return (await db.query("SELECT last_diagnostic,invalid_recheck_used,extract(epoch from(next_attempt_at-clock_timestamp())) seconds,positive FROM metadata_enrichment_evidence WHERE source_id=$1 AND remote_artist_id=$2 AND provider='listenbrainz' AND capability='popular'",[a.source_id,a.remote_artist_id])).rows[0];};
 const prior=(await db.query("SELECT positive FROM metadata_enrichment_evidence WHERE source_id=$1 AND remote_artist_id=$2 AND provider='listenbrainz' AND capability='popular'",[a.source_id,a.remote_artist_id])).rows[0].positive;
 let e=await observe({status:'failed',reason:'invalid_response',retryAt:null,diagnostic:'lb-schema-root'});assert.ok(e.seconds>=899&&e.seconds<=1801);assert.equal(e.invalid_recheck_used,true);assert.deepEqual(e.positive,prior);
 e=await observe({status:'failed',reason:'invalid_response',retryAt:null,diagnostic:'lb-json'});assert.ok(e.seconds>86000);assert.deepEqual(e.positive,prior);
 e=await observe({status:'found',...prior});assert.equal(e.invalid_recheck_used,false);
 e=await observe({status:'failed',reason:'invalid_response',retryAt:null,diagnostic:'lb-order'});assert.ok(e.seconds>86000);assert.equal(e.invalid_recheck_used,false);
 console.log('PASS durable one-shot validation recheck, preserved positive and order exclusion');
 for(const reason of ['link_redirect','unsupported_image']){
  const ticket=await repo.begin(p,'musicbrainz-links',reason==='link_redirect'?'biography':'image',key,p.revision,60000,true);assert.equal(ticket.status,'started');
  await repo.complete(ticket.ticket,{capability:ticket.ticket.capability,result:{status:'unresolved',reason}},720);
  const row=(await db.query("SELECT extract(epoch from(next_attempt_at-clock_timestamp())) seconds,last_outcome FROM metadata_enrichment_evidence WHERE source_id=$1 AND remote_artist_id=$2 AND provider='musicbrainz-links' AND capability=$3",[a.source_id,a.remote_artist_id,ticket.ticket.capability])).rows[0];assert.ok(row.seconds>29*86400);assert.equal(row.last_outcome,'unresolved');
 }
 console.log('PASS stable unavailable fields preserve success and avoid 12-hour retry loop');
 // This fixture is selected from real local SQL evidence with a shared ISRC.
 const artist=(await db.query("SELECT source_id,remote_artist_id FROM catalog_artists WHERE name='Europe' AND missing_since IS NULL")).rows[0];assert.ok(artist);
 const reader=new PostgresMusicBrainzReader(mbUrl);
 try{
  const p=await prepareArtist(db,artist.source_id,artist.remote_artist_id,'metadata-en-sql-v4');
  const staged=await new RecordingCorrespondenceService(db,reader).prepare(p,new AbortController().signal,()=>{});assert.ok(staged);
  await catalogTransaction(db,p.sourceId,p.epoch,tx=>staged.apply(tx),true);
  const context=(await prepareArtist(db,p.sourceId,p.artistId,'metadata-en-sql-v4')).context;
  const tracks=(await db.query(`SELECT ${recordingCatalogColumns} FROM catalog_tracks WHERE source_id=$1 AND remote_artist_id=ANY($2::text[])`,[p.sourceId,context.memberIds])).rows;
  const refs=await reviewedRecordingReferences(db,context,tracks),aliases=refs.filter(r=>r.equivalenceKey);assert.ok(aliases.length>1);
  const group=aliases.filter(r=>r.trackId===aliases[0].trackId);assert.ok(group.length>=2);assert.equal(new Set(group.map(r=>r.reviewId)).size,1);
  const t=tracks.find(t=>t.remote_track_id===group[0].trackId),artistRef=context.confirmedIdentities.find(i=>i.reference.namespace==='musicbrainz').reference;
  const ranking={context:{metric:'listen-count',unit:'listens',population:'test',period:null,region:null,limit:null,hasMore:null},entries:group.map((r,i)=>({position:i+1,value:100-i,issues:[],recording:{reference:{kind:'external',value:r.reference},title:t.title,durationMs:t.duration_ms,album:null,credits:[{name:null,reference:artistRef}],version:{status:'unverified',description:null}}}))};
  const resolved=await resolveCatalogRanking(db,context,ranking);assert.equal(resolved.trackIds.length,1);assert.equal(resolved.matches[0].status,'matched');assert.ok(resolved.matches.slice(1).every(m=>m.status==='represented'));
  const selected={trackIds:resolved.trackIds,entries:[{trackId:resolved.trackIds[0],proof:resolved.proofs.get(resolved.trackIds[0]),choice:resolved.matches[0].choice}],matchPolicy:resolved.policy};
  assert.equal((await validPopularIds(db,context,selected)).size,1);
  const linked=(await db.query('SELECT l.revision::text,r.external_id FROM metadata_recording_identity_links l JOIN metadata_recording_identity_reviews r ON r.request_id=l.review_id WHERE l.source_id=$1 AND l.remote_track_id=$2',[p.sourceId,resolved.trackIds[0]])).rows[0];
  const chosen=tracks.find(t=>t.remote_track_id===resolved.trackIds[0]),fresh=await prepareArtist(db,p.sourceId,p.artistId,'metadata-en-sql-v4');
  await new RecordingIdentityRepository(db).review({requestId:randomUUID(),sourceId:p.sourceId,requestedId:p.artistId,selectionRevision:'metadata-en-sql-v4',trackId:chosen.remote_track_id,expectedTargetRevision:fresh.revision,expectedIdentityRevision:context.identityRevision,expectedTrackFingerprint:recordingFingerprint(chosen),expectedLinkRevision:linked.revision,reference:{namespace:'musicbrainz',kind:'recording',id:linked.external_id},action:'revoke',reviewer:'operator:test',reason:'Disposable equivalence revocation check',evidence:[]});
  assert.equal((await validPopularIds(db,context,selected)).size,0);
  assert.ok(!(await reviewedRecordingReferences(db,context,tracks)).some(r=>r.trackId===chosen.remote_track_id));
  console.log('PASS real ISRC aliases retain ranking, deduplicate and revoke together');
 }finally{await reader.close();}
}
