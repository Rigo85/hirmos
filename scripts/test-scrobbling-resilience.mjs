import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import pg from 'pg';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {ListenBrainzRepository,captureListen} from '../apps/api/dist/scrobbling/listenbrainz-repository.js';
import {ListenBrainzClient} from '../apps/api/dist/scrobbling/listenbrainz-client.js';
import {ListenBrainzService} from '../apps/api/dist/scrobbling/listenbrainz-service.js';
import {ListenBrainzDatabaseGate} from '../apps/api/dist/metadata/enrichment/listenbrainz-database-gate.js';
import {SourceCredentialCipher} from '../apps/api/dist/music-source/source-credential-cipher.js';
import {PlaybackActivityProjector} from '../apps/api/dist/playback/playback-activity-projector.js';
import {importOfflineListens} from '../apps/api/dist/activity/offline-listens.js';
import {encodeTrackReference} from '../apps/api/dist/music-source/track-reference.js';

const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.equal(url.hostname,'127.0.0.1');assert.equal(url.pathname,'/hirmos_core_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema='hirmos_deep_'+randomUUID().replaceAll('-','');await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema} -c statement_timeout=10000`);
const db=createDatabase(url.href),results=[];
const pass=(caseName,data)=>{results.push({case:caseName,...data});console.log(JSON.stringify(results.at(-1)));};
try{
 const migrations=new URL('../database/migrations/',import.meta.url);
 for(const f of (await readdir(migrations)).filter(f=>f.endsWith('.sql')).sort())await db.query(await readFile(new URL(f,migrations),'utf8'));
 const users=(await db.query("INSERT INTO users(email,display_name,role) VALUES('test-a@example.test','A','user'),('test-b@example.test','B','user') RETURNING id")).rows.map(r=>r.id);
 const source=(await db.query("INSERT INTO music_sources(name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled) VALUES('Isolated test','navidrome','https://music.example.test',decode('00','hex'),1,true) RETURNING id")).rows[0].id;
 await db.query("INSERT INTO catalog_tracks(source_id,remote_track_id,title,artist_name,album_name,duration_ms) VALUES($1,'track','Song','Artist','Album',100000)",[source]);
 const repo=new ListenBrainzRepository(db),cipher=new SourceCredentialCipher(Buffer.alloc(32,3).toString('base64url'));
 const cred=cipher.encrypt({username:'example',password:'test-no-real-http'});await repo.connect(users[0],'example',cred.ciphertext,cred.keyVersion);
 await db.query("UPDATE listenbrainz_connections SET enabled_at=clock_timestamp()-interval '1 hour'");
 const base={userId:users[0],origin:'online',sourceId:source,trackId:'track',startedAt:new Date(Date.now()-60000),heardMs:50000};
 const newListen=async()=>{const id=randomUUID();await db.transaction(tx=>captureListen(tx,{...base,executionId:id}));return id;};
 const row=async id=>(await db.query('SELECT * FROM listenbrainz_listens WHERE execution_id=$1',[id])).rows[0];
 const reset=async()=>{await db.query('DELETE FROM listenbrainz_listens');await db.query("UPDATE metadata_http_gate SET owner=NULL,lease_until=NULL,next_at=clock_timestamp()-interval '1 minute' WHERE provider='listenbrainz'");};
 let httpCalls=0;const payloads=[];
 const http=async(_url,init)=>{httpCalls++;payloads.push(init.body);return new Response('{"status":"ok"}');};
 const gate=new ListenBrainzDatabaseGate(db),client=new ListenBrainzClient(http,()=>{},gate);
 const service=new ListenBrainzService(repo,cipher,client);

 // Actual table lock on the gate: requests must never reach the fake HTTP server.
 const id1=await newListen();await admin.query('BEGIN');await admin.query(`LOCK TABLE ${schema}.metadata_http_gate IN ACCESS EXCLUSIVE MODE`);
 for(let i=0;i<8;i++){await service.deliver();await db.query("UPDATE listenbrainz_listens SET next_at=clock_timestamp() WHERE state='pending'");}
 await admin.query('ROLLBACK');const blocked=await row(id1);
 assert.equal(httpCalls,0);assert.equal(blocked.state,'pending');assert.equal(blocked.attempts,0);assert.equal(blocked.local_failures,8);assert.equal(blocked.last_error,'database_contention');
 pass('8 local gate lock timeouts preserve the entire HTTP budget',{httpCalls,state:blocked.state,attempts:blocked.attempts,lastError:blocked.last_error});

 await reset();const id2=await newListen();await db.query("UPDATE metadata_http_gate SET next_at=clock_timestamp()+interval '1 minute' WHERE provider='listenbrainz'");
 await service.deliver();const cooldown=await row(id2);assert.equal(httpCalls,0);assert.equal(cooldown.attempts,0);assert.equal(cooldown.last_error,'gate_cooldown');
 pass('local cooldown never spends an HTTP attempt',{httpCalls,attempts:cooldown.attempts,lastError:cooldown.last_error});

 // A cleanup SQL error must not hide a validated HTTP acknowledgement.
 await reset();const id3=await newListen();let cleanupFault=true;
 const brokenGateDb={...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
  if(cleanupFault&&sql.includes('UPDATE metadata_http_gate SET owner=NULL')){cleanupFault=false;await tx.query('SELECT 1/0');}
  return tx.query(sql,args);
 }}))};
 const brokenGate=new ListenBrainzDatabaseGate(brokenGateDb);
 const cleanupClient=new ListenBrainzClient(http,()=>{},brokenGate);
 await new ListenBrainzService(repo,cipher,cleanupClient).deliver();
 const unack=await row(id3);assert.equal(httpCalls,1);assert.equal(unack.state,'sent');assert.equal(unack.last_error,null);
 const guarded=(await db.query("SELECT owner,dispatch_started FROM metadata_http_gate WHERE provider='listenbrainz'")).rows[0];
 assert(guarded.owner&&guarded.dispatch_started);
 await db.query("UPDATE metadata_http_gate SET lease_until=clock_timestamp()-interval '1 minute' WHERE provider='listenbrainz'");
 await assert.rejects(new ListenBrainzDatabaseGate(db).fetch(http,'https://api.listenbrainz.org/1/test'),{reason:'gate_recovery_required'});
 assert.equal(httpCalls,1);await brokenGate.repairPending();
 assert.equal((await db.query("SELECT owner FROM metadata_http_gate WHERE provider='listenbrainz'")).rows[0].owner,null);
 pass('cleanup failure preserves accepted response and blocks uncertain gate takeover',{httpCalls,state:'sent',recoveredWithoutHTTP:true});

 // Failure persisting the acknowledgement, outside HTTP try/catch.
 await reset();const id4=await newListen();let finishFault=true;
 const brokenRepo={prepare:r=>repo.prepare(r),beginDispatch:r=>repo.beginDispatch(r),deferLocal:(...a)=>repo.deferLocal(...a),claim:()=>repo.claim(),stillActive:r=>repo.stillActive(r),finish:async(r,o)=>{
  if(finishFault){finishFault=false;await db.transaction(tx=>tx.query('SELECT 1/0'));}return repo.finish(r,o);
 }};
 const simpleApi=new ListenBrainzClient(http),finishService=new ListenBrainzService(brokenRepo,cipher,simpleApi);
 await assert.rejects(finishService.deliver(),e=>e.code==='22012');assert.equal((await row(id4)).state,'sending');
 await db.query("UPDATE listenbrainz_listens SET lease_until=clock_timestamp()-interval '1 second' WHERE execution_id=$1",[id4]);
 const beforeRetry=httpCalls;await finishService.deliver();assert.equal((await row(id4)).state,'sent');assert.equal(httpCalls,beforeRetry);
 pass('failed local acknowledgement retries only its local write',{finalState:'sent',extraHTTP:0});

 await reset();const id5=await newListen();await db.query('UPDATE listenbrainz_listens SET attempts=7');const last=await repo.claim();assert.equal(last.attempts,7);await repo.prepare(last);await repo.beginDispatch(last);assert.equal(last.attempts,8);
 await db.query("UPDATE listenbrainz_listens SET lease_until=clock_timestamp()-interval '1 second'");assert.equal(await repo.claim(),null);assert.equal((await row(id5)).state,'held');
 pass('crash before HTTP in final claim retains but stops delivery',{state:'held',attempts:8});

 await reset();const id6=await newListen();await db.query("UPDATE listenbrainz_listens SET eligible_at=clock_timestamp()-interval '25 hours'");
 assert.ok(await repo.claim());const expired=await row(id6);assert.equal(expired.state,'sending');assert.equal(expired.attempts,0);
 pass('queue age does not expire a never-dispatched listen',{state:expired.state,attempts:expired.attempts});

 // Inject a real advisory-lock wait in one user's projection only.
 await reset();await admin.query('SELECT pg_advisory_lock(71315,981)');let inject=true,stage='projection';
 const faultDb={...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
  if(inject&&((stage==='projection'&&sql.includes('INSERT INTO listen_events')&&args[0]===users[0])||(stage==='offline'&&sql.includes('INSERT INTO offline_listen_receipts')))){
   await tx.query("SET LOCAL lock_timeout='100ms'");await tx.query('SELECT pg_advisory_xact_lock(71315,981)');
  }return tx.query(sql,args);
 }}))};
 const at=Date.now()-30000,instances=[randomUUID(),randomUUID()];
 const devices=(await db.query("INSERT INTO devices(id,user_id,name,device_type) VALUES(gen_random_uuid(),$1,'Test B','desktop'),(gen_random_uuid(),$2,'Test A','desktop') RETURNING id",[users[1],users[0]])).rows;
 for(let i=0;i<2;i++){
  const before={playbackInstanceId:instances[i],currentTrackRef:encodeTrackReference(source,'track'),currentQueueItemId:null,status:'playing',positionMs:0,positionObservedAt:new Date(at).toISOString()};
  await db.query('INSERT INTO playback_activity_outbox(user_id,command_id,payload,occurred_at) VALUES($1,$2,$3,$4)',
   [users[1-i],randomUUID(),{name:'update',deviceId:devices[i].id,before,after:{...before,positionMs:10000,positionObservedAt:new Date(at+10000).toISOString()}},new Date(at+10000)]);
 }
 const projector=new PlaybackActivityProjector(faultDb,{info(){},warn(){}});
 assert.equal(await projector.runBatch(),1);
 assert.equal((await db.query('SELECT count(*)::int n FROM user_track_stats')).rows[0].n,1);
 assert.equal((await db.query('SELECT count(*)::int n FROM playback_activity_outbox WHERE processed_at IS NULL')).rows[0].n,1);
 inject=false;await admin.query('SELECT pg_advisory_unlock(71315,981)');await db.query('UPDATE playback_projection_retries SET next_at=clock_timestamp()');assert.equal(await projector.runBatch(),1);assert.equal(await projector.runBatch(),0);
 const stats=(await db.query('SELECT listened_ms FROM user_track_stats ORDER BY user_id')).rows;assert.deepEqual(stats.map(r=>r.listened_ms),['10000','10000']);
 pass('failed account is isolated; retained events recover exactly once',{unaffectedUsers:1,retainedEvents:1,recoveredEvents:1,listenedMsPerUser:10000});

 // Offline ACK must not escape a failed transaction, nor count a replay twice.
 inject=true;stage='offline';await admin.query('SELECT pg_advisory_lock(71315,981)');
 const report={id:randomUUID(),executionId:randomUUID(),reference:encodeTrackReference(source,'track'),startedAt:new Date(Date.now()-60000).toISOString(),at:new Date().toISOString(),heardMs:50000};
 await assert.rejects(importOfflineListens(faultDb,users[0],[report]),e=>e.code==='55P03');
 assert.equal((await db.query('SELECT count(*)::int n FROM offline_listen_receipts WHERE id=$1',[report.id])).rows[0].n,0);
 inject=false;await admin.query('SELECT pg_advisory_unlock(71315,981)');
 assert.deepEqual((await importOfflineListens(db,users[0],[report])).accepted,[report.id]);
 assert.deepEqual((await importOfflineListens(db,users[0],[report])).accepted,[report.id]);
 assert.equal((await row(report.executionId)).heard_ms,'50000');
 pass('offline failure has no ACK; duplicate retry is counted once',{heardMs:50000,receipts:1});

 // A suspended token also stops capture, despite the account remaining connected.
 await reset();const invalidTokenListen=await newListen();
 const unauthorized=new ListenBrainzClient(async()=>new Response('{}',{status:401}));
 await new ListenBrainzService(repo,cipher,unauthorized).deliver();
 assert.equal((await repo.status(users[0])).suspended,true);
 const whileSuspended=await newListen();assert.equal((await row(whileSuspended)).state,'pending');assert.equal(await repo.claim(),null);
 assert.equal((await row(invalidTokenListen)).state,'held');
 pass('authorization suspension preserves capture while preventing dispatch',{connectionStillExists:true,failedListen:'held',newListenStored:true});
 const enabled=(await db.query('SELECT enabled_at FROM listenbrainz_connections WHERE disconnected_at IS NULL')).rows[0].enabled_at;
 await assert.rejects(repo.renewCredential(users[0],'another-user',cred.ciphertext,cred.keyVersion,randomUUID()),/ACCOUNT_MISMATCH/);
 const renewal=randomUUID();await repo.renewCredential(users[0],'example',cred.ciphertext,cred.keyVersion,renewal);
 await repo.renewCredential(users[0],'example',cred.ciphertext,cred.keyVersion,renewal);
 assert.equal((await repo.status(users[0])).suspended,false);
 assert.deepEqual((await db.query('SELECT enabled_at FROM listenbrainz_connections WHERE disconnected_at IS NULL')).rows[0].enabled_at,enabled);
 const recovery=randomUUID();assert.equal(await repo.retryHeld(users[0],recovery),1);assert.equal(await repo.retryHeld(users[0],recovery),1);
 assert.equal((await row(invalidTokenListen)).state,'pending');
 await assert.rejects(db.query("UPDATE listenbrainz_listens SET payload='{}' WHERE execution_id=$1",[invalidTokenListen]),e=>e.code==='23514');
 assert.equal((await db.query('SELECT count(*)::int n FROM listenbrainz_recovery_receipts')).rows[0].n,2);
 pass('same-account credential repair and idempotent audited recovery preserve frozen payload',{unchangedActivation:true,recovered:1});

 // A busy metadata fence cannot block capture or consume an HTTP attempt.
 await reset();await admin.query('BEGIN');
 await admin.query(`SELECT pg_advisory_xact_lock(hashtextextended(('${schema}.catalog_artists'::regclass::oid)::text || ':hirmos-enrichment',0))`);
 const busyListen=await newListen();assert.equal((await row(busyListen)).state,'pending');
 await service.deliver();assert.equal((await row(busyListen)).attempts,0);assert.equal((await row(busyListen)).last_error,'metadata_wait');
 await admin.query('ROLLBACK');await db.query("UPDATE listenbrainz_listens SET next_at=clock_timestamp() WHERE execution_id=$1",[busyListen]);
 await service.deliver();assert.equal((await row(busyListen)).state,'sent');
 pass('busy catalog never blocks capture and deferred preparation resumes',{state:'sent',attempts:1});

 // Finite local recovery, unchanged consent and no provider attempts.
 await reset();const localOnly=await newListen();for(let i=0;i<20;i++){const lease=await repo.claim();assert(lease);await repo.deferLocal(lease,'database_contention');await db.query("UPDATE listenbrainz_listens SET next_at=clock_timestamp()");}
 assert.equal((await row(localOnly)).state,'held');assert.equal((await row(localOnly)).attempts,0);assert.equal(await repo.claim(),null);
 assert.equal(await repo.retryHeld(users[0],randomUUID()),1);assert.equal((await row(localOnly)).local_failures,0);
 await assert.rejects(repo.renewCredential(users[0],'some-other-account',cred.ciphertext,cred.keyVersion,randomUUID()),/ACCOUNT_MISMATCH/);
 pass('twenty local deferrals retain the listen; explicit recovery and account boundary enforced',{attempts:0,recovered:1});
 // Optional MBID expiry never drops the original text or sends while waiting.
 await reset();const expiredMeta=await newListen();await db.query("UPDATE listenbrainz_listens SET eligible_at=clock_timestamp()-interval '121 seconds'");
 await admin.query('BEGIN');await admin.query(`SELECT pg_advisory_xact_lock(hashtextextended(('${schema}.catalog_artists'::regclass::oid)::text || ':hirmos-enrichment',0))`);
 const expiredLease=await repo.claim();await repo.prepare(expiredLease);await admin.query('ROLLBACK');
 assert.equal((await row(expiredMeta)).metadata_outcome,'metadata_wait_expired');assert.equal((await row(expiredMeta)).payload.payload[0].track_metadata.track_name,'Song');
 pass('optional metadata wait expires to the original text snapshot',{maximumWaitMs:120000});
 // Explicit CLI repair targets only the inspected orphan, with durable cooldown.
 await reset();const orphan=randomUUID();await db.query("UPDATE metadata_http_gate SET owner=$1,lease_until=clock_timestamp()-interval '1 minute',dispatch_started=true WHERE provider='listenbrainz'",[orphan]);
 const tool=fileURLToPath(new URL('./recover-listenbrainz-gate.mjs',import.meta.url)),env={...process.env,DATABASE_URL:url.href};
 assert.throws(()=>execFileSync(process.execPath,[tool,'--owner',randomUUID(),'--cooldown-seconds','60','--confirm-unknown-response'],{env,stdio:'pipe'}));
 execFileSync(process.execPath,[tool,'--owner',orphan,'--cooldown-seconds','60','--confirm-unknown-response'],{env,stdio:'pipe'});
 const recoveredGate=(await db.query("SELECT owner,next_at>clock_timestamp()+interval '55 seconds' cooling FROM metadata_http_gate WHERE provider='listenbrainz'")).rows[0];assert.equal(recoveredGate.owner,null);assert(recoveredGate.cooling);
 assert.equal((await db.query('SELECT count(*)::int n FROM metadata_http_gate_recoveries')).rows[0].n,1);
 pass('operator recovery is scoped, audited and preserves a cooldown without HTTP',{receipts:1});
 // A throttled HTTP response retains its server budget despite failed cleanup.
 await reset();await newListen();cleanupFault=true;
 const rateClient=new ListenBrainzClient(async()=>new Response('{}',{status:429,headers:{'retry-after':'600'}}),()=>{},brokenGate);
 await new ListenBrainzService(repo,cipher,rateClient).deliver();assert.equal((await db.query('SELECT attempts FROM listenbrainz_listens')).rows[0].attempts,1);
 await brokenGate.repairPending();assert((await db.query("SELECT next_at>clock_timestamp()+interval '590 seconds' cooling FROM metadata_http_gate WHERE provider='listenbrainz'")).rows[0].cooling);
 pass('failed cleanup cannot erase Retry-After from a rejected HTTP request',{retryAfterSeconds:600});
 // Numeric event order, including the boundary between IDs 9 and 10.
 await reset();await db.query('DELETE FROM playback_activity_outbox');
 const ordered=randomUUID(),baseline=Number((await db.query('SELECT listened_ms FROM user_track_stats WHERE user_id=$1',[users[1]])).rows[0].listened_ms);
 for(let i=0;i<12;i++){
  const before={playbackInstanceId:ordered,currentTrackRef:encodeTrackReference(source,'track'),currentQueueItemId:null,status:'playing',positionMs:i*1000,positionObservedAt:new Date(at+i*1000).toISOString()};
  await db.query('INSERT INTO playback_activity_outbox(id,user_id,command_id,payload,occurred_at) OVERRIDING SYSTEM VALUE VALUES($1,$2,$3,$4,$5)',
   [i+1,users[1],randomUUID(),{name:'update',deviceId:devices[0].id,before,after:{...before,positionMs:(i+1)*1000}},new Date(at+(i+1)*1000)]);
 }
 assert.equal(await projector.runBatch(),12);
 const started=(await db.query('SELECT started_at FROM playback_activity_instances WHERE id=$1',[ordered])).rows[0].started_at;
 assert.equal(started.getTime(),at);
 assert.equal(Number((await db.query('SELECT listened_ms FROM user_track_stats WHERE user_id=$1',[users[1]])).rows[0].listened_ms)-baseline,12000);
 pass('projection keeps numeric event order across ID 9/10',{events:12,countedMs:12000});
 console.log(JSON.stringify({postgres:(await db.query('SHOW server_version')).rows[0],checks:results.length,results,noExternalRequests:true}));

}finally{await admin.query('ROLLBACK');await admin.query('SELECT pg_advisory_unlock_all()');await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
