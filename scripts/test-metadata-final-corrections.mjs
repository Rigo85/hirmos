// Regression of F1-F4. Controlled transitions, disposable local database only.
// No development catalog reads/writes, no provider network, no real messages.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
const app=new URL('..',import.meta.url).pathname.replace(/\/$/,'');
const modules=app+'/apps/api/dist/metadata/enrichment/';
const {createDatabase}=await import(app+'/apps/api/dist/db/database.js');
const {EnrichmentRepository}=await import(modules+'enrichment-repository.js');
const {EnrichmentJobs}=await import(modules+'enrichment-jobs.js');
const {EnrichmentCoordinator}=await import(modules+'enrichment-coordinator.js');
const {ReviewReports}=await import(modules+'review-reports.js');
const {prepareArtist}=await import(modules+'catalog-context.js');
const {MusicBrainzSqlGenresProvider}=await import(modules+'musicbrainz-sql-genres-provider.js');
const {MusicBrainzSqlIdentityProvider}=await import(modules+'musicbrainz-sql-provider.js');
const {MusicBrainzSqlError}=await import(modules+'musicbrainz-sql-session.js');
const {localMusicBrainzLinks}=await import(modules+'musicbrainz-local-links.js');
const base='postgresql://postgres@127.0.0.1:55447/hirmos_crossreview';
const admin=createDatabase(base),output=[];
const gate=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const mbid='11111111-1111-4111-8111-111111111111';
const prov=(provider,generation)=>({provider,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['musicbrainz'],evidence:[generation]},attribution:[],persistence:'allowed'});
const identityResult=(r,generation)=>({capability:'identity',result:{status:'found',value:[{
 reference:{namespace:'musicbrainz',kind:'artist',id:r.artist.preferredId==='a'?mbid:'22222222-2222-4222-8222-222222222222'},name:r.artist.name,aliases:[],
 relations:{generation,links:[]},corroboration:{comparisonComplete:true,recordings:[],reciprocalReferences:[],documents:[{url:'https://example.invalid/review',sha256:'a'.repeat(64)}],catalog:{checkedTrackIds:[],matches:[],exhausted:true}}
}],provenance:prov('musicbrainz-identity',generation)}});
async function test(name,run){
 const schema='review_'+randomUUID().replaceAll('-',''),url=new URL(base);await admin.query('CREATE SCHEMA '+schema);
 url.searchParams.set('options','-c search_path='+schema+',public -c statement_timeout=10000 -c lock_timeout=5000');
 const db=createDatabase(url.href);
 try{
  for(const f of readdirSync(app+'/database/migrations').filter(f=>/^\d.*\.sql$/.test(f)).sort())await db.transaction(tx=>tx.query(readFileSync(app+'/database/migrations/'+f,'utf8')));
  const source=randomUUID();await db.query(`INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled)
   VALUES($1,'Review','opensubsonic','https://example.invalid',$2,1,true)`,[source,Buffer.alloc(0)]);
  await db.query("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'a','Example A'),($1,'b','Example B')",[source]);
  const repo=new EnrichmentRepository(db),jobs=new EnrichmentJobs(db),reports=new ReviewReports(db);
  const configure=async(provider,capabilities)=>{const old=await repo.providerConfiguration(source,provider);
   return repo.configureProvider({sourceId:source,provider,configurationRevision:randomUUID(),capabilities,fetchEnabled:true,allowedOrigins:['musicbrainz']},old?.revision??null);};
  const result=await run({db,source,repo,jobs,reports,configure});output.push({name,...result});console.log(JSON.stringify(output.at(-1)));
 }finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');}
}
try{
 await test('configuration-failure-with-ready-unchanged-generation',async({db,source,repo,jobs,reports,configure})=>{
  await configure('musicbrainz-identity',['identity']);let failed=true,calls=0;
  const reader={close:async()=>{},read:async(_deadline,_signal,run)=>run({snapshot:{profile:'mb-sql-v1',generation:'g1',schema:31,sequence:'1'},query:async sql=>{
   if(failed&&sql.includes('WITH keys'))throw new MusicBrainzSqlError('not-ready');return [];
  }})};
  const actual=new MusicBrainzSqlIdentityProvider(reader);
  const provider={id:actual.id,capabilities:actual.capabilities,identitySchedule:actual.identitySchedule,generation:()=>actual.generation(),observe:r=>{calls++;return actual.observe(r);}};
  const co=new EnrichmentCoordinator(db,async()=>provider,{revision:'review-v1',providerOrder:[],identityProviders:[provider.id]},()=>{},undefined,{sourceId:source,artistIds:['a']});
  assert.equal(await co.enqueueDue(),1);assert.equal(await co.runNext('review'),true);
  const before=(await db.query('SELECT blocked_reason,data_ready,data_generation,revision FROM metadata_enrichment_providers')).rows[0];
  failed=false;const queued=await co.enqueueDue(),worked=await co.runNext('review');
  const after=(await db.query(`SELECT p.blocked_reason,p.data_ready,p.revision,e.last_outcome,e.next_attempt_at::text,j.status
   FROM metadata_enrichment_providers p JOIN metadata_enrichment_evidence e USING(source_id,provider)
   JOIN background_jobs j ON j.payload->>'remoteId'=e.remote_artist_id AND j.payload->>'provider'=p.provider`)).rows[0];
  assert.equal(before.blocked_reason,'configuration');assert.equal(after.blocked_reason,null);
  assert.equal(worked,true);assert.equal(calls,2);assert.equal(queued,1);assert.equal(after.next_attempt_at,'infinity');
  const automaticCalls=calls,report=(await reports.report(source)).pass.state;
  // Control: explicit reconfiguration advances the fence and does recover it.
  await configure(provider.id,['identity']);assert.equal(await co.enqueueDue(),1);assert.equal(await co.runNext('review'),true);
  assert.equal(calls,3);
  const control=(await db.query('SELECT last_outcome,last_reason FROM metadata_enrichment_evidence')).rows[0];assert.equal(control.last_outcome,'unresolved');
  return {before,after,queued,worked,calls:automaticCalls,report,explicitReconfigurationControl:control};
 });
 await test('recovered-job-finishes-before-next-report-enrollment',async({db,source,repo,jobs,reports,configure})=>{
  await configure('musicbrainz-identity',['identity']);let failed=true;
  const provider={id:'musicbrainz-identity',capabilities:['identity'],identitySchedule:'on-change',observe:async r=>[
   failed?{capability:'identity',result:{status:'failed',reason:'authorization',retryAt:null}}:identityResult(r,'snapshot-1')]};
  const co=new EnrichmentCoordinator(db,async()=>provider,{revision:'review-v1',providerOrder:[],identityProviders:[provider.id]});
  await co.enqueueDue();await co.runNext('review');const previous=await reports.report(source);assert.equal(previous.pass.state,'partial');
  const pending=(await db.query("SELECT payload->>'remoteId' id FROM background_jobs WHERE status='pending'")).rows[0].id;
  failed=false;await configure(provider.id,['identity']); // recovery between the 60-second sweeps
  assert.equal(await co.runNext('review'),true);
  const cases=(await db.query('SELECT remote_artist_id,state FROM metadata_review_cases')).rows;
  const beforeSweep=await reports.report(source);
  const includedBefore=(await db.query(`SELECT i.terminal FROM metadata_review_pass_items i JOIN background_jobs j ON j.id=i.job_id
   WHERE j.payload->>'remoteId'=$1 AND i.terminal`,[pending])).rows.length;
  await co.enqueueDue();await co.runNext('review');await co.runNext('review');
  const includedAfter=(await db.query(`SELECT i.terminal FROM metadata_review_pass_items i JOIN background_jobs j ON j.id=i.job_id
   WHERE j.payload->>'remoteId'=$1 AND i.terminal`,[pending])).rows.length;
  assert.ok(cases.some(c=>c.remote_artist_id===pending&&c.state==='resolved'));
  assert.equal(includedBefore,1);assert.equal(includedAfter,1);
  return {recoveredArtist:pending,cases,passBeforeSweep:beforeSweep.pass.state,includedBefore,includedAfter,latestSummary:(await reports.report(source)).pass.summary};
 });
 await test('two-closers-can-change-an-already-closed-pass',async({db,source,jobs,reports,configure})=>{
  await configure('musicbrainz-identity',['identity']);await jobs.enqueue(source,'a','musicbrainz-identity');await reports.enroll(source);
  await db.query("UPDATE metadata_enrichment_providers SET blocked_reason='configuration'");
  const scanned=gate(),release=gate();
  const hooked={...db,transaction:run=>db.transaction(tx=>run({query:async(sql,args)=>{
   const result=await tx.query(sql,args);
   if(sql.startsWith('SELECT id,source_id FROM metadata_review_passes')){scanned.resolve();await release.promise;}
   return result;
  }}))};
  const first=new ReviewReports(hooked).closeReady();await scanned.promise;
  let before;
  try{await reports.closeReady();before=await reports.report(source);
   assert.equal(before.pass.state,'partial');await db.query('UPDATE music_sources SET enabled=false');
  }finally{release.resolve();}
  await first;const after=await reports.report(source);
  assert.equal(before.items[0].payload.reason,'configuration');assert.deepEqual({pass:after.pass,items:after.items},{pass:before.pass,items:before.items});assert.equal(after.unionProposalsScope,'current');
  assert.equal(before.pass.closed_at.toISOString(),after.pass.closed_at.toISOString());
  return {before:{closedAt:before.pass.closed_at,reason:before.items[0].payload.reason},after:{closedAt:after.pass.closed_at,reason:after.items[0].payload.reason}};
 });
 await test('genre-recovery-after-identity-snapshot-catches-up',async({db,source,jobs,reports,configure})=>{
  const generation=n=>`mb-sql-v1:g${n}:31:${n}`;let gen=1,genreCalls=0;
  const reader={close:async()=>{},read:async(_deadline,_signal,run)=>run({snapshot:{profile:'mb-sql-v1',generation:'g'+gen,schema:31,sequence:String(gen)},query:async sql=>{
   if(sql.includes('WHERE false'))return [];if(sql.includes('FROM musicbrainz.artist WHERE'))return [{id:1}];
   if(sql.includes('SELECT g.name,t.count score')){genreCalls++;return [{name:'rock',score:gen}];}throw Error('unexpected query');
  }})};
  const genre=new MusicBrainzSqlGenresProvider(reader,localMusicBrainzLinks(db));
  const identity={id:'musicbrainz-identity',capabilities:['identity'],identitySchedule:'on-change',generation:async()=>generation(gen),observe:async r=>[identityResult(r,generation(gen))]};
  const co=new EnrichmentCoordinator(db,async(_s,id)=>id===identity.id?identity:genre,{revision:'review-v1',providerOrder:[],identityProviders:[identity.id],genreRules:[{provider:'musicbrainz',baseWeight:20,voteWeight:3,maxWeight:80}]},()=>{},undefined,{sourceId:source,artistIds:['a']});
  await configure(identity.id,['identity']);await configure(genre.id,['genres']);
  await co.enqueueDue([identity.id]);await co.runNext('review',undefined,[identity.id]);await co.enqueueDue([genre.id]);await co.runNext('review',undefined,[genre.id]);assert.equal(genreCalls,1);
  gen=2;await co.enqueueDue([genre.id]);
  assert.equal(await co.runNext('review',undefined,[genre.id]),true);
  assert.equal(await co.runNext('review',undefined,[genre.id]),false);
  assert.equal((await db.query("SELECT metadata_failures FROM background_jobs WHERE payload->>'provider'='musicbrainz'")).rows[0].metadata_failures,0);
  const before=(await db.query("SELECT last_outcome,last_reason,next_attempt_at FROM metadata_enrichment_evidence WHERE provider='musicbrainz'")).rows[0];
  await co.enqueueDue([identity.id]);await co.runNext('review',undefined,[identity.id]);
  const p=await prepareArtist(db,source,'a','review-v1');assert.equal((await localMusicBrainzLinks(db)({artist:p.context},mbid)).generation,generation(2));
  const worked=await co.runNext('review',undefined,[genre.id]);
  const after=(await db.query("SELECT last_outcome,last_reason,extract(epoch FROM next_attempt_at-clock_timestamp())/3600 wait_hours FROM metadata_enrichment_evidence WHERE provider='musicbrainz'")).rows[0];
  assert.equal(worked,true);assert.equal(genreCalls,2);assert.equal(after.last_outcome,'found');assert.equal(before.last_reason,'identity_pending');
  return {before,after,identityGeneration:generation(2),genreCalls,worked};
 });
 await test('implementation-revision-rechecks-parked-identities-without-changing-snapshot',async({db,source,configure})=>{
  await configure('musicbrainz-identity',['identity']);let calls=0;
  const provider={id:'musicbrainz-identity',capabilities:['identity'],identitySchedule:'on-change',implementationRevision:'before-fix',
   generation:async()=> 'same-snapshot',observe:async r=>{calls++;return [identityResult(r,'same-snapshot')];}};
  const co=new EnrichmentCoordinator(db,async()=>provider,{revision:'review-v1',providerOrder:[],identityProviders:[provider.id]},()=>{},undefined,{sourceId:source,artistIds:['a']});
  await co.enqueueDue();await co.runNext('review');assert.equal(calls,1);assert.equal(await co.enqueueDue(),0);
  provider.implementationRevision='after-fix';assert.equal(await co.enqueueDue(),1);await co.runNext('review');assert.equal(calls,2);
  assert.equal(await co.enqueueDue(),0);assert.equal((await db.query('SELECT data_generation FROM metadata_enrichment_providers')).rows[0].data_generation,'same-snapshot');
  return {calls,snapshotUnchanged:true};
 });
 console.log(JSON.stringify({checks:output.length,output},null,2));
}finally{await admin.close();}
