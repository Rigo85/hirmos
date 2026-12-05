// Controlled state-transition fixtures in a disposable local database only.
// No dev export, network provider, recipient or production access.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
const app=new URL('..',import.meta.url).pathname.replace(/\/$/,'');
const {createDatabase}=await import(app+'/apps/api/dist/db/database.js');
const {EnrichmentJobs}=await import(app+'/apps/api/dist/metadata/enrichment/enrichment-jobs.js');
const {ReviewReports}=await import(app+'/apps/api/dist/metadata/enrichment/review-reports.js');
const {EnrichmentRepository}=await import(app+'/apps/api/dist/metadata/enrichment/enrichment-repository.js');
const {prepareArtist}=await import(app+'/apps/api/dist/metadata/enrichment/catalog-context.js');
const {ArtistIdentityRepository}=await import(app+'/apps/api/dist/metadata/enrichment/artist-identity-repository.js');
const {publishArtistIdentity}=await import(app+'/apps/api/dist/metadata/enrichment/artist-identity-publication.js');
const {resolveArtistIdentity}=await import(app+'/apps/api/dist/metadata/enrichment/artist-identity-resolution.js');
const url=new URL('postgresql://postgres@127.0.0.1:55447/hirmos_crossreview');
const admin=createDatabase(url.href),schema='crossreview_'+randomUUID().replaceAll('-','');
await admin.query('CREATE SCHEMA '+schema);
url.searchParams.set('options','-c search_path='+schema+',public');
const db=createDatabase(url.href);
const output=[];
try{
 assert.equal((await db.query('SELECT current_database() db')).rows[0].db,'hirmos_crossreview');
 assert.equal((await db.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema=$1",[schema])).rows[0].n,0);
 for(const file of readdirSync(app+'/database/migrations').filter(f=>/^\d.*\.sql$/.test(f)).sort())
  await db.transaction(tx=>tx.query(readFileSync(app+'/database/migrations/'+file,'utf8')));
 const source=randomUUID();
 await db.query(`INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled)
  VALUES($1,'Cross review','opensubsonic','https://example.invalid',$2,1,true)`,[source,Buffer.alloc(0)]);
 await db.query("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'a','Example'),($1,'b','Other example')",[source]);
 const repo=new EnrichmentRepository(db),jobs=new EnrichmentJobs(db),reports=new ReviewReports(db),policy='crossreview-v4',key='a'.repeat(64);
 await repo.configureProvider({sourceId:source,provider:'sql-review',configurationRevision:'1',capabilities:['identity'],fetchEnabled:true,allowedOrigins:['test']},null);
 for(const test of ['source-disabled','provider-disabled','artist-missing','configuration-block','authorization-block','running-source-disabled']){
  await db.query('DELETE FROM metadata_review_passes');await db.query('DELETE FROM background_jobs');
  await db.query('UPDATE music_sources SET enabled=true');await db.query('UPDATE catalog_artists SET missing_since=NULL');
  await db.query('UPDATE metadata_enrichment_providers SET fetch_enabled=true,blocked_reason=NULL,retry_at=NULL');
  assert.equal(await jobs.enqueueDue(policy,key),2);await reports.enroll(source);
  if(test==='running-source-disabled')assert.ok(await jobs.claim('review'));
  if(test.includes('source-disabled'))await db.query('UPDATE music_sources SET enabled=false');
  if(test==='provider-disabled')await db.query('UPDATE metadata_enrichment_providers SET fetch_enabled=false');
  if(test==='artist-missing')await db.query('UPDATE catalog_artists SET missing_since=clock_timestamp()');
  if(test==='configuration-block'||test==='authorization-block')await db.query('UPDATE metadata_enrichment_providers SET blocked_reason=$1',[test.split('-')[0]]);
  assert.equal(await jobs.claim('review'),null);
  await jobs.enqueueDue(policy,key);await reports.closeReady();
  const first=(await reports.report(source)).pass;
  const expected=test==='running-source-disabled'?'running':'partial';assert.equal(first.state,expected);
  let afterLease=null;
  if(test.endsWith('-block')){
   assert.equal(first.summary.incomplete,2);
   assert.equal((await reports.report(source)).items[0].payload.reason,test.split('-')[0]);
   await reports.enroll(source);await reports.closeReady();
   assert.equal((await db.query('SELECT count(*)::int n FROM metadata_review_passes')).rows[0].n,1);
   await db.query('UPDATE metadata_enrichment_providers SET blocked_reason=NULL');await reports.enroll(source);
   assert.equal((await db.query("SELECT count(*)::int n FROM metadata_review_passes WHERE state='running'")).rows[0].n,1);
  }
  if(test==='running-source-disabled'){
   await db.query("UPDATE background_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE status='running'");
   await jobs.enqueueDue(policy,key);await reports.closeReady();afterLease=(await reports.report(source)).pass.state;assert.equal(afterLease,'partial');
  }
  output.push({test,stateAfterSweep:first.state,summary:first.summary,...(afterLease?{stateAfterLeaseExpiry:afterLease}:{})});
 }
 await db.query('UPDATE music_sources SET enabled=true');await db.query('UPDATE catalog_artists SET missing_since=NULL');
 const oldRef={namespace:'musicbrainz',kind:'artist',id:'11111111-1111-4111-8111-111111111111'},newRef={...oldRef,id:'22222222-2222-4222-8222-222222222222'};
 const candidate=ref=>({reference:ref,name:'Example',aliases:[],corroboration:{comparisonComplete:true,recordings:[],reciprocalReferences:[],documents:[{url:'https://example.invalid/review',sha256:'b'.repeat(64)}],catalog:{checkedTrackIds:[],matches:[],exhausted:true}}});
 for(const version of ['artist-ranked-window-v2','artist-catalog-v4']){
  await db.query('DELETE FROM metadata_artist_identity_links');await db.query('DELETE FROM metadata_manual_projection_events');await db.query('DELETE FROM metadata_manual_identity_grants');await db.query('DELETE FROM metadata_artist_identity_reviews');
  let p=await prepareArtist(db,source,'a',policy);
  await new ArtistIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:'a',selectionRevision:policy,
   expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,
   reference:oldRef,action:'confirm',reviewer:'automatic:'+version,reason:'Controlled prior decision',evidence:[{reference:oldRef,sha256:'a'.repeat(64),localTrackIds:[]}]});
  p=await prepareArtist(db,source,'a',policy);assert.equal(resolveArtistIdentity(p.context,[candidate(newRef)],[]).candidate.reference.id,newRef.id);
  const publication=await publishArtistIdentity(db,p,[candidate(newRef)]);
  const link=(await db.query("SELECT external_id,state FROM metadata_artist_identity_links WHERE remote_artist_id='a'")).rows[0];
  assert.equal(publication.reason,'automatic_reference_change_review');assert.equal(link.state,'needs_review');
  p=await prepareArtist(db,source,'a',policy);assert.equal(p.context.confirmedIdentities.length,0);
  assert.equal((await publishArtistIdentity(db,p,[candidate(newRef)])).reason,'automatic_reference_change_review');
  assert.equal((await publishArtistIdentity(db,p,[candidate(oldRef)])).reason,'automatic_reference_change_review');assert.equal(link.external_id,oldRef.id);
  await db.query("UPDATE catalog_artists SET name='Changed example' WHERE remote_artist_id='a'");
  const afterRename=(await db.query("SELECT state FROM metadata_artist_identity_links WHERE remote_artist_id='a'")).rows[0].state;assert.equal(afterRename,'needs_review');
  await db.query("UPDATE catalog_artists SET name='Example' WHERE remote_artist_id='a'");
  output.push({test:'different-mbid-from-'+version,publication,link,afterRename});
 }

 // R1: complete absence retires automatic authority but not a manual decision;
 // an incomplete comparison cannot revoke the last valid link.
 for(const version of ['automatic:artist-ranked-window-v2','automatic:artist-catalog-v4','operator:test']){
  await db.query('DELETE FROM metadata_artist_identity_links');await db.query('DELETE FROM metadata_manual_projection_events');await db.query('DELETE FROM metadata_manual_identity_grants');await db.query('DELETE FROM metadata_artist_identity_reviews');
  let p=await prepareArtist(db,source,'a',policy);
  const review={requestId:randomUUID(),sourceId:source,requestedId:'a',selectionRevision:policy,
   expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,
   reference:oldRef,action:'confirm',reviewer:version,reason:'Controlled reviewed decision',evidence:[{reference:oldRef,sha256:'a'.repeat(64),localTrackIds:[]}]};
  await new ArtistIdentityRepository(db).review(review);p=await prepareArtist(db,source,'a',policy);
  const incomplete=candidate(oldRef);incomplete.corroboration.comparisonComplete=false;
  await publishArtistIdentity(db,p,[incomplete]);assert.equal((await prepareArtist(db,source,'a',policy)).context.confirmedIdentities.length,1);
  await publishArtistIdentity(db,p,[],true);p=await prepareArtist(db,source,'a',policy);
  assert.equal(p.context.confirmedIdentities.length,version.startsWith('operator:')?1:0);
  if(version.startsWith('automatic:')){
   const count=(await db.query('SELECT count(*)::int n FROM metadata_artist_identity_suspensions')).rows[0].n;
   await publishArtistIdentity(db,p,[],true);assert.equal((await db.query('SELECT count(*)::int n FROM metadata_artist_identity_suspensions')).rows[0].n,count);
   assert.equal((await publishArtistIdentity(db,p,[candidate(oldRef)])).status,'confirmed');
   p=await prepareArtist(db,source,'a',policy);assert.equal(p.context.confirmedIdentities.length,1);
   await publishArtistIdentity(db,p,[candidate(newRef)]);p=await prepareArtist(db,source,'a',policy);
   const link=(await new ArtistIdentityRepository(db).links(source,'a',policy))[0];
   const {correctArtistIdentity}=await import(app+'/apps/api/dist/metadata/enrichment/artist-identity-correction.js');
   await correctArtistIdentity(db,{...review,requestId:randomUUID(),reviewer:'operator:test',reference:newRef,
    expectedTargetRevision:p.revision,expectedLinkRevision:link.revision});
   p=await prepareArtist(db,source,'a',policy);assert.equal(p.context.confirmedIdentities[0].reference.id,newRef.id);
   assert.equal((await publishArtistIdentity(db,p,[candidate(newRef)])).status,'retained');
  }
  output.push({test:'suspension-and-review-'+version,passed:true});
 }
 // A finite cooldown is work in progress, and must not generate a partial report.
 await db.query('DELETE FROM metadata_review_passes');await db.query('DELETE FROM background_jobs');
 await db.query("UPDATE metadata_enrichment_providers SET blocked_reason=NULL,fetch_enabled=true");
 await jobs.enqueue(source,'b','sql-review');await reports.enroll(source);
 await db.query("UPDATE metadata_enrichment_providers SET blocked_reason='rate_limited',retry_at=clock_timestamp()+interval '1 hour'");
 await reports.closeReady();assert.equal((await reports.report(source)).pass.state,'running');
 output.push({test:'finite-retry-does-not-close-pass',passed:true});

 await db.query('DELETE FROM metadata_artist_identity_links');await db.query('DELETE FROM metadata_manual_projection_events');await db.query('DELETE FROM metadata_manual_identity_grants');await db.query('DELETE FROM metadata_artist_identity_reviews');
 await db.query('DELETE FROM metadata_review_passes');await db.query('DELETE FROM background_jobs');
 await db.query("UPDATE metadata_enrichment_providers SET blocked_reason=NULL,retry_at=NULL");
 await db.query("UPDATE catalog_artists SET name='[Unknown Artist]' WHERE remote_artist_id='a'");
 let placeholderArtist=await prepareArtist(db,source,'a',policy);
 await new ArtistIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:'a',selectionRevision:policy,
  expectedTargetRevision:placeholderArtist.revision,expectedIdentityRevision:placeholderArtist.context.identityRevision,expectedLinkRevision:null,
  reference:oldRef,action:'confirm',reviewer:'automatic:artist-ranked-window-v2',reason:'Historical placeholder error',evidence:[{reference:oldRef,sha256:'f'.repeat(64),localTrackIds:[]}]});
 const {EnrichmentCoordinator}=await import(app+'/apps/api/dist/metadata/enrichment/enrichment-coordinator.js');
 const coordinator=new EnrichmentCoordinator(db,async()=>({id:'sql-review',capabilities:['identity'],identitySchedule:'on-change',
  observe:async()=>[{capability:'identity',result:{status:'unresolved',reason:'placeholder'}}]}),{revision:policy,providerOrder:[],identityProviders:['sql-review']});
 await coordinator.enqueue(source,'a','sql-review');assert.equal(await coordinator.runNext('placeholder'),true);
 placeholderArtist=await prepareArtist(db,source,'a',policy);assert.equal(placeholderArtist.context.confirmedIdentities.length,0);
 assert.equal((await db.query("SELECT next_attempt_at='infinity'::timestamptz stopped FROM metadata_enrichment_evidence WHERE provider='sql-review'")).rows[0].stopped,true);
 output.push({test:'placeholder-retires-legacy-automatic-link-without-periodic-retry',passed:true});
 await db.query("UPDATE catalog_artists SET name='Example' WHERE remote_artist_id='a'");
 // Missing an annotation match can hide a contradictory candidate, not just
 // produce a pending result. This counterexample does not propose stripping it.
 const context=(await prepareArtist(db,source,'a',policy)).context;
 const tracks=[{id:'one',title:'First Song',album:'Album',durationMs:240000},{id:'two',title:'Second Song (feat. Guest)',album:'Album',durationMs:240000}];
 const ca=candidate(oldRef),cb=candidate(newRef);
 for(const [c,i,title] of [[ca,0,'First Song'],[cb,1,'Second Song']]){
  c.corroboration.catalog.checkedTrackIds=tracks.map(t=>t.id);
  c.corroboration.catalog.matches=[{localTrackId:tracks[i].id,recordingId:'33333333-3333-4333-8333-333333333333',title,description:null,durationMs:240000}];
 }
 const annotated=resolveArtistIdentity({...context,confirmedIdentities:[]},[ca,cb],tracks);
 const matched=resolveArtistIdentity({...context,confirmedIdentities:[]},[ca,cb],[tracks[0],{...tracks[1],title:'Second Song'}]);
 assert.equal(annotated.status,'confirmed');assert.equal(matched.reason,'conflicting-evidence');
 output.push({test:'annotation-mismatch-can-hide-conflict',annotated:{status:annotated.status,id:annotated.candidate.reference.id},withoutAnnotation:{status:matched.status,reason:matched.reason}});
 console.log(JSON.stringify({at:new Date().toISOString(),checks:output.length,output},null,2));
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();}
