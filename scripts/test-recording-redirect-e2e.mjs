// Offline acceptance test. Disposable PG16 only. No provider HTTP or PM2.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {PostgresMusicBrainzReader} from '../apps/api/dist/metadata/enrichment/musicbrainz-sql-session.js';
import {resolveMusicBrainzGids} from '../apps/api/dist/metadata/enrichment/musicbrainz-gid-resolution.js';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {RecordingIdentityRepository,recordingFingerprint} from '../apps/api/dist/metadata/enrichment/recording-identity-repository.js';
import {RecordingScan} from '../apps/api/dist/metadata/enrichment/recording-scan.js';
import {parseListenBrainzRanking} from '../apps/api/dist/metadata/enrichment/listenbrainz-provider.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {PopularRepository} from '../apps/api/dist/metadata/enrichment/popular-repository.js';
import {captureListen} from '../apps/api/dist/scrobbling/listenbrainz-repository.js';
import {verifyReleaseGroupMerges} from './fixtures/release-group-merges.mjs';

const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(url.hostname==='127.0.0.1'&&url.pathname==='/hirmos_core_test'&&!url.search);
const mbUrl=new URL('/hirmos_mb_test_redirect',url);
const mb=new pg.Client({connectionString:mbUrl.href});
const reader=new PostgresMusicBrainzReader(mbUrl.href),db=createDatabase(url.href);
const old='d8a93d0c-22a4-4594-9fd3-e5d2a1d5c4e3',now='4d60ac99-1558-49b1-a740-e07ce0ffa2e8';
const title='主観',artist=randomUUID(),policy='test-redirect',key=enrichmentContextKey(['en'],'US');
const failures=[];
function check(label,actual,expected){
 try{assert.deepEqual(actual,expected);console.log('PASS',label);}
 catch{failures.push(label);console.error('FAIL',label,JSON.stringify({actual,expected}));}
}
try{
 await mb.connect();
 for(const conn of [mb,db])assert.equal((await conn.query("SELECT count(*)::int n FROM pg_class WHERE relnamespace='public'::regnamespace")).rows[0].n,0,'requires empty test databases');
 await mb.query(`CREATE SCHEMA musicbrainz;
 CREATE FUNCTION musicbrainz.musicbrainz_unaccent(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT $1';
 SET search_path=musicbrainz,public;
 CREATE TABLE replication_control(current_schema_sequence int,current_replication_sequence bigint);
 INSERT INTO replication_control VALUES(31,190935);
 CREATE TABLE artist(id int PRIMARY KEY,gid uuid UNIQUE,name text);
 CREATE TABLE artist_alias(name text); CREATE TABLE artist_credit_name(artist_credit int,artist int,name text);
 CREATE TABLE artist_gid_redirect(gid uuid PRIMARY KEY,new_id int);
 CREATE TABLE recording(id int PRIMARY KEY,gid uuid UNIQUE,name text,length int,comment text,artist_credit int);
 CREATE TABLE recording_gid_redirect(gid uuid PRIMARY KEY,new_id int);
 CREATE TABLE release(id int PRIMARY KEY,gid uuid,name text);
 CREATE TABLE medium(id int PRIMARY KEY,release int,name text,position int);
 CREATE TABLE track(id int PRIMARY KEY,gid uuid,name text,length int,recording int,artist_credit int,medium int,position int);
 CREATE TABLE isrc(recording int,isrc text); CREATE TABLE l_recording_work(entity0 int,entity1 int,link int);
 CREATE TABLE link(id int,link_type int); CREATE TABLE link_type(id int,name text);
 CREATE TABLE work(id int,gid uuid,name text); CREATE TABLE link_attribute(link int,attribute_type int); CREATE TABLE link_attribute_type(id int,name text);
 RESET search_path`);
 await mb.query('INSERT INTO musicbrainz.artist VALUES(1,$1,\'Artist\')',[artist]);
 await mb.query("INSERT INTO musicbrainz.artist_credit_name VALUES(1,1,'Artist')");
 await mb.query("INSERT INTO musicbrainz.recording VALUES(1,$1,$3,100000,'',1),(35455238,$2,$3,100000,'',1)",[old,now,title]);
 await mb.query(await readFile(new URL('../tools/musicbrainz-sql/profile.sql',import.meta.url),'utf8'));
 for(const file of (await readdir(new URL('../database/migrations/',import.meta.url))).filter(f=>f.endsWith('.sql')).sort())
  await db.query(await readFile(new URL('../database/migrations/'+file,import.meta.url),'utf8'));
 const source=(await db.query("INSERT INTO music_sources(name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled) VALUES('Synthetic','navidrome','https://music.example.test',decode('00','hex'),1,true) RETURNING id")).rows[0].id;
 await db.query("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'artist','Artist')",[source]);
 await db.query("INSERT INTO catalog_tracks(source_id,remote_track_id,remote_artist_id,title,artist_name,album_name,duration_ms) VALUES($1,'copy','artist',$2,'Artist','Album',100000)",[source,title]);
 const prepared=()=>prepareArtist(db,source,'artist',policy);
 const a=await prepared(),aref={namespace:'musicbrainz',kind:'artist',id:artist};
 await new ArtistIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:'artist',selectionRevision:policy,expectedTargetRevision:a.revision,expectedIdentityRevision:a.context.identityRevision,expectedLinkRevision:null,reference:aref,action:'confirm',reviewer:'operator:test',reason:'Controlled artist identity',evidence:[{sha256:'a'.repeat(64),reference:aref,localTrackIds:[]}]});
 async function review(action,id=old,annotations={}){
  const p=await prepared(),ref={namespace:'musicbrainz',kind:'recording',id};
  const row=(await db.query("SELECT * FROM catalog_tracks WHERE source_id=$1 AND remote_track_id='copy'",[source])).rows[0];
  const prior=(await db.query("SELECT revision::text FROM metadata_recording_identity_links WHERE source_id=$1 AND remote_track_id='copy'",[source])).rows[0];
  await new RecordingIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:'artist',selectionRevision:policy,trackId:'copy',
   expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedTrackFingerprint:recordingFingerprint(row),expectedLinkRevision:prior?.revision??null,
   reference:ref,action,reviewer:'operator:test',reason:'Controlled manual recording identity',evidence:[{sha256:'b'.repeat(64),reference:ref}],...annotations});
 }
 await review('confirm');
 const scan=new RecordingScan(db,reader,policy);
 async function refresh(){assert.equal(await scan.enqueueDue(),1);assert.equal(await scan.runNext('fixture'),true);
  assert.deepEqual((await db.query('SELECT last_error,completed_key=wanted_key complete FROM metadata_recording_scans')).rows,[{last_error:null,complete:true}]);}
 await refresh();
 const repo=new EnrichmentRepository(db),popular=new PopularRepository(db);
 await repo.configureProvider({sourceId:source,provider:'listenbrainz',configurationRevision:'fixture',capabilities:['popular'],fetchEnabled:true,allowedOrigins:['listenbrainz']},null);
 async function publish(ids,length=100000){
  const p=await prepared(),value=parseListenBrainzRanking(ids.map((id,i)=>({recording_mbid:id,recording_name:title,artist_mbids:[artist],artist_name:'Artist',length,total_listen_count:i?13:87})),artist);
  const receipt=await repo.begin(p,'listenbrainz','popular',key,p.revision,60000,true);assert.equal(receipt.status,'started');
  assert.equal(await repo.complete(receipt.ticket,{capability:'popular',result:{status:'found',value,provenance:{provider:'listenbrainz',observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['listenbrainz'],evidence:['fixture']},attribution:[],persistence:'allowed'}}},168),'applied');
  return popular.publish(p,key,['listenbrainz']);
 }
 async function entries(){return ((await popular.read(await prepared()))?.selection.value.entries??[]).map(e=>[e.trackId,e.position,e.value,e.reference.value.id]);}
 const user=(await db.query("INSERT INTO users(email,display_name,role) VALUES('owner@example.test','Owner','user') RETURNING id")).rows[0].id;
 await db.query("INSERT INTO listenbrainz_connections(user_id,username,token_ciphertext,key_version,enabled_at) VALUES($1,'fixture',decode('00','hex'),1,now()-interval '10 minutes')",[user]);
 async function capture(id){await db.transaction(tx=>captureListen(tx,{userId:user,origin:'online',executionId:id,sourceId:source,trackId:'copy',startedAt:new Date(),heardMs:60000}));
  return (await db.query('SELECT payload FROM listenbrainz_listens WHERE execution_id=$1',[id])).rows[0].payload;}
 const mbid=p=>p.payload[0].track_metadata.additional_info.recording_mbid??null,history=randomUUID();
 await publish([old]);const original=await capture(history),expected=[['copy',1,87,old]];
 assert.deepEqual(await entries(),expected);assert.equal(mbid(original),old);
 await mb.query('BEGIN');
 await mb.query('DELETE FROM musicbrainz.recording WHERE gid=$1',[old]);
 await mb.query('INSERT INTO musicbrainz.recording_gid_redirect VALUES($1,35455238)',[old]);
 await mb.query('UPDATE musicbrainz.replication_control SET current_replication_sequence=190936');
 await mb.query('UPDATE hirmos_mb_search.profile SET generation=gen_random_uuid(),replication_sequence=190936');await mb.query('COMMIT');
 const proof=await reader.read(Date.now()+5000,undefined,s=>resolveMusicBrainzGids(s,'recording',[old]));
 assert.equal(proof.get(old).current,now);assert.equal(proof.get(old).outcome,'redirected');
 await refresh();
 await popular.reselectCached(await prepared(),key,['listenbrainz']);
 check('cached ranking retains exact local copy, original rank and count',await entries(),expected);
 check('old execution payload is immutable on replay',await capture(history),original);
 check('new listen uses upstream canonical recording',mbid(await capture(randomUUID())),now);
 const result=await publish([old,now]);console.log('fresh publication:',result);
 check('two provider IDs for the same recording give one copy, no count sum',await entries(),expected);
 check('manual confirmation was not rewritten',(await db.query('SELECT r.external_id,l.state FROM metadata_recording_identity_links l JOIN metadata_recording_identity_reviews r ON r.request_id=l.review_id WHERE l.source_id=$1',[source])).rows,[{external_id:old,state:'confirmed'}]);
 const generation=()=>mb.query('UPDATE hirmos_mb_search.profile SET generation=gen_random_uuid()');
 await mb.query('DELETE FROM musicbrainz.recording_gid_redirect WHERE gid=$1',[old]);
 await generation();assert.equal(await scan.enqueueDue(),1);
 check('pending generation does not reuse obsolete redirect',mbid(await capture(randomUUID())),null);
 assert.equal(await scan.runNext('fixture'),true);
 check('missing redirect is not guessed from identical title',mbid(await capture(randomUUID())),null);
 await mb.query('INSERT INTO musicbrainz.recording_gid_redirect VALUES($1,35455238),($2,35455238)',[old,now]);
 await generation();await refresh();
 check('contradictory destination does not label a listen',mbid(await capture(randomUUID())),null);
 await mb.query('DELETE FROM musicbrainz.recording_gid_redirect WHERE gid=$1',[now]);
 await generation();await refresh();
 check('valid redirect restored by a new scan',mbid(await capture(randomUUID())),now);
 await review('revoke');await publish([now]);
 check('revoked source cannot reappear under canonical ID',await entries(),[]);
 check('no recording ID for a new listen after revocation',mbid(await capture(randomUUID())),null);
 check('original payload survives revocation',await capture(history),original);
 await review('confirm');
 check('manual reconfirmation waits for validation',mbid(await capture(randomUUID())),null);
 assert.equal(await scan.runNext('fixture'),true);
 check('manual reconfirmation is checked even in the same generation',mbid(await capture(randomUUID())),now);
 assert.deepEqual(failures,[],'ADR 0048 acceptance');
 await verifyReleaseGroupMerges({db,mb,source,refresh,generation});
 const workId=randomUUID(),successor=randomUUID(),otherRecording=randomUUID(),releaseId=randomUUID(),newRelease=randomUUID();
 const ref=(kind,id)=>({namespace:'musicbrainz',kind,id}),hash='b'.repeat(64);
 const annotations={songReference:ref('work',workId),editionDuration:{release:ref('release',releaseId),sha256:hash,
  durationMs:100000,disc:1,position:1,correspondence:'recording',recording:ref('recording',now),trackId:randomUUID()},
  evidence:[ref('work',workId),ref('release',releaseId),ref('recording',now)].map(reference=>({sha256:hash,reference}))};
 await mb.query('CREATE TABLE musicbrainz.work_gid_redirect(gid uuid PRIMARY KEY,new_id int); CREATE TABLE musicbrainz.release_gid_redirect(gid uuid PRIMARY KEY,new_id int)');
 await mb.query('INSERT INTO musicbrainz.work VALUES(80,$1,$3),(81,$2,$3)',[workId,successor,title]);
 await mb.query('INSERT INTO musicbrainz.release VALUES(80,$1,\'Edition\',800),(81,$2,\'Edition\',800)',[releaseId,newRelease]);
 await mb.query("INSERT INTO musicbrainz.recording VALUES(80,$1,$2,100000,'',1)",[otherRecording,title]);
 await mb.query("INSERT INTO musicbrainz.link_type VALUES(80,'performance'); INSERT INTO musicbrainz.link VALUES(80,80); INSERT INTO musicbrainz.l_recording_work VALUES(80,80,80),(35455238,80,80)");
 await review('confirm',now,annotations);
 const saved=async()=>(await db.query("SELECT r.request_id,r.song_reference,r.edition_duration FROM metadata_recording_identity_links l JOIN metadata_recording_identity_reviews r ON r.request_id=l.review_id WHERE l.source_id=$1 AND l.remote_track_id='copy'",[source])).rows;
 const originalReview=await saved();
 await generation();await refresh();
 await publish([otherRecording]);assert.deepEqual(await entries(),[['copy',1,87,otherRecording]],'baseline: reviewed work backs another performance');
 await publish([now],200000);assert.deepEqual(await entries(),[['copy',1,87,now]],'baseline: only the documented edition duration fits');
 await mb.query('BEGIN');
 await mb.query('UPDATE musicbrainz.l_recording_work SET entity1=81 WHERE entity1=80; DELETE FROM musicbrainz.work WHERE id=80; DELETE FROM musicbrainz.release WHERE id=80');
 await mb.query('INSERT INTO musicbrainz.work_gid_redirect VALUES($1,81)',[workId]);
 await mb.query('INSERT INTO musicbrainz.release_gid_redirect VALUES($1,81)',[releaseId]);
 await generation();await mb.query('COMMIT');await refresh();
 await publish([now],200000);assert.deepEqual(await entries(),[['copy',1,87,now]],'edition merge retains documented duration, rank and count');
 console.log('PASS edition merge retains documented duration without rewriting the release');
 await publish([now,otherRecording]);assert.deepEqual(await entries(),[['copy',1,87,now]],'retains the first rank and does not add counts');
 await publish([otherRecording,now]);assert.deepEqual(await entries(),[['copy',1,87,otherRecording]],'reverse ranking retains first performance');
 await publish([otherRecording]);assert.deepEqual(await entries(),[['copy',1,87,otherRecording]],'work merge retains another proven performance');
 assert.deepEqual(await saved(),originalReview);
 console.log('PASS work merge retains another performance and preserves the manual review');
 await mb.query('DELETE FROM musicbrainz.work_gid_redirect WHERE gid=$1',[workId]);
 await generation();await refresh();
 assert.deepEqual(await entries(),[],'cached song selection cannot survive withdrawn work proof');
 await publish([otherRecording]);assert.deepEqual(await entries(),[],'same title cannot replace a missing work redirect');
 console.log('PASS cached and new selections exclude the unproven work');
 await mb.query('INSERT INTO musicbrainz.work_gid_redirect VALUES($1,81),($2,81)',[workId,successor]);
 await generation();await refresh();await publish([otherRecording]);
 assert.deepEqual(await entries(),[],'contradictory target cannot substitute a work');
 await mb.query('DELETE FROM musicbrainz.work_gid_redirect WHERE gid=$1',[successor]);
 await generation();await refresh();await publish([otherRecording]);
 assert.deepEqual(await entries(),[['copy',1,87,otherRecording]]);
 await review('confirm',now,{...annotations,songReference:ref('work',successor),evidence:[...annotations.evidence,{sha256:hash,reference:ref('work',successor)}]});
 assert.equal(await scan.runNext('fixture'),true,'changing just the work schedules a scan without a new generation');
 await publish([otherRecording]);assert.deepEqual(await entries(),[['copy',1,87,otherRecording]]);
 console.log('PASS ambiguous redirect, recovery and revised work within the same generation');
 // The current manual review now points to the destination itself. A cached
 // selection and a fresh observation under the source alias must both respect its revocation.
 await publish([now]);assert.deepEqual(await entries(),[['copy',1,87,now]]);
 await review('revoke',now);
 assert.deepEqual(await entries(),[],'destination revocation hides the cached exact selection');
 await publish([old,now]);assert.deepEqual(await entries(),[],'neither provider ID overrides the revoked destination');
 assert.equal(mbid(await capture(randomUUID())),null);
 assert.deepEqual(await capture(history),original);
 console.log('PASS revoked destination prevents cached/fresh selection and new recording ID without rewriting history');
}finally{await reader.close();await db.close();await mb.end();}
