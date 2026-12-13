// SQL transport/invariant tests. Dedicated disposable database, no Hirmos dev access.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import pg from 'pg';
import net from 'node:net';
import {resolveMusicBrainzGids} from '../apps/api/dist/metadata/enrichment/musicbrainz-gid-resolution.js';
import {discoverRecordingCorrespondences} from '../apps/api/dist/metadata/enrichment/musicbrainz-recording-correspondence.js';
import {PostgresMusicBrainzReader} from '../apps/api/dist/metadata/enrichment/musicbrainz-sql-session.js';
import {MusicBrainzSqlIdentityProvider} from '../apps/api/dist/metadata/enrichment/musicbrainz-sql-provider.js';
import {MusicBrainzSqlGenresProvider} from '../apps/api/dist/metadata/enrichment/musicbrainz-sql-genres-provider.js';
import {resolveArtistIdentity} from '../apps/api/dist/metadata/enrichment/artist-identity-resolution.js';
import {validateObservation} from '../apps/api/dist/metadata/enrichment/evidence-validation.js';
const url=new URL(process.env.HIRMOS_MB_TEST_URL??'postgresql://postgres@127.0.0.1:55447/hirmos_mb_test_identity');
assert.ok(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/hirmos_mb_test_identity');
const db=new pg.Client({connectionString:url.href});await db.connect();
const reader=new PostgresMusicBrainzReader(url.href),provider=new MusicBrainzSqlIdentityProvider(reader);
let checks=0;const pass=text=>{checks++;console.log(`PASS ${text}`);};
const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222',r='33333333-3333-4333-8333-333333333333';
const request=(name='Example')=>({artist:{sourceId:a,requestedId:'local',preferredId:'local',memberIds:['local'],name,aliases:[],identityRevision:'a'.repeat(64),catalogRevision:'1',selectionRevision:'test',confirmedIdentities:[]},
 identityCatalog:[{id:'song',title:'A Distinct Song (Extended)',album:'Album Vol.01',durationMs:450000,trackNumber:1,discNumber:1,albumTrackCount:1,albumArtist:'Various Artists'}],
 capabilities:['identity'],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+45000});
try{
 await db.query(`DROP SCHEMA IF EXISTS hirmos_mb_search CASCADE; DROP SCHEMA IF EXISTS musicbrainz CASCADE;
 CREATE EXTENSION IF NOT EXISTS unaccent; CREATE SCHEMA musicbrainz;
 CREATE FUNCTION musicbrainz.musicbrainz_unaccent(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT public.unaccent($1)';
 CREATE TABLE musicbrainz.replication_control(current_schema_sequence int,current_replication_sequence int);
 INSERT INTO musicbrainz.replication_control VALUES(31,190935);
 CREATE TABLE musicbrainz.artist_type(id int PRIMARY KEY,name text);
 CREATE TABLE musicbrainz.area(id int PRIMARY KEY,name text);
 CREATE TABLE musicbrainz.artist(id int PRIMARY KEY,gid uuid UNIQUE,name text,comment text,type int,area int,begin_date_year int,end_date_year int);
 CREATE TABLE musicbrainz.artist_alias_type(id int PRIMARY KEY,name text);
 CREATE TABLE musicbrainz.artist_alias(id int PRIMARY KEY,artist int,name text,type int,locale text,primary_for_locale bool);
 CREATE TABLE musicbrainz.artist_credit_name(artist_credit int,position int,artist int,name text,PRIMARY KEY(artist_credit,position));
 CREATE INDEX ON musicbrainz.artist_credit_name(artist);
 CREATE TABLE musicbrainz.recording(id int PRIMARY KEY,gid uuid,name text,comment text,length int,artist_credit int);
 CREATE INDEX ON musicbrainz.recording(artist_credit);
 CREATE TABLE musicbrainz.release(id int PRIMARY KEY,gid uuid,name text,artist_credit int);
 CREATE TABLE musicbrainz.medium(id int PRIMARY KEY,release int,position int,track_count int);
 CREATE INDEX ON musicbrainz.medium(release);
 CREATE TABLE musicbrainz.track(id int PRIMARY KEY,gid uuid,name text,length int,recording int,artist_credit int,medium int,position int);
 CREATE INDEX ON musicbrainz.track(artist_credit);
 CREATE TABLE musicbrainz.link_type(id int PRIMARY KEY,name text);
 CREATE TABLE musicbrainz.link(id int PRIMARY KEY,link_type int,ended bool);
 CREATE TABLE musicbrainz.url(id int PRIMARY KEY,url text);
 CREATE TABLE musicbrainz.tag(id int PRIMARY KEY,name text);
 CREATE TABLE musicbrainz.genre(id int PRIMARY KEY,name text);
 CREATE TABLE musicbrainz.artist_tag(artist int,tag int,count int,PRIMARY KEY(artist,tag));
 CREATE TABLE musicbrainz.l_artist_url(id int PRIMARY KEY,entity0 int,entity1 int,link int);`);
 await assert.rejects(provider.generation(),e=>e.code==='not-ready');pass('missing profile is a technical failure without HTTP fallback');
 await db.query(readFileSync(new URL('../tools/musicbrainz-sql/profile.sql',import.meta.url),'utf8'));
 const gen=await provider.generation();assert.match(gen,/mb-sql-v1:/);
 pass('readiness validates schema, snapshot and search profile');
 for(const entity of ['artist','recording','release','release_group','work']){
  if(['work','release_group'].includes(entity))await db.query('CREATE TABLE musicbrainz.'+entity+'(id int PRIMARY KEY,gid uuid UNIQUE)');
  await db.query('CREATE TABLE musicbrainz.'+entity+'_gid_redirect(gid uuid PRIMARY KEY,new_id int NOT NULL)');
  const old='a0000000-0000-4000-8000-000000000001',now='a0000000-0000-4000-8000-000000000002',
   other='a0000000-0000-4000-8000-000000000003',absent='a0000000-0000-4000-8000-000000000004';
  await db.query('INSERT INTO musicbrainz.'+entity+'(id,gid) VALUES(9001,$1)',[now]);
  await db.query('INSERT INTO musicbrainz.'+entity+'_gid_redirect VALUES($1,9001),($2,9001)',[old,other]);
  const lookup=()=>reader.read(Date.now()+5000,undefined,s=>resolveMusicBrainzGids(s,entity,[old,now,other,absent,old]));
  let rows=await lookup();assert.equal(rows.size,4);assert.equal(rows.get(now).outcome,'current');
  for(const id of [old,other])assert.deepEqual(rows.get(id),{entity,original:id,current:now,rowId:9001,outcome:'redirected',generation:gen});
  assert.equal(rows.get(absent).outcome,'missing');
  if(entity==='artist'){
   const scan=await discoverRecordingCorrespondences(reader,old,[]);
   assert.equal(scan.artistId,old);assert.equal(scan.artistEquivalence.current,now);
   assert.deepEqual(scan.artistEquivalence.aliases.sort(),[old,other].sort());
   assert.equal(scan.artistEquivalence.generation,gen);
   await assert.rejects(discoverRecordingCorrespondences(reader,absent,[]),e=>e.code==='identity-review');
  }
  await db.query('INSERT INTO musicbrainz.'+entity+'_gid_redirect VALUES($1,9001)',[now]);
  rows=await lookup();assert.equal(rows.get(now).outcome,'conflict');assert.equal(rows.get(old).current,null);
  await db.query('DELETE FROM musicbrainz.'+entity+' WHERE id=9001');
  assert.equal((await lookup()).get(old).outcome,'conflict');
 }
 pass('typed GID resolution: direct, two aliases, absent ID, contradictory and dangling redirect in one snapshot');
 await db.query('UPDATE hirmos_mb_search.profile SET ready=false');
 await assert.rejects(provider.generation(),e=>e.code==='maintenance');
 await db.query('UPDATE hirmos_mb_search.profile SET ready=true');
 assert.equal(await provider.generation(),gen);pass('maintenance ends without requiring a different generation');
 await db.query(`INSERT INTO musicbrainz.artist(id,gid,name) VALUES(1,$1,'Example'),(2,$2,'Different Full Name');
 `,[a,b]);
 await db.query(`UPDATE musicbrainz.artist SET comment='';
 INSERT INTO musicbrainz.artist_credit_name VALUES(1,0,1,'Example'),(2,0,2,'Example');
 INSERT INTO musicbrainz.recording VALUES(1,'${r}','A Distinct Song (Extended)',NULL,450000,2);
 INSERT INTO musicbrainz.release VALUES(1,'${a}','Album Volume 1',1);
 INSERT INTO musicbrainz.medium VALUES(1,1,1,1);
 INSERT INTO musicbrainz.track VALUES(1,'${a}','A Distinct Song (Extended)',450000,1,2,1,1);`);
 let req=request(),[observation]=await provider.observe(req);validateObservation(observation,provider.id);
 assert.equal(observation.result.status,'found');
 let decision=resolveArtistIdentity(req.artist,observation.result.value,req.identityCatalog);
 assert.equal(decision.status,'confirmed');assert.equal(decision.candidate.reference.id,b);
 assert.equal(decision.candidate.name,'Different Full Name');assert.deepEqual(decision.candidate.aliases,[]);
 assert.equal(decision.candidate.discovery[0].creditedAs,'Example');
 assert.equal(decision.candidate.discovery[0].creditPosition,0);
 assert.equal(decision.candidate.discovery.find(d=>d.trackId).releaseId,a);
 assert.equal(decision.candidate.discovery.find(d=>d.trackId).trackPosition,1);pass('credit+song discovers a non-alias candidate and keeps provenance');
 await db.query(`INSERT INTO musicbrainz.recording VALUES(2,'${b}','A Distinct Song (Radio version)',NULL,180000,1);`);
 req=request();[observation]=await provider.observe(req);decision=resolveArtistIdentity(req.artist,observation.result.value,req.identityCatalog);
 assert.equal(decision.reason,'same-song-rival');pass('different version/duration cannot discard a same-song rival');
 // Requiring the exact credited song avoids unrelated name-only credit expansion.
 await db.query(`INSERT INTO musicbrainz.artist(id,gid,name) VALUES(3,'${r}','Unrelated Name');
 INSERT INTO musicbrainz.artist_credit_name VALUES(3,0,3,'Example');
 INSERT INTO musicbrainz.recording VALUES(3,'${a}','Unrelated Song',NULL,240000,3);`);
 [observation]=await provider.observe(request());assert.equal(observation.result.value.length,2);
 pass('unrelated credited songs do not enlarge the candidate pool');

 // Repeated local appearances and many external editions must not cause a
 // quadratic credit scan or lose distinct credit positions/track provenance.
 await db.query(`INSERT INTO musicbrainz.artist(id,gid,name) VALUES(200,'00000000-0000-4000-8000-000000000200','Paged Artist');
 INSERT INTO musicbrainz.artist_credit_name VALUES(777,0,200,'Paged Artist'),(777,1,200,'Paged Artist');
 INSERT INTO musicbrainz.recording SELECT 10000+n,md5('recording-'||n)::uuid,'Repeated Local Song',NULL,240000,777 FROM generate_series(1,1200) n;
 INSERT INTO musicbrainz.track SELECT 20000+n,md5('track-'||n)::uuid,'Repeated Local Song',240000,10000+((n-1)%1200)+1,777,1,1 FROM generate_series(1,2400) n;`);
 const paged=request('Paged Artist');paged.identityCatalog=Array.from({length:20},(_,i)=>({id:'copy-'+i,title:'Repeated Local Song',album:'Compilation '+i,durationMs:240000}));
 const [pageResult]=await provider.observe(paged);validateObservation(pageResult,provider.id);assert.equal(pageResult.result.status,'found');
 const pageCandidate=pageResult.result.value[0];assert.equal(pageCandidate.reference.id,'00000000-0000-4000-8000-000000000200');
 assert.equal(pageCandidate.discovery.length,120);
 assert.equal(new Set(pageCandidate.discovery.map(d=>JSON.stringify([d.localTrackId,d.recordingId,d.creditedAs,d.creditPosition,d.creditId,d.trackId??null]))).size,120);
 for(const track of paged.identityCatalog){const proofs=pageCandidate.discovery.filter(d=>d.localTrackId===track.id);
  assert.equal(proofs.length,6);assert.deepEqual([...new Set(proofs.map(d=>d.creditPosition))].sort(),[0,1]);
  assert.equal(new Set(proofs.flatMap(d=>d.trackId?[d.trackId]:[])).size,2);
  assert.ok(proofs.every(d=>pageCandidate.corroboration.catalog.matches.some(m=>m.localTrackId===track.id&&m.recordingId===d.recordingId)));
 }
 assert.equal(resolveArtistIdentity(paged.artist,pageResult.result.value,paged.identityCatalog).status,'confirmed');
 pass('full paged repertoire preserves all local copies and distinct credit/track proofs without quadratic deduplication');

 // Diagnostic shared words do not become evidence, including an Express-style spelling discrepancy.
 await db.query(`INSERT INTO musicbrainz.recording VALUES(4,'44444444-4444-4444-8444-444444444444','Kedves öreg hold','',244893,1)`);
 const diagnostic=request();diagnostic.identityCatalog=[{id:'express',title:'Kedves Ureg Hold (Extended Version)',album:'Compilation',durationMs:246000}];
 const [hints]=await provider.observe(diagnostic);validateObservation(hints,provider.id);
 const suggested=hints.result.value.find(c=>c.reference.id===a);
 assert.equal(suggested.diagnosticSuggestions[0].title,'Kedves öreg hold');assert.equal(suggested.diagnosticSuggestions[0].description,null);assert.equal(suggested.corroboration.catalog.matches.length,0);
 // Add a second same-name candidate: a suggestion must not break this ambiguity.
 await db.query(`INSERT INTO musicbrainz.artist(id,gid,name) VALUES(4,'44444444-4444-4444-8444-444444444444','Example')`);
 const [ambiguous]=await provider.observe(diagnostic);assert.equal(resolveArtistIdentity(diagnostic.artist,ambiguous.result.value,diagnostic.identityCatalog).status,'pending');
 pass('shared-word suggestions retain spelling/version differences and never decide identity');
 await db.query(`INSERT INTO musicbrainz.tag VALUES(1,'rock'),(2,'seen live'),(3,'pop'),(4,'jazz');
 INSERT INTO musicbrainz.genre VALUES(1,'rock'),(2,'pop'),(3,'jazz');
 INSERT INTO musicbrainz.artist_tag VALUES(1,1,8),(1,2,12),(1,3,0),(1,4,-1)`);
 const genres=new MusicBrainzSqlGenresProvider(reader,async()=>({generation:gen}));
 assert.equal(await genres.generation(),gen);
 await db.query('ALTER TABLE musicbrainz.genre RENAME TO missing_genre');
 await assert.rejects(genres.generation(),e=>e.code==='not-ready');
 await db.query('ALTER TABLE musicbrainz.missing_genre RENAME TO genre');
 assert.equal(await genres.generation(),gen);
 const gr=request();gr.capabilities=['genres'];gr.dataGeneration=gen;
 gr.artist.confirmedIdentities=[{reference:{namespace:'musicbrainz',kind:'artist',id:a},identityRevision:gr.artist.identityRevision,evidenceIds:['review']}];
 const [go]=await genres.observe(gr);validateObservation(go,genres.id);assert.deepEqual(go.result.value,[{name:'rock',score:8}]);
 assert.deepEqual((await new MusicBrainzSqlGenresProvider(reader,async()=>({generation:'old'})).observe(gr))[0].result,{status:'unresolved',reason:'identity_pending'});
 assert.equal((await new MusicBrainzSqlGenresProvider(reader,async()=>null).observe(gr))[0].result.reason,'identity_required');
 assert.equal((await new MusicBrainzSqlGenresProvider(null,async()=>({generation:gen})).observe(gr))[0].result.reason,'configuration');
 pass('SQL genres filter via genre whitelist/positive votes and reject absent or mismatched identity snapshots');
 // Same SQL normalization on both raw inputs, with JS decision filtering.
 for(const [index,name] of ['Røyksopp','Paß Auf','Παντελής Παντελίδης','أمثلة'].entries()){
  await db.query('INSERT INTO musicbrainz.artist(id,gid,name) VALUES($1,$2,$3)',[100+index,`00000000-0000-4000-8000-${String(index).padStart(12,'0')}`,name]);
  const q=request(name);q.identityCatalog=[];const [o]=await provider.observe(q);assert.equal(o.result.status,'found');assert.equal(o.result.value[0].name,name);
 }pass('raw SQL keys preserve retrieval of non-ASCII names');
 const greek=['ΠΑΝΤΕΛΗΣ ΠΑΝΤΕΛΙΔΗΣ','Παντελής Παντελίδης','ΠΑΝΤΕΛΗΣ Παντελίδης','Παντελής ΠΑΝΤΕΛΙΔΗΣ'];
 for(const stored of greek){
  await db.query('UPDATE musicbrainz.artist SET name=$1 WHERE id=102',[stored]);
  for(const input of greek){const q=request(input);q.identityCatalog=[];
   const [o]=await provider.observe(q);assert.equal(o.result.status,'found');assert.equal(o.result.value.length,1);
   assert.equal(o.result.value[0].reference.id,'00000000-0000-4000-8000-000000000002');}
 }pass('all 16 Greek uppercase/lowercase/mixed sigma combinations use unchanged indexes');
 await db.query('ALTER TABLE musicbrainz.artist RENAME COLUMN comment TO temporarily_unavailable');
 await assert.rejects(provider.generation(),e=>e.code==='not-ready');
 await db.query('ALTER TABLE musicbrainz.artist RENAME COLUMN temporarily_unavailable TO comment');
 assert.equal(await provider.generation(),gen);pass('readiness checks collector access even when snapshot/profile are unchanged');
 await db.query('ALTER INDEX musicbrainz.hirmos_artist_name_v1 RENAME TO unavailable_index');
 await assert.rejects(provider.generation(),e=>e.code==='not-ready');
 await db.query('ALTER INDEX musicbrainz.unavailable_index RENAME TO hirmos_artist_name_v1');
 assert.equal(await provider.generation(),gen);pass('missing indexes block and repaired indexes recover');
 const start=Date.now();await assert.rejects(reader.read(Date.now()+150,undefined,s=>s.query('SELECT pg_sleep(5)')),e=>e.code==='budget');
 assert.ok(Date.now()-start<2500);assert.equal(await provider.generation(),gen);pass('total deadline cancels work and the next read recovers');
 const controller=new AbortController(),task=reader.read(Date.now()+10000,controller.signal,s=>s.query('SELECT pg_sleep(5)'));
 setTimeout(()=>controller.abort(),100);await assert.rejects(task);assert.equal(await provider.generation(),gen);pass('caller cancellation releases the transaction and reader');
 await assert.rejects(reader.read(Infinity,undefined,async s=>{
  await s.query("SELECT set_config('idle_in_transaction_session_timeout','100ms',true)");
  await new Promise(resolve=>setTimeout(resolve,400));
  await s.query('SELECT 1');
 }),e=>e.code==='unavailable');
 assert.equal(await provider.generation(),gen);pass('server disconnect between queries is contained; a new connection recovers');
 const second=new PostgresMusicBrainzReader(url.href);
 try{await reader.read(Date.now()+5000,undefined,async session=>{
  await assert.rejects(second.read(Date.now()+2000,undefined,s=>s.query('SELECT 1')),e=>e.code==='busy');
  const old=(await session.query('SELECT name FROM musicbrainz.artist WHERE id=1'))[0].name;
  await db.query("UPDATE musicbrainz.artist SET name='Changed during evaluation' WHERE id=1");
  assert.equal((await session.query('SELECT name FROM musicbrainz.artist WHERE id=1'))[0].name,old);
 });}finally{await second.close();}
 pass('one evaluation across readers and one consistent repeatable-read snapshot');
 const mismatched=request();mismatched.dataGeneration='other-generation';
 assert.equal((await provider.observe(mismatched))[0].result.diagnostic,'sql-generation-changed');
 pass('a snapshot changed after scheduling cannot publish under the old generation');
 // A live TCP connection that stops delivering responses is different from
 // server statement_timeout: the client must also bound the wait and discard it.
 const sockets=new Set();const proxy=net.createServer(client=>{
  const upstream=net.connect(Number(url.port),url.hostname);sockets.add(client);sockets.add(upstream);let blackhole=false;
  client.on('data',chunk=>{if(chunk.toString().includes('simulated_network_stall'))blackhole=true;upstream.write(chunk);});
  upstream.on('data',chunk=>{if(!blackhole)client.write(chunk);});
  for(const [one,other] of [[client,upstream],[upstream,client]]){one.on('error',()=>other.destroy());one.on('close',()=>{sockets.delete(one);other.destroy();});}
 });
 await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));const proxyUrl=new URL(url);proxyUrl.port=String(proxy.address().port);
 const stalled=new PostgresMusicBrainzReader(proxyUrl.href);
 try{const start=Date.now();await assert.rejects(stalled.read(Date.now()+500,undefined,s=>s.query('SELECT 99 AS simulated_network_stall')),e=>e.code==='budget');
  assert.ok(Date.now()-start<4000);assert.equal(await new MusicBrainzSqlIdentityProvider(stalled).generation(),gen);
 }finally{await stalled.close();for(const socket of sockets)socket.destroy();await new Promise(resolve=>proxy.close(resolve));}
 pass('a silent TCP failure is bounded and its connection is not reused');
 await db.query('UPDATE musicbrainz.replication_control SET current_replication_sequence=current_replication_sequence+1');
 await assert.rejects(provider.generation(),e=>e.code==='not-ready');pass('partial/unpublished dataset generation is not a ready snapshot');
 console.log(JSON.stringify({checks}));
}finally{await reader.close();await db.end();}
