import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {PostgresMusicBrainzReader} from '../apps/api/dist/metadata/enrichment/musicbrainz-sql-session.js';
import {RecordingCorrespondenceService} from '../apps/api/dist/metadata/enrichment/recording-correspondence-service.js';
import {prepareArtist,catalogTransaction,transactionDatabase} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {RecordingIdentityRepository,recordingFingerprint,recordingCatalogColumns} from '../apps/api/dist/metadata/enrichment/recording-identity-repository.js';
import {PopularRepository} from '../apps/api/dist/metadata/enrichment/popular-repository.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
export async function testAutomaticRecordings({db,mbUrl,out}){
 const pass=m=>console.log('PASS '+m),policy='metadata-en-sql-v4',key=enrichmentContextKey(['en'],'US');
 const a=(await db.query(`SELECT a.source_id,a.remote_artist_id FROM catalog_artists a JOIN metadata_artist_identity_links l USING(source_id,remote_artist_id)
 WHERE a.name='Queensrÿche' AND l.state='confirmed' AND l.namespace='musicbrainz'`)).rows[0];assert.ok(a);
 const source=a.source_id,artist=a.remote_artist_id,context=()=>prepareArtist(db,source,artist,policy);
 const fingerprint=async()=>(await db.query(`SELECT md5(string_agg(md5(to_jsonb(t)::text),'' ORDER BY remote_track_id)) h FROM catalog_tracks t WHERE source_id=$1`,[source])).rows[0].h;
 const observation={capability:'popular',result:{status:'found',...(await db.query("SELECT positive FROM metadata_enrichment_evidence WHERE source_id=$1 AND remote_artist_id=$2 AND provider='listenbrainz' AND capability='popular'",[source,artist])).rows[0].positive}};
 await db.query("DELETE FROM metadata_recording_identity_reviews WHERE reviewer LIKE 'automatic:%'");
 await db.query('DELETE FROM metadata_recording_correspondence_evidence');
 await db.query("DELETE FROM metadata_enrichment_selections WHERE capability='popular'");
 await db.query('DELETE FROM artist_top_songs_items');await db.query('DELETE FROM artist_top_songs_state');
 const before=await fingerprint(),reader=new PostgresMusicBrainzReader(mbUrl),service=new RecordingCorrespondenceService(db,reader);
 const counts=async()=>(await db.query('SELECT (SELECT count(*)::int FROM metadata_recording_identity_reviews) reviews,(SELECT count(*)::int FROM metadata_recording_correspondence_evidence) proofs')).rows[0];
 try{
  let p=await context();const empty=await counts();assert.equal(empty.proofs,0);
  const staged=await service.prepare(p,new AbortController().signal,()=>{});assert.ok(staged);assert.deepEqual(await counts(),empty);
  await assert.rejects(catalogTransaction(db,source,p.epoch,async tx=>{await staged.apply(tx);throw Error('test rollback');},true),/test rollback/);
  assert.deepEqual(await counts(),empty);pass('SQL staging is read only; failed application rolls back evidence and every correspondence');
  await catalogTransaction(db,source,p.epoch,tx=>staged.apply(tx),true);
  const applied=await counts();assert.ok(applied.reviews>100);assert.equal(applied.proofs,1);
  assert.ok((await db.query("SELECT count(*)::int n FROM metadata_recording_identity_reviews r JOIN catalog_tracks t USING(source_id,remote_track_id) WHERE r.edition_duration->>'correspondence'='recording' AND ((r.edition_duration->>'position')::int IS DISTINCT FROM t.track_number OR (r.edition_duration->>'disc')::int IS DISTINCT FROM COALESCE(t.disc_number,1))")).rows[0].n>0);
  pass('proofs can use a different album/disc/position while retaining the actual remote positions');
  assert.equal(await fingerprint(),before);pass('fresh artist-wide search produces durable proofs without changing any library track');
  p=await context();const repo=new EnrichmentRepository(db),ticket=await repo.begin(p,'listenbrainz','popular',key,p.revision,60000,true);assert.equal(ticket.status,'started');assert.equal(await repo.complete(ticket.ticket,observation,168),'applied');
  const publication=await new PopularRepository(db).publish(p,key,['listenbrainz']);assert.equal(publication,'published');
  const selected=await new PopularRepository(db).read(await context());assert.ok(selected.selection.value.trackIds.length>20);
  assert.equal(new Set(selected.selection.value.trackIds).size,selected.selection.value.trackIds.length);
  pass('real fresh ListenBrainz ranking publishes local playable IDs through existing guarded resolver');
  p=await context();const repeat=await service.prepare(p,new AbortController().signal,()=>{});await catalogTransaction(db,source,p.epoch,tx=>repeat.apply(tx),true);
  assert.deepEqual(await counts(),applied);pass('retry does not duplicate proofs or decisions');
  const chosen=(await db.query(`SELECT l.remote_track_id,l.revision::text,r.external_id FROM metadata_recording_identity_links l JOIN metadata_recording_identity_reviews r ON r.request_id=l.review_id WHERE l.source_id=$1 AND r.remote_artist_id=$2 AND l.state='confirmed' ORDER BY l.remote_track_id LIMIT 1`,[source,artist])).rows[0];
  p=await context();const t=(await db.query(`SELECT ${recordingCatalogColumns} FROM catalog_tracks WHERE source_id=$1 AND remote_track_id=$2`,[source,chosen.remote_track_id])).rows[0];
  const oldProof=(await db.query('SELECT edition_duration,evidence FROM metadata_recording_identity_reviews WHERE source_id=$1 AND remote_track_id=$2 ORDER BY revision DESC LIMIT 1',[source,t.remote_track_id])).rows[0];
  assert.ok(oldProof.edition_duration);
  const {correspondence,recording,trackId,...legacyEdition}=oldProof.edition_duration;
  const legacyInput={requestId:randomUUID(),sourceId:source,requestedId:artist,selectionRevision:policy,trackId:t.remote_track_id,
   expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedTrackFingerprint:recordingFingerprint(t),
   expectedLinkRevision:chosen.revision,reference:{namespace:'musicbrainz',kind:'recording',id:chosen.external_id},action:'confirm',reviewer:'operator:test',reason:'Legacy proof guards',evidence:oldProof.evidence};
  await assert.rejects(new RecordingIdentityRepository(db).review({...legacyInput,editionDuration:{...legacyEdition,position:(t.track_number??1)+1}}),/conflicts/);
  await assert.rejects(new RecordingIdentityRepository(db).review({...legacyInput,editionDuration:{...legacyEdition,position:t.track_number,disc:t.disc_number??1,durationMs:t.duration_ms+30000}}),/conflicts/);
  await assert.rejects(new RecordingIdentityRepository(db).review({...legacyInput,evidence:[],editionDuration:oldProof.edition_duration}),/Invalid recording identity review/);
  pass('legacy edition position/duration and mandatory recording evidence guards remain effective');
  await new RecordingIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:artist,selectionRevision:policy,
   trackId:t.remote_track_id,expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedTrackFingerprint:recordingFingerprint(t),
   expectedLinkRevision:chosen.revision,reference:{namespace:'musicbrainz',kind:'recording',id:chosen.external_id},action:'revoke',reviewer:'operator:test',reason:'Only disposable test database',evidence:[]});
  p=await context();const afterRevoke=await service.prepare(p,new AbortController().signal,()=>{});await catalogTransaction(db,source,p.epoch,tx=>afterRevoke.apply(tx),true);
  assert.equal((await db.query('SELECT state FROM metadata_recording_identity_links WHERE source_id=$1 AND remote_track_id=$2',[source,t.remote_track_id])).rows[0].state,'revoked');
  pass('automatic rerun cannot override a manual revocation');
  const prior=await counts();const failing=new RecordingCorrespondenceService(db,{read:async()=>{throw Error('simulated SQL failure');},close:async()=>{}});
  await assert.rejects(failing.prepare(await context(),new AbortController().signal,()=>{}),/simulated SQL failure/);assert.deepEqual(await counts(),prior);
  pass('failed SQL observation preserves current proofs');
  // Exercise actual coordinator ordering/lease and cached ranking, no external HTTP.
  let prepares=0,providerReads=0;
  const coordinator=new EnrichmentCoordinator(db,async()=>({id:'listenbrainz',capabilities:['popular'],observe:async()=>{providerReads++;return [observation];}}),
   {revision:policy,providerOrder:[],popularProviderOrder:['listenbrainz']},()=>{},undefined,{sourceId:source,artistIds:[artist]},
   {prepare:async(...args)=>{prepares++;return service.prepare(...args);}});
  await coordinator.enqueue(source,artist,'listenbrainz');assert.equal(await coordinator.runNext('test-recording-worker',undefined,['listenbrainz']),true);
  assert.equal(prepares,1);assert.equal(providerReads,1);
  assert.equal((await db.query("SELECT status FROM background_jobs WHERE kind='metadata_enrichment' AND payload->>'remoteId'=$1 AND payload->>'provider'='listenbrainz' ORDER BY created_at DESC LIMIT 1",[artist])).rows[0]?.status,'completed');
  pass('coordinator reconstructs proofs before observation tickets and finishes its guarded job');
  p=await context();const stale=await service.prepare(p,new AbortController().signal,()=>{});
  await db.query('UPDATE catalog_tracks SET duration_ms=duration_ms+1 WHERE source_id=$1 AND remote_track_id=$2',[source,t.remote_track_id]);
  await assert.rejects(catalogTransaction(db,source,p.epoch,tx=>stale.apply(tx),true),/context changed/);
  await db.query('UPDATE catalog_tracks SET duration_ms=$3 WHERE source_id=$1 AND remote_track_id=$2',[source,t.remote_track_id,t.duration_ms]);
  pass('catalog change after SQL read rejects publication under the catalog fence');
  writeFileSync(out+'/real-test-result.json',JSON.stringify({artist:'Queensrÿche',applied,publication,popular:selected.selection.value.trackIds.length,libraryUnchanged:await fingerprint()===before})+'\n');
 }finally{await reader.close();}
}
