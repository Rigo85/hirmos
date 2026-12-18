import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {RecordingScan} from '../apps/api/dist/metadata/enrichment/recording-scan.js';
import {assertArtistEquivalenceAuthority} from '../apps/api/dist/metadata/enrichment/recording-correspondence-service.js';
import {prepareArtist,transactionDatabase} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {ArtistUnions} from '../apps/api/dist/metadata/enrichment/artist-unions.js';
import {RecordingIdentityRepository,recordingFingerprint} from '../apps/api/dist/metadata/enrichment/recording-identity-repository.js';
import {listenRecordingMetadata} from '../apps/api/dist/scrobbling/recording-metadata.js';
import {captureListen,ListenBrainzRepository} from '../apps/api/dist/scrobbling/listenbrainz-repository.js';
import {EnrichmentJobs} from '../apps/api/dist/metadata/enrichment/enrichment-jobs.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
import {snapshotKey,MusicBrainzSqlError} from '../apps/api/dist/metadata/enrichment/musicbrainz-sql-session.js';
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');assert(['127.0.0.1','localhost'].includes(url.hostname)&&url.pathname==='/hirmos_core_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();const schema='hirmos_recording_'+randomUUID().replaceAll('-','');
await admin.query(`CREATE SCHEMA ${schema}`);url.searchParams.set('options',`-c search_path=${schema} -c statement_timeout=10000`);
const db=createDatabase(url.href);let checks=0;const pass=s=>{checks++;console.log('PASS '+s);};
try{
 for(const file of (await readdir(new URL('../database/migrations/',import.meta.url))).filter(f=>f.endsWith('.sql')).sort())await db.query(await readFile(new URL('../database/migrations/'+file,import.meta.url),'utf8'));
 const source=(await db.query("INSERT INTO music_sources(name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled) VALUES('Synthetic','navidrome','https://music.example.test',decode('00','hex'),1,true) RETURNING id")).rows[0].id;
 await db.query("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'artist','Artist')",[source]);
 await db.query("INSERT INTO catalog_tracks(source_id,remote_track_id,remote_artist_id,title,artist_name,album_name,duration_ms) VALUES($1,'track','artist','Song','Artist','Album',100000)",[source]);
 const mbid=randomUUID(),artistMbid=randomUUID(),policy='test-v1';
 let p=await prepareArtist(db,source,'artist',policy);
 await new ArtistIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:'artist',selectionRevision:policy,expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,reference:{namespace:'musicbrainz',kind:'artist',id:artistMbid},action:'confirm',reviewer:'operator:test',reason:'Controlled mechanics test',evidence:[{sha256:'a'.repeat(64),reference:{namespace:'musicbrainz',kind:'artist',id:artistMbid},localTrackIds:[]}]});
 const snapshot={profile:'test',generation:'1',schema:1,sequence:'1'};
 const alias=randomUUID(),seen=[artistMbid,alias];
 const original=(await prepareArtist(db,source,'artist',policy)).context;
 await assertArtistEquivalenceAuthority(db,original,seen);
 await assert.rejects(assertArtistEquivalenceAuthority(db,{...original,memberIds:['different-artist']},seen),e=>e.code==='identity-review');
 await db.query("UPDATE metadata_artist_identity_links SET state='revoked' WHERE source_id=$1",[source]);
 await assert.rejects(assertArtistEquivalenceAuthority(db,original,seen),e=>e.code==='identity-review');
 await db.query("UPDATE metadata_artist_identity_links SET state='confirmed' WHERE source_id=$1",[source]);
 pass('explicit alias cannot override local revocation or join separately owned artists');
 const reader={read:async(_d,_s,f)=>f({snapshot}),close:async()=>{}};
 let applied=0,prepared=0,mutateDuringPrepare=false,fail=false,sqlFailure=false;
 const service={prepare:async context=>{prepared++;if(sqlFailure)throw Object.assign(Error('Controlled contention'),{code:'55P03'});if(fail)throw Error('Controlled failure');if(mutateDuringPrepare)await db.query("UPDATE catalog_tracks SET title=title||' changed' WHERE source_id=$1",[source]);return {generation:snapshotKey(snapshot),apply:async tx=>{
   applied++;const t=(await tx.query('SELECT * FROM catalog_tracks WHERE source_id=$1 AND remote_track_id=$2',[source,'track'])).rows[0];
   const l=(await tx.query('SELECT revision FROM metadata_recording_identity_links WHERE source_id=$1 AND remote_track_id=$2',[source,'track'])).rows[0];
   const current=await prepareArtist(transactionDatabase(tx),source,'artist',policy);
   await new RecordingIdentityRepository(transactionDatabase(tx)).review({requestId:randomUUID(),sourceId:source,requestedId:'artist',selectionRevision:policy,expectedTargetRevision:current.revision,expectedIdentityRevision:current.context.identityRevision,expectedLinkRevision:l?.revision??null,trackId:'track',expectedTrackFingerprint:recordingFingerprint(t),reference:{namespace:'musicbrainz',kind:'recording',id:mbid},action:'confirm',reviewer:'operator:test',reason:'Controlled mechanics test',evidence:[{sha256:'b'.repeat(64),reference:{namespace:'musicbrainz',kind:'recording',id:mbid}}]});
  }};}};
 const scan=new RecordingScan(db,reader,policy,undefined,console.log,service);
 const mapped=()=>db.transaction(tx=>listenRecordingMetadata(tx,source,'track'));
 assert.deepEqual(await mapped(),{});assert.equal(await scan.enqueueDue(),1);assert.equal(await scan.enqueueDue(),0);
 await Promise.all([scan.runNext('a'),scan.runNext('b')]);assert.equal(applied,1);assert.equal(await scan.runNext('c'),false);assert.deepEqual(await mapped(),{recording_mbid:mbid});
 assert.equal((await db.query('SELECT count(*)::int n FROM metadata_enrichment_providers')).rows[0].n,0);
 pass('scan independent of rankings; concurrent claim deduplicates; confirmed MBID readable');
 assert.equal(await scan.enqueueDue(),0);assert.equal(await scan.runNext('c'),false);await db.query("UPDATE catalog_tracks SET title=title WHERE source_id=$1",[source]);assert.equal(await scan.enqueueDue(),0);
 pass('unchanged sync does not repeat discovery');
 await db.query("UPDATE catalog_tracks SET duration_ms=100001 WHERE source_id=$1",[source]);assert.deepEqual(await mapped(),{});assert.equal(await scan.enqueueDue(),1);await scan.runNext('c');assert.equal(applied,2);assert.deepEqual(await mapped(),{recording_mbid:mbid});
 pass('modified track invalidates ID and schedules discovery');
 snapshot.sequence='2';assert.equal(await scan.enqueueDue(),1);await scan.runNext('c');assert.equal(applied,3);pass('MB generation change reevaluates without catalog changes');
 await db.query("UPDATE catalog_tracks SET duration_ms=100002 WHERE source_id=$1",[source]);await scan.enqueueDue();await db.query("INSERT INTO metadata_artist_pauses(source_id,remote_artist_id,provider,reviewer) VALUES($1,'artist','musicbrainz-identity','operator:test')",[source]);assert.equal(await scan.runNext('c'),false);await db.query('UPDATE metadata_artist_pauses SET active=false');await scan.runNext('c');assert.equal(applied,4);pass('operator pause blocks recording work');
 await db.query("UPDATE catalog_tracks SET duration_ms=100003 WHERE source_id=$1",[source]);await scan.enqueueDue();mutateDuringPrepare=true;await scan.runNext('c');assert.equal(applied,4);mutateDuringPrepare=false;await scan.enqueueDue();await scan.runNext('c');assert.equal(applied,5);pass('catalog change during SQL rejects stale publication');
 await db.query("UPDATE catalog_tracks SET duration_ms=100004 WHERE source_id=$1",[source]);await scan.enqueueDue();fail=true;for(let i=0;i<6;i++){await scan.runNext('c');await db.query('UPDATE metadata_recording_scans SET next_attempt_at=clock_timestamp()');}
 const count=prepared;assert.equal(await scan.runNext('c'),false);assert.equal(await scan.enqueueDue(),0);assert.equal(prepared,count);pass('six-attempt budget cannot be reset by unchanged sync');
 fail=false;snapshot.sequence='3';await scan.enqueueDue();await scan.runNext('c');assert.deepEqual(await mapped(),{recording_mbid:mbid});
 await db.query("UPDATE catalog_tracks SET duration_ms=100005 WHERE source_id=$1",[source]);await scan.enqueueDue();
 const interrupted=code=>new RecordingScan(db,reader,policy,undefined,()=>{},{prepare:async()=>{throw new MusicBrainzSqlError(code);}});
 for(let i=0;i<8;i++){
  assert.equal(await interrupted(i%2?'busy':'maintenance').runNext('wait'),true);
  const q=(await db.query('SELECT attempts,lease_owner,next_attempt_at>clock_timestamp() deferred FROM metadata_recording_scans')).rows[0];
  assert.equal(q.attempts,0);assert.equal(q.lease_owner,null);assert.equal(q.deferred,true);
  await db.query('UPDATE metadata_recording_scans SET next_attempt_at=clock_timestamp()');
 }
 assert.equal(await scan.runNext('recovered'),true);assert.deepEqual(await mapped(),{recording_mbid:mbid});
 pass('busy and maintenance never exhaust the scan and recover in the same generation');
 await db.query("UPDATE catalog_tracks SET duration_ms=100006 WHERE source_id=$1",[source]);await scan.enqueueDue();
 assert.equal(await interrupted('identity-review').runNext('review'),true);assert.equal(await scan.enqueueDue(),0);
 assert.equal(await scan.runNext('no-retry'),false);assert.equal((await db.query('SELECT last_error FROM metadata_recording_scans')).rows[0].last_error,'identity-review');
 pass('unresolvable artist is held for review until inputs change');
 await db.query("UPDATE catalog_tracks SET artist_name='ARTIST',musicbrainz_recording_id=$2 WHERE source_id=$1",[source,randomUUID()]);
 assert.deepEqual(await mapped(),{});assert.equal(await scan.enqueueDue(),1);await scan.runNext('c');assert.deepEqual(await mapped(),{recording_mbid:mbid});
 pass('artist spelling and source MBID changes invalidate and reschedule; unvalidated tag is never sent');
 // A stale worker cannot publish after another owner has reclaimed its lease.
 const staleService={prepare:async()=>{await db.query("UPDATE metadata_recording_scans SET lease_owner=$1",[randomUUID()]);return {generation:snapshotKey(snapshot),apply:async()=>{throw Error('Must never publish');}};}};
 snapshot.sequence='4';await scan.enqueueDue();await new RecordingScan(db,reader,policy,undefined,()=>{},staleService).runNext('stale');
 assert.equal((await db.query('SELECT completed_key=wanted_key done FROM metadata_recording_scans')).rows[0].done,false);
 await db.query("UPDATE metadata_recording_scans SET lease_until=clock_timestamp()-interval '1 second'");await scan.runNext('recovered');
 assert.equal((await db.query('SELECT completed_key=wanted_key done FROM metadata_recording_scans')).rows[0].done,true);
 pass('lost lease rejects stale publication and expired lease recovers');
 snapshot.sequence='5';await scan.enqueueDue();await db.query('UPDATE music_sources SET enabled=false WHERE id=$1',[source]);
 await scan.enqueueDue();assert.equal(await scan.runNext('disabled'),false);
 assert.equal((await db.query('SELECT completed_key=wanted_key done,last_error FROM metadata_recording_scans')).rows[0].last_error,'identity_unavailable');
 await db.query('UPDATE music_sources SET enabled=true WHERE id=$1',[source]);assert.equal(await scan.enqueueDue(),1);await scan.runNext('returned');
 assert.equal((await db.query('SELECT completed_key=wanted_key done,last_error FROM metadata_recording_scans')).rows[0].last_error,null);
 pass('unclaimable work closes and reopens when source returns with identical inputs');
 // Local SQL failures have a separate finite budget and a changed input reopens them.
 await db.query("UPDATE catalog_tracks SET duration_ms=100009 WHERE source_id=$1",[source]);await scan.enqueueDue();sqlFailure=true;
 for(let i=0;i<20;i++){assert(await scan.runNext('local-fault'));await db.query('UPDATE metadata_recording_scans SET next_attempt_at=clock_timestamp()');}
 assert.equal(await scan.runNext('local-exhausted'),false);
 assert.deepEqual((await db.query('SELECT attempts,local_failures FROM metadata_recording_scans')).rows[0],{attempts:0,local_failures:20});
 assert.equal(await scan.enqueueDue(),0);sqlFailure=false;
 await db.query("UPDATE catalog_tracks SET duration_ms=100010 WHERE source_id=$1",[source]);assert.equal(await scan.enqueueDue(),1);await scan.runNext('new-input');
 assert.equal((await db.query('SELECT local_failures FROM metadata_recording_scans')).rows[0].local_failures,0);
 pass('local SQL contention has twenty deferrals, no technical attempts, and new input reopens it');
 // One pending identity fences scans and dependent providers regardless of lane.
 await new EnrichmentRepository(db).configureProvider({sourceId:source,provider:'identity-test',configurationRevision:'test',capabilities:['identity'],fetchEnabled:true,allowedOrigins:['test']},null);
 await new EnrichmentRepository(db).configureProvider({sourceId:source,provider:'photo-test',configurationRevision:'test',capabilities:['image'],fetchEnabled:true,allowedOrigins:['test']},null);
 const dependencies=new EnrichmentJobs(db,{sourceId:source,artistIds:['artist']});
 await dependencies.enqueue(source,'artist','identity-test');await dependencies.enqueue(source,'artist','photo-test');
 await db.query("UPDATE catalog_tracks SET duration_ms=100011 WHERE source_id=$1",[source]);
 assert.equal(await scan.enqueueDue(),0);assert.equal(await scan.runNext('dependency'),false);assert.equal(await dependencies.claim('photo',60000,['photo-test']),null);
 const identityJob=await dependencies.claim('identity',60000,['identity-test']);assert(identityJob);await dependencies.finish(identityJob,null,null);
 assert.equal(await scan.enqueueDue(),1);await scan.runNext('after-identity');const photo=await dependencies.claim('photo',60000,['photo-test']);assert(photo);await dependencies.finish(photo,null,null);
 await db.query("UPDATE metadata_enrichment_providers SET fetch_enabled=false WHERE provider IN ('identity-test','photo-test')");
 pass('pending identity holds its dependent scan and provider, then releases both');
 const user=(await db.query("INSERT INTO users(email,display_name,role) VALUES('owner@example.test','Owner','user') RETURNING id")).rows[0].id;
 await db.query("INSERT INTO listenbrainz_connections(user_id,username,token_ciphertext,key_version,enabled_at) VALUES($1,'example',decode('00','hex'),1,clock_timestamp()-interval '10 minutes')",[user]);
 const execution={userId:user,origin:'online',executionId:randomUUID(),sourceId:source,trackId:'track',startedAt:new Date(),heardMs:60000};
 await db.transaction(tx=>captureListen(tx,execution));const deliveries=new ListenBrainzRepository(db);await deliveries.prepare(await deliveries.claim());const payload=(await db.query('SELECT payload FROM listenbrainz_listens')).rows[0].payload;assert.equal(payload.payload[0].track_metadata.additional_info.recording_mbid,mbid);
 await db.query("UPDATE metadata_recording_identity_links SET state='revoked'");assert.deepEqual(await mapped(),{});await db.transaction(tx=>captureListen(tx,execution));assert.deepEqual((await db.query('SELECT payload FROM listenbrainz_listens')).rows[0].payload,payload);
 await db.transaction(tx=>captureListen(tx,{...execution,executionId:randomUUID(),origin:'offline'}));await deliveries.prepare(await deliveries.claim());assert.equal((await db.query("SELECT payload FROM listenbrainz_listens WHERE origin='offline'")).rows[0].payload.payload[0].track_metadata.additional_info.recording_mbid,undefined);pass('payload includes MBID; retries immutable; revoked IDs omitted in new listens');
 await db.query("UPDATE metadata_recording_identity_links SET state='confirmed'");await db.query("UPDATE metadata_artist_identity_links SET state='revoked'");assert.deepEqual(await mapped(),{});pass('revoked artist invalidates recording metadata');
 const locker=new pg.Client({connectionString:url.href});await locker.connect();await locker.query('BEGIN');await locker.query("SELECT pg_advisory_xact_lock(hashtextextended(('catalog_artists'::regclass::oid)::text || ':hirmos-enrichment',0))");try{assert.deepEqual(await mapped(),{});}finally{await locker.query('ROLLBACK');await locker.end();}pass('busy catalog skips optional lookup without waiting');
 await db.query("UPDATE metadata_artist_identity_links SET state='confirmed'");
 await new EnrichmentRepository(db).configureProvider({sourceId:source,provider:'listenbrainz',configurationRevision:'test',capabilities:['popular'],fetchEnabled:true,allowedOrigins:['listenbrainz']},null);
 const cacheRepo=new EnrichmentRepository(db),current=await prepareArtist(db,source,'artist',policy);
 const key=enrichmentContextKey(['en'],'US');const receipt=await cacheRepo.begin(current,'listenbrainz','popular',key,current.revision,60000,true);assert.equal(receipt.status,'started');
 const track=(await db.query('SELECT * FROM catalog_tracks WHERE source_id=$1',[source])).rows[0];
 const provenance={provider:'listenbrainz',observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['listenbrainz'],evidence:['controlled-test']},attribution:[],persistence:'allowed'};
 await cacheRepo.complete(receipt.ticket,{capability:'popular',result:{status:'found',provenance,value:{context:{metric:'controlled-order',unit:'listens',population:'test',period:null,region:null,limit:null,hasMore:false},entries:[{position:1,value:1,issues:[],recording:{reference:{kind:'external',value:{namespace:'musicbrainz',kind:'recording',id:mbid}},title:track.title,durationMs:track.duration_ms,album:track.album_name,credits:[{name:'Artist',reference:{namespace:'musicbrainz',kind:'artist',id:artistMbid}}],version:{status:'unverified',description:null}}}]}}},168);
 const jobs=new EnrichmentJobs(db,{sourceId:source,artistIds:['artist']});
 const queued=async()=>(await db.query("SELECT * FROM background_jobs WHERE kind='metadata_enrichment' AND payload->>'provider'='listenbrainz'")).rows[0];
 // Before the claim: local request is consumed exactly once, without provider construction.
 const coordinator=new EnrichmentCoordinator(db,async()=>{throw Error('Must not fetch for local reselection');},
   {revision:policy,providerOrder:[],popularProviderOrder:['listenbrainz']});
 await jobs.requestReselection(source,'artist','listenbrainz');
 assert.equal(await coordinator.runNext('early',undefined,['listenbrainz']),true);
 assert.equal((await queued()).status,'completed');assert.equal((await queued()).payload.reselectRequest,undefined);
 pass('early local reselection completes without provider HTTP');
 // Late request: an older worker cannot acknowledge it or lose it at finish.
 await jobs.enqueue(source,'artist','listenbrainz');const active=await jobs.claim('older',60000,['listenbrainz']);assert(active);
 await jobs.requestReselection(source,'artist','listenbrainz');const late=(await queued()).payload.reselectRequest;
 assert.equal((await queued()).lease_owner,active.owner);await jobs.finish(active,null,null);
 assert.equal((await queued()).status,'pending');assert.equal((await queued()).payload.reselectRequest,late);
 assert.equal(await coordinator.runNext('later',undefined,['listenbrainz']),true);assert.equal((await queued()).status,'completed');
 pass('reselection arriving after claim survives old finish and runs locally');
 // New request during a local pass also survives; manual refresh remains separate.
 await jobs.requestReselection(source,'artist','listenbrainz');const local=await jobs.claim('local',60000,['listenbrainz']);assert(local);
 await jobs.requestReselection(source,'artist','listenbrainz');await jobs.requestPopular(source);await jobs.finish(local,null,null);
 assert.equal((await queued()).status,'pending');assert((await queued()).payload.reselectRequest);assert((await queued()).payload.refreshRequest);
 const manual=await jobs.claim('manual',60000,['listenbrainz']);assert(manual);await jobs.finish(manual,null,null);
 assert.equal((await queued()).status,'completed');assert.equal((await queued()).payload.reselectRequest,undefined);assert.equal((await queued()).payload.refreshRequest,undefined);
 pass('newer local and manual requests survive; neither marker acknowledges the other');
 // Without reusable evidence, a local marker must not swallow due provider work.
 await db.query("DELETE FROM metadata_enrichment_evidence WHERE provider='listenbrainz'");
 let fetched=0;const freshCoordinator=new EnrichmentCoordinator(db,async()=>({id:'listenbrainz',capabilities:['popular'],observe:async()=>{fetched++;return[{capability:'popular',result:{status:'empty',provenance}}];}}),{revision:policy,providerOrder:[],popularProviderOrder:['listenbrainz']});
 await jobs.requestReselection(source,'artist','listenbrainz');assert(await freshCoordinator.runNext('uncached',undefined,['listenbrainz']));assert.equal(fetched,1);assert.equal((await queued()).status,'completed');
 await jobs.requestReselection(source,'artist','listenbrainz');assert(await freshCoordinator.runNext('negative-cache',undefined,['listenbrainz']));assert.equal(fetched,1);
 pass('missing cache continues due provider work; valid empty cache avoids refetch');
 await db.query("UPDATE background_jobs SET status='failed',available_at=clock_timestamp()+interval '1 hour',metadata_failures=3,last_error_code='provider_temporarily_unavailable' WHERE id=$1",[(await queued()).id]);
 const waiting=await queued();await jobs.requestReselection(source,'artist','listenbrainz');const waitingAfter=await queued();
 assert.equal(waitingAfter.status,'failed');assert.equal(waitingAfter.available_at.getTime(),waiting.available_at.getTime());assert.equal(waitingAfter.metadata_failures,3);assert.equal(waitingAfter.last_error_code,waiting.last_error_code);assert.equal(await jobs.claim('blocked',60000,['listenbrainz']),null);
 await db.query("INSERT INTO metadata_artist_pauses(source_id,remote_artist_id,provider,reviewer) VALUES($1,'artist','listenbrainz','operator:test')",[source]);
 const pausedMarker=(await queued()).payload.reselectRequest;await jobs.requestReselection(source,'artist','listenbrainz');assert.equal((await queued()).payload.reselectRequest,pausedMarker);
 pass('local request preserves provider backoff, failure budget and operator pause');
 await db.query("UPDATE metadata_artist_pauses SET active=false WHERE provider='listenbrainz'");
 await cacheRepo.noteDataGeneration(source,'listenbrainz','local-budget-generation-1');
 await db.query("UPDATE background_jobs SET status='completed',last_error_code='local_retry_exhausted',local_failures=20,metadata_failures=3 WHERE payload->>'provider'='listenbrainz'");
 await cacheRepo.noteDataGeneration(source,'listenbrainz','local-budget-generation-1');assert.equal((await queued()).status,'completed');
 await cacheRepo.noteDataGeneration(source,'listenbrainz','local-budget-generation-2');assert.equal((await queued()).status,'pending');assert.equal((await queued()).local_failures,0);assert.equal((await queued()).metadata_failures,3);
 pass('unchanged generation cannot reset exhausted local work; a new generation does without spending provider budget');
 // A real change of representative invalidates the former link by trigger.
 // Keep that history, but require fresh authority over the exact same GID.
 const auto='automatic:artist-catalog-v4';
 async function confirm(id,gid,reviewer){
  const target=await prepareArtist(db,source,id,policy);
  const reference={namespace:'musicbrainz',kind:'artist',id:gid};
  await new ArtistIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:id,selectionRevision:policy,
   expectedTargetRevision:target.revision,expectedIdentityRevision:target.context.identityRevision,expectedLinkRevision:null,
   reference,action:'confirm',reviewer,reason:'Representative change',evidence:[{sha256:'c'.repeat(64),reference,localTrackIds:[]}]});
 }
 async function regroup(prefix,oldReviewer=auto,same=true){
  const old=prefix+'-former',preferred=prefix+'-preferred',gid=randomUUID(),redirect=randomUUID();
  await db.query("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,$2,$2),($1,$3,$3)",[source,old,preferred]);
  await confirm(old,same?gid:redirect,oldReviewer);
  await new ArtistUnions(db).linkManual(source,[old,preferred],preferred,preferred,'operator:test');
  const refs=[gid,redirect];
  const before=(await prepareArtist(db,source,preferred,policy)).context;
  assert.equal(before.confirmedIdentities.length,0);
  await assert.rejects(assertArtistEquivalenceAuthority(db,before,refs),{code:'identity-review'});
  await confirm(preferred,gid,auto);
  const context=(await prepareArtist(db,source,preferred,policy)).context;
  const previous=(await db.query("SELECT * FROM metadata_artist_identity_links WHERE source_id=$1 AND remote_artist_id=$2",[source,old])).rows[0];
  assert.equal(previous.state,'needs_review');
  return {context,refs,old,previous};
 }
 const group=await regroup('same');
 const check=(g,ctx=g.context,refs=g.refs)=>assertArtistEquivalenceAuthority(db,ctx,refs);
 await check(group);
 assert.deepEqual((await db.query("SELECT * FROM metadata_artist_identity_links WHERE source_id=$1 AND remote_artist_id=$2",[source,group.old])).rows[0],group.previous);
 await assert.rejects(check(group,{...group.context,identityRevision:'f'.repeat(64)}),{code:'identity-review'});
 await assert.rejects(check(group,{...group.context,confirmedIdentities:[]}),{code:'identity-review'});
 await assert.rejects(check(group,group.context,[...group.refs,artistMbid]),{code:'identity-review'});
 await assert.rejects(check(await regroup('redirect',auto,false)),{code:'identity-review'});
 await assert.rejects(check(await regroup('manual','operator:test')),{code:'identity-review'});
 pass('only a newer confirmation of the exact same GID supersedes a former automatic member, preserving review history');
 const formerKey=[source,group.old];
 await db.query("UPDATE metadata_artist_identity_links SET effective_active=false WHERE source_id=$1 AND remote_artist_id=$2",formerKey);
 await assert.rejects(check(group),{code:'identity-review'});
 await db.query(`WITH suspension AS (INSERT INTO metadata_artist_identity_suspensions
  (id,source_id,remote_artist_id,reason,policy,previous_links,proposed_references,evidence)
  VALUES($3,$1,$2,'automatic-reference-changed','test','[]','[]','{}') RETURNING id)
  UPDATE metadata_artist_identity_links SET effective_active=true,suspension_id=(SELECT id FROM suspension)
  WHERE source_id=$1 AND remote_artist_id=$2`,[...formerKey,randomUUID()]);
 await assert.rejects(check(group),{code:'identity-review'});
 await db.query("UPDATE metadata_artist_identity_links SET suspension_id=NULL,state='revoked' WHERE source_id=$1 AND remote_artist_id=$2",formerKey);
 await assert.rejects(check(group),{code:'identity-review'});
 pass('inactive, suspended and revoked former members still block equivalent recordings');
 console.log(`${checks} recording scan PostgreSQL integration groups passed`);
}finally{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
