// Real catalog copy, isolated random schema. Controlled providers/transports;
// no production/dev writes and no outbound email/Telegram messages.
import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {randomUUID} from 'node:crypto';import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
import {ReviewReports} from '../apps/api/dist/metadata/enrichment/review-reports.js';
import {ReviewNotificationWorker,ReportDeliveryError} from '../apps/api/dist/metadata/enrichment/review-notifications.js';
import {EnrichmentJobs} from '../apps/api/dist/metadata/enrichment/enrichment-jobs.js';
import {localMusicBrainzLinks} from '../apps/api/dist/metadata/enrichment/musicbrainz-local-links.js';
import {execFileSync} from 'node:child_process';
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');assert.ok(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();const schema='hirmos_sql_coord_'+randomUUID().replaceAll('-','');await admin.query('CREATE SCHEMA '+schema);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href);let checks=0;const pass=t=>{checks++;console.log('PASS '+t);};
try{
 for(const t of ['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members','catalog_sync_runs','background_jobs']){
  await db.query(`CREATE TABLE ${t} (LIKE public.${t} INCLUDING ALL)`);if(t!=='background_jobs')await db.query(`INSERT INTO ${t} OVERRIDING SYSTEM VALUE SELECT * FROM public.${t}`);}
 for(const f of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0036_metadata_automatic_identity_invalidation.sql','0037_metadata_identity_input_fence.sql','0038_metadata_identity_track_positions.sql','0040_metadata_artist_search_progress.sql','0041_metadata_identity_corrections.sql','0042_metadata_catalog_identity.sql','0043_metadata_sql_identity.sql','0044_metadata_review_reports.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql'])await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/'+f,import.meta.url),'utf8')));
 assert.match((await db.query("SELECT pg_get_functiondef('hirmos_invalidate_automatic_artist_evidence()'::regprocedure) d")).rows[0].d,/automatic:artist-catalog-v4/);
 const first=(await db.query('SELECT source_id,remote_artist_id FROM canonical_artist_members WHERE preferred_for_navigation LIMIT 1')).rows[0],source=first.source_id,id=first.remote_artist_id;
 const repo=new EnrichmentRepository(db),reports=new ReviewReports(db);await repo.configureProvider({sourceId:source,provider:'sql-test',configurationRevision:'1',capabilities:['identity'],fetchEnabled:true,allowedOrigins:['test']},null);
 let generation='snapshot-1',ready=true,mode='data',calls=0,hook=async()=>{};const events=[];
 const provider={id:'sql-test',capabilities:['identity'],identitySchedule:'on-change',generation:async()=>{if(!ready)throw Error('offline');return generation;},observe:async r=>{calls++;await hook();
  if(mode==='temporary'||!ready)return [{capability:'identity',result:{status:'failed',reason:ready?'temporary':'configuration',diagnostic:ready?'sql-budget':'sql-not-ready',retryAt:null}}];
  const c=external=>({reference:{namespace:'musicbrainz',kind:'artist',id:external},name:r.artist.name,aliases:[],relations:{generation,links:[{artistId:external,type:'wikipedia',url:'https://en.wikipedia.org/wiki/Example',ended:false}]},corroboration:{comparisonComplete:true,recordings:[],reciprocalReferences:[],documents:[{url:'https://example.invalid/test',sha256:'a'.repeat(64)}],catalog:{checkedTrackIds:r.identityCatalog.map(t=>t.id),matches:[],exhausted:true}}});
  const candidates=[c('11111111-1111-4111-8111-111111111111'),...(mode==='resolved'?[]:[c('22222222-2222-4222-8222-222222222222')])];
  return [{capability:'identity',result:{status:'found',value:candidates,provenance:{provider:'sql-test',observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['test'],evidence:[generation]},attribution:[],persistence:'allowed'}}}];
 }};
 const scope={sourceId:source,artistIds:[id]},coordinator=new EnrichmentCoordinator(db,async()=>provider,{revision:'sql-policy-v4',providerOrder:[],identityProviders:['sql-test']},e=>events.push(e),undefined,scope);
 const run=async()=>{assert.equal(await coordinator.runNext('sql-test-worker'),true);};
 assert.equal(await coordinator.enqueueDue(['sql-test']),1);await run();assert.equal(events.at(-1).outcome,'completed');
 assert.equal((await db.query("SELECT next_attempt_at='infinity'::timestamptz parked FROM metadata_enrichment_evidence")).rows[0].parked,true);
 let report=await reports.report(source);assert.equal(report.pass.state,'complete');assert.equal(report.pass.summary.new,1);assert.equal(report.items[0].payload.reason,'no-evidence');
 const command=new URL('./metadata-review-report.mjs',import.meta.url).pathname;
 const exported=execFileSync(process.execPath,[command,'--source',source,'--pass',report.pass.id,'--json'],{env:{...process.env,DATABASE_URL:url.href},encoding:'utf8'});
 assert.equal(JSON.parse(exported).pass.id,report.pass.id);
 assert.match(execFileSync(process.execPath,[command,'--source',source],{env:{...process.env,DATABASE_URL:url.href},encoding:'utf8'}),/Candidatos:/);
 pass('documented administrative report CLI exports JSON and readable text from an isolated schema');
 assert.equal(await coordinator.enqueueDue(['sql-test']),0);assert.equal(await coordinator.runNext('sql-test-worker'),false);assert.equal(calls,1);
 pass('on-change identity parks semantic results and closes a durable pass without weekly polling');
 const p=await prepareArtist(db,source,id,'sql-policy-v4');assert.ok(p.context.inputRevision);
 const other=(await db.query('SELECT remote_track_id FROM catalog_tracks WHERE source_id=$1 AND remote_artist_id<>ALL($2::text[]) LIMIT 1',[source,p.context.memberIds])).rows[0];
 await db.query('UPDATE catalog_tracks SET title=title||$2 WHERE remote_track_id=$1',[other.remote_track_id,' x']);assert.equal(await coordinator.enqueueDue(['sql-test']),0);
 pass('another artist catalog edit does not requeue this decision');
 const track=(await db.query('SELECT remote_track_id,title FROM catalog_tracks WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) LIMIT 1',[source,p.context.memberIds])).rows[0];
 await db.query('UPDATE catalog_tracks SET title=title||$2 WHERE remote_track_id=$1',[track.remote_track_id,' x']);assert.equal(await coordinator.enqueueDue(['sql-test']),1);await run();
 assert.equal((await reports.report(source)).pass.summary.changed,1);pass('a member track edit reopens only its union and records changed evidence');
 generation='snapshot-2';assert.equal(await coordinator.enqueueDue(['sql-test']),1);await run();report=await reports.report(source);assert.equal(report.pass.summary.unchanged,1);
 pass('new snapshot triggers evaluation but identical semantic evidence produces no new notification');
 let sent=0;const delivery={sourceId:source,channel:'email',destinationKey:'operator@example.invalid',send:async()=>{sent++;}};
 const sender=new ReviewNotificationWorker(db,delivery);await sender.tick();await sender.tick();await sender.tick();assert.equal(sent,2);
 pass('simulated delivery sends one summary per changed pass and none for unchanged snapshots');
 const jobs=new EnrichmentJobs(db),beforeRetry=calls;
 assert.equal(await jobs.requestIdentity(source,id),1);await reports.enroll(source);await run();assert.equal(calls,beforeRetry+1);
 assert.equal((await reports.report(source)).pass.summary.unchanged,1);assert.equal(await coordinator.enqueueDue(['sql-test']),0);
 pass('explicit operator retry evaluates an unchanged semantic case exactly once');
 // Exhaust real failures, not claim/continuation count. Force clock only in this schema.
 generation='snapshot-3';mode='temporary';assert.equal(await coordinator.enqueueDue(['sql-test']),1);
 for(let i=0;i<5;i++){await db.query("UPDATE background_jobs SET available_at=clock_timestamp()-interval '1 second'");await db.query("UPDATE metadata_enrichment_evidence SET next_attempt_at=clock_timestamp()-interval '1 second'");await run();}
 const exhausted=(await db.query('SELECT status,metadata_failures,last_error_code FROM background_jobs')).rows[0];assert.equal(exhausted.status,'completed');assert.equal(exhausted.metadata_failures,5);assert.equal(exhausted.last_error_code,'provider_retry_exhausted');assert.equal(await coordinator.enqueueDue(['sql-test']),0);
 report=await reports.report(source);assert.equal(report.pass.state,'partial');assert.equal(report.pass.summary.technical,1);pass('five technical failures exhaust once, retain evidence and close the pass as partial');
 ready=false;await coordinator.enqueueDue(['sql-test']);ready=true;mode='data';await coordinator.enqueueDue(['sql-test']);await run();
 assert.equal(events.at(-1).outcome,'completed');assert.equal((await db.query('SELECT metadata_failures FROM background_jobs')).rows[0].metadata_failures,0);pass('readiness recovery wakes technical failures without needing a catalog edit');
 // Explicit operator pause must win over changed generation and health recovery.
 await db.query("UPDATE background_jobs SET status='failed',last_error_code='operator_paused',available_at='infinity'::timestamptz");generation='snapshot-4';ready=false;await coordinator.enqueueDue(['sql-test']);ready=true;await coordinator.enqueueDue(['sql-test']);
 assert.equal(await coordinator.runNext('sql-test-worker'),false);assert.equal((await db.query('SELECT last_error_code FROM background_jobs')).rows[0].last_error_code,'operator_paused');
 assert.equal(await jobs.requestIdentity(source,id),0);
 await db.query("UPDATE metadata_enrichment_providers SET fetch_enabled=false");await coordinator.enqueueDue(['sql-test']);
 assert.equal((await db.query('SELECT last_error_code FROM background_jobs')).rows[0].last_error_code,'operator_paused');
 await db.query("UPDATE metadata_enrichment_providers SET fetch_enabled=true");
 pass('operator-paused work stays paused across input/generation/readiness changes');
 // Resume test job explicitly, then race source mutation against response.
 await db.query("UPDATE background_jobs SET status='pending',last_error_code=NULL,available_at=clock_timestamp()");await reports.enroll(source);
 const casesBefore=(await db.query('SELECT revision,fingerprint FROM metadata_review_cases')).rows;
 hook=async()=>{await db.query('UPDATE catalog_tracks SET title=title||$2 WHERE remote_track_id=$1',[track.remote_track_id,' changed-during-response']);};
 await run();assert.equal(events.at(-1).outcome,'context_changed');assert.deepEqual((await db.query('SELECT revision,fingerprint FROM metadata_review_cases')).rows,casesBefore);
 pass('stale provider response cannot publish metadata or overwrite a newer case');hook=async()=>{};
 await db.query("UPDATE background_jobs SET available_at=clock_timestamp()");await run();
 // Unknown outcome after sending is not auto-retried after restart.
 const uncertain=new ReviewNotificationWorker(db,{...delivery,channel:'telegram',destinationKey:'123',send:async()=>{throw new ReportDeliveryError('uncertain');}});
 await uncertain.tick();assert.equal((await db.query("SELECT state FROM metadata_review_deliveries WHERE channel='telegram' AND attempts=1 ORDER BY id LIMIT 1")).rows[0].state,'uncertain');
 const remaining=(await db.query("SELECT count(*)::int n FROM metadata_review_deliveries WHERE channel='telegram' AND state='uncertain'")).rows[0].n;assert.equal(remaining,1);
 pass('ambiguous send is durable and requires review; no false exactly-once guarantee');
 // Fully simulated recoverable delivery failure; keep other pending messages
 // parked in this test schema so restart checks target the same intention.
 let failedId,failCalls=0;const retryDelivery={...delivery,send:async(_text,id)=>{failCalls++;failedId=id;throw new ReportDeliveryError('retry',120000);}};
 await new ReviewNotificationWorker(db,retryDelivery).tick();assert.ok(failedId);
 let failed=(await db.query('SELECT attempts,state,available_at>clock_timestamp()+interval \'110 seconds\' delayed FROM metadata_review_deliveries WHERE id=$1',[failedId])).rows[0];
 assert.equal(failed.delayed,true);await db.query("UPDATE metadata_review_deliveries SET available_at='infinity'::timestamptz WHERE id<>$1 AND state='pending'",[failedId]);
 for(let i=0;i<4;i++){await db.query('UPDATE metadata_review_deliveries SET available_at=clock_timestamp() WHERE id=$1',[failedId]);await new ReviewNotificationWorker(db,retryDelivery).tick();}
 failed=(await db.query('SELECT attempts,state FROM metadata_review_deliveries WHERE id=$1',[failedId])).rows[0];assert.deepEqual(failed,{attempts:5,state:'failed'});
 await new ReviewNotificationWorker(db,retryDelivery).tick();assert.equal(failCalls,5);
 await db.query("UPDATE metadata_review_deliveries SET state='sending',lease_id=$2,lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[failedId,randomUUID()]);
 await new ReviewNotificationWorker(db,retryDelivery).tick();assert.equal(failCalls,5);
 assert.equal((await db.query('SELECT state FROM metadata_review_deliveries WHERE id=$1',[failedId])).rows[0].state,'uncertain');
 pass('notification retries honor delay, stop at five, and expired send leases never duplicate automatically');
 mode='resolved';generation='snapshot-5';await coordinator.enqueueDue(['sql-test']);await run();
 const fresh=await prepareArtist(db,source,id,'sql-policy-v4'),lookup=localMusicBrainzLinks(db),mbid='11111111-1111-4111-8111-111111111111';
 assert.equal((await lookup({artist:fresh.context},mbid)).generation,generation);
 assert.equal(await lookup({artist:{...fresh.context,identityRevision:'wrong'}},mbid),null);
 assert.equal(await lookup({artist:fresh.context},'22222222-2222-4222-8222-222222222222'),null);
 assert.equal((await reports.report(source)).pass.summary.resolved,1);
 pass('SQL relation publication stays bound to the confirmed MBID and local identity revision');

 const bundleBefore=(await db.query('SELECT links,generation FROM metadata_artist_sql_relations')).rows;
 mode='temporary';await jobs.requestIdentity(source,id);await reports.enroll(source);await run();
 assert.equal((await prepareArtist(db,source,id,'sql-policy-v4')).context.confirmedIdentities.length,1);
 assert.deepEqual((await db.query('SELECT links,generation FROM metadata_artist_sql_relations')).rows,bundleBefore);
 pass('technical identity failure preserves confirmed authority and the stored SQL relation bundle');
 mode='data';await jobs.requestIdentity(source,id);await reports.enroll(source);await run();
 const suspended=await prepareArtist(db,source,id,'sql-policy-v4');assert.equal(suspended.context.confirmedIdentities.length,0);
 assert.equal(await lookup({artist:suspended.context},mbid),null);
 assert.deepEqual((await db.query('SELECT links,generation FROM metadata_artist_sql_relations')).rows,bundleBefore);
 const suspensionReport=(await reports.report(source)).items[0].payload;
 assert.equal(suspensionReport.reason,'no-evidence');assert.equal(suspensionReport.suspensions[0].external_id,mbid);
 pass('complete pending evaluation suspends authority/dependent reads while retaining history and reporting prior identity');
 mode='resolved';await jobs.requestIdentity(source,id);await reports.enroll(source);await run();
 assert.equal((await prepareArtist(db,source,id,'sql-policy-v4')).context.confirmedIdentities.length,1);
 pass('complete reaffirmation restores the same identity with a new review');
 console.log(JSON.stringify({checks,providerCalls:calls,simulatedSends:sent}));
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();}
