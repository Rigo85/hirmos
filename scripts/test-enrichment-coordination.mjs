// Real catalog, disposable schema, controlled failures. No HTTP or production access.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {CatalogRepository} from '../apps/api/dist/activity/catalog-repository.js';
import {prepareArtist,catalogTransaction,CatalogContextChanged} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
import {EnrichmentJobs,EnrichmentLeaseLost} from '../apps/api/dist/metadata/enrichment/enrichment-jobs.js';

const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['localhost','127.0.0.1'].includes(url.hostname) && url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema=`hirmos_coordination_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href), repo=new EnrichmentRepository(db), jobs=new EnrichmentJobs(db);
const tables=['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members','catalog_sync_runs','background_jobs'];
const gate=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {resolve,promise};};
let checks=0,calls=0;const events=[];const pass=text=>{checks++;console.log(`PASS ${text}`);};
try {
  for(const table of tables){await db.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);await db.query(`INSERT INTO ${schema}.${table} OVERRIDING SYSTEM VALUE SELECT * FROM public.${table}`);}
  for(const name of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql'])
    await db.transaction(tx=>tx.query(readFileSync(new URL(`../database/migrations/${name}`,import.meta.url),'utf8')));
  const a=(await db.query(`SELECT a.* FROM catalog_artists a JOIN canonical_artist_members m USING(source_id,remote_artist_id)
    WHERE m.preferred_for_navigation AND a.biography IS NOT NULL AND a.missing_since IS NULL LIMIT 1`)).rows[0];assert.ok(a);
  const source=a.source_id, id=a.remote_artist_id;
  const context=await prepareArtist(db,source,id,'policy-v1');
  const otherId=context.context.memberIds.find(i=>i!==id);assert.ok(otherId);
  const fromAlias=await prepareArtist(db,source,otherId,'policy-v1');
  assert.equal(context.revision,fromAlias.revision);assert.equal(context.context.identityRevision,fromAlias.context.identityRevision);
  assert.deepEqual((await new CatalogRepository(db).artistLibrary(source,context.context.memberIds)),
    await new CatalogRepository(db).artistLibrary(source,fromAlias.context.memberIds));
  pass('context is derived from real preferred/member identities, shared by alias entries');
  const epoch=async()=>(await db.query('SELECT revision::text FROM metadata_enrichment_revisions WHERE source_id=$1',[source])).rows[0].revision;
  const before=await epoch();
  const timing=performance.now();
  await db.query('UPDATE catalog_tracks SET last_seen_at=clock_timestamp(),missing_syncs=missing_syncs WHERE source_id=$1',[source]);
  const touchMs=performance.now()-timing;
  assert.equal(await epoch(),before);
  await db.query('UPDATE catalog_artists SET detail_fetched_at=clock_timestamp(),last_seen_at=clock_timestamp() WHERE source_id=$1',[source]);
  await db.query('UPDATE music_sources SET last_checked_at=clock_timestamp() WHERE id=$1',[source]);
  assert.equal(await epoch(),before);
  pass('ordinary sync timestamps do not invalidate evidence; full real track touch is measured');

  const track=(await db.query('SELECT * FROM catalog_tracks WHERE source_id=$1 AND remote_artist_id=$2 AND missing_since IS NULL LIMIT 1',[source,otherId])).rows[0];assert.ok(track);
  await db.query('UPDATE catalog_tracks SET title=title||$3 WHERE source_id=$1 AND remote_track_id=$2',[source,track.remote_track_id,' ']);
  assert.notEqual(await epoch(),before);
  await assert.rejects(catalogTransaction(db,source,context.epoch,async()=>{}),CatalogContextChanged);
  const changed=await prepareArtist(db,source,id,'policy-v1');assert.notEqual(changed.revision,context.revision);
  assert.equal(changed.context.identityRevision,context.context.identityRevision);
  const revisionBeforeRollback=await epoch();
  await assert.rejects(db.transaction(async tx=>{await tx.query('UPDATE catalog_artists SET name=name||$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,id,' ']);throw Error('rollback');}),/rollback/);
  assert.equal(await epoch(),revisionBeforeRollback);
  pass('secondary-member track changes invalidate work; rollback restores both content and generation');
  const catalog=new CatalogRepository(db);
  const realTrack=(await catalog.tracksByIds(source,[track.remote_track_id]))[0];assert.ok(realTrack);
  await catalog.observeTracks(source,[{...realTrack,durationMs:realTrack.durationMs+1}]);
  assert.notEqual(await epoch(),revisionBeforeRollback);
  pass('the existing catalog repository participates automatically, including track duration changes');

  const configure=(enabled=true)=>({sourceId:source,provider:'local-a',configurationRevision:'test-v1',capabilities:['biography'],fetchEnabled:enabled,allowedOrigins:['lab-local']});
  let providerRevision=await repo.configureProvider(configure(),null);
  // Policy labels are controlled test data; the biography and catalog are real.
  let observed=Date.now()-100000;
  const found=(text=a.biography)=>({capability:'biography',result:{status:'found',value:{text,language:'en',url:a.external_url},
    provenance:{provider:'local-a',observedAt:new Date(observed+=1000).toISOString(),origin:{certainty:'declared',providers:['lab-local'],evidence:['isolated-test-only']},
      attribution:[{name:'Local test',url:null,license:null}],persistence:'allowed'}}});
  let respond=async()=>[found()];
  const coordinator=new EnrichmentCoordinator(db,async()=>({id:'local-a',capabilities:['biography'],observe:async r=>{calls++;return respond(r);}}),
    {revision:'policy-v1',providerOrder:['local-a']},event=>events.push(event));
  await coordinator.enqueue(source,otherId,'local-a');await coordinator.enqueue(source,id,'local-a');
  assert.equal(Number((await db.query("SELECT count(*) AS n FROM background_jobs WHERE kind='metadata_enrichment'")).rows[0].n),1);
  assert.equal(await coordinator.runNext('worker-a'),true);
  assert.equal(calls,1);assert.equal((await coordinator.biography(source,otherId)).value.text,a.biography);
  assert.equal((await coordinator.biography(source,id)).kind,'selected');
  assert.equal((await db.query("SELECT status FROM background_jobs WHERE kind='metadata_enrichment'")).rows[0].status,'completed');
  pass('alias requests deduplicate to one job; coordinator publishes the real biography and completes atomically');

  const forceDue=async()=>{
    await db.query("UPDATE metadata_enrichment_evidence SET next_attempt_at=clock_timestamp()-interval '1 second'");
    await db.query("UPDATE background_jobs SET available_at=clock_timestamp()-interval '1 second' WHERE kind='metadata_enrichment'");
    await coordinator.enqueue(source,id,'local-a');
  };
  const saved=await repo.biography({sourceId:source,artistId:id});
  await forceDue();
  respond=async()=>{
    // A provider running outside SQL can coexist with a real catalog mutation.
    await db.query('UPDATE catalog_albums SET release_year=COALESCE(release_year,2000)+1 WHERE source_id=$1 AND remote_album_id=$2',[source,track.remote_album_id]);
    return [found(a.biography+'\n')];
  };
  await coordinator.runNext('worker-a');
  assert.deepEqual(await repo.biography({sourceId:source,artistId:id}),saved);
  assert.equal(events.at(-1).outcome,'context_changed');
  assert.equal((await db.query("SELECT status FROM background_jobs WHERE kind='metadata_enrichment'")).rows[0].status,'failed');
  pass('catalog writes are not blocked during provider work; a late response cannot publish');

  await forceDue();respond=async()=>{providerRevision=await repo.configureProvider(configure(),providerRevision);return [found(a.biography+'\n')];};
  await coordinator.runNext('worker-a');assert.deepEqual(await repo.biography({sourceId:source,artistId:id}),saved);
  assert.equal(events.at(-1).outcome,'context_changed');
  pass('provider configuration changes during lookup reject old credentials/results');

  await forceDue();
  const entered=gate(),release=gate();let count=0;
  respond=async()=>{if(++count===1){entered.resolve();await release.promise;return [found(a.biography+'\n\n')];}return [found(a.biography+'\n')];};
  const oldRun=coordinator.runNext('same-worker');await entered.promise;
  await db.query("UPDATE background_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE kind='metadata_enrichment'");
  await db.query("UPDATE metadata_enrichment_evidence SET attempt_deadline=clock_timestamp()-interval '1 second' WHERE attempt_id IS NOT NULL");
  assert.equal(await coordinator.runNext('same-worker'),true);
  const winner=await repo.biography({sourceId:source,artistId:id});
  release.resolve();await oldRun;
  assert.deepEqual(await repo.biography({sourceId:source,artistId:id}),winner);
  assert.equal(events.at(-1).outcome,'lease_lost');
  pass('reclaimed work uses a fresh claim token even with the same worker name; the old owner cannot commit');

  await forceDue();
  const abort=new AbortController();respond=async()=>{abort.abort();return [found()];};
  const beforeCancel=await repo.biography({sourceId:source,artistId:id});
  await coordinator.runNext('worker-a',abort.signal);
  assert.equal(events.at(-1).outcome,'cancelled');
  assert.deepEqual(await repo.biography({sourceId:source,artistId:id}),beforeCancel);
  assert.equal(Number((await db.query('SELECT count(*) AS n FROM metadata_enrichment_evidence WHERE attempt_id IS NOT NULL')).rows[0].n),0);
  pass('cancellation releases its own pending attempts without negative evidence or changing publication');

  await forceDue();const retryAt=Date.now()+180000;
  respond=async()=>[{capability:'biography',result:{status:'failed',reason:'rate_limited',retryAt}}];
  await coordinator.runNext('worker-a');
  const state=(await db.query("SELECT available_at,status FROM background_jobs WHERE kind='metadata_enrichment'")).rows[0];
  const evidence=(await db.query('SELECT next_attempt_at FROM metadata_enrichment_evidence LIMIT 1')).rows[0];
  assert.equal(state.status,'failed');assert.ok(state.available_at.getTime()>=retryAt);
  assert.equal(evidence.next_attempt_at.getTime(),state.available_at.getTime());
  assert.equal(await new EnrichmentCoordinator(db,async()=>{throw Error('must not fetch');},{revision:'policy-v1',providerOrder:[]}).runNext('new-worker'),false);
  pass('job and evidence share Retry-After/backoff; restart cannot bypass suspension');
  providerRevision=await repo.configureProvider(configure(),providerRevision);

  const oldContext=await prepareArtist(db,source,id,'policy-v1');
  await db.transaction(async tx=>{
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=false WHERE source_id=$1',[source]);
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=true WHERE source_id=$1 AND remote_artist_id=$2',[source,otherId]);
  });
  const newContext=await prepareArtist(db,source,id,'policy-v1');assert.equal(newContext.artistId,otherId);
  assert.notEqual(oldContext.context.identityRevision,newContext.context.identityRevision);
  await assert.rejects(catalogTransaction(db,source,oldContext.epoch,async()=>{}),CatalogContextChanged);
  await db.transaction(async tx=>{
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=false WHERE source_id=$1',[source]);
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=true WHERE source_id=$1 AND remote_artist_id=$2',[source,id]);
  });
  const restored=await prepareArtist(db,source,id,'policy-v1');assert.equal(restored.context.identityRevision,oldContext.context.identityRevision);
  assert.notEqual(restored.epoch,oldContext.epoch);
  pass('preference changes are detected from SQL; changing away and back still fences old requests');

  const sourceBefore=(await db.query('SELECT enabled FROM music_sources WHERE id=$1',[source])).rows[0];
  await db.query('UPDATE music_sources SET enabled=false WHERE id=$1',[source]);
  await assert.rejects(prepareArtist(db,source,id,'policy-v1'),CatalogContextChanged);
  assert.equal(await jobs.claim('worker-a'),null);
  await db.query('UPDATE music_sources SET enabled=$2 WHERE id=$1',[source,sourceBefore.enabled]);
  await assert.rejects(prepareArtist(db,randomUUID(),id,'policy-v1'),CatalogContextChanged);
  pass('disabled/different sources cannot produce contexts, claims or provider requests');

  const retired=(await db.query('SELECT remote_artist_id FROM catalog_artists WHERE source_id=$1 AND remote_artist_id<>ALL($2::text[]) AND missing_since IS NULL LIMIT 1',[source,context.context.memberIds])).rows[0];
  const retiringContext=await prepareArtist(db,source,retired.remote_artist_id,'policy-v1');
  await db.query('UPDATE catalog_artists SET missing_since=clock_timestamp() WHERE source_id=$1 AND remote_artist_id=$2',[source,retired.remote_artist_id]);
  await assert.rejects(catalogTransaction(db,source,retiringContext.epoch,async()=>{}),CatalogContextChanged);
  await assert.rejects(prepareArtist(db,source,retired.remote_artist_id,'policy-v1'),CatalogContextChanged);
  await assert.rejects(db.query('TRUNCATE catalog_tracks'),/TRUNCATE bypasses/);
  pass('catalog retirement fences existing work; unsupported truncation cannot silently bypass revisions');

  const bothEntered=gate(),bothRelease=gate();let enteredCount=0;
  const secondConfiguration={...configure(),provider:'local-b'};
  const secondRevision=await repo.configureProvider(secondConfiguration,null);
  const parallel=new EnrichmentCoordinator(db,async(_source,provider)=>({id:provider,capabilities:['biography'],observe:async()=>{
    if(++enteredCount===2)bothEntered.resolve();await bothRelease.promise;
    const value=found();value.result.provenance.provider=provider;return [value];
  }}),{revision:'policy-v1',providerOrder:['local-a','local-b']},event=>events.push(event));
  await forceDue();await parallel.enqueue(source,id,'local-b');
  const eventsBefore=events.length;
  const simultaneous=[parallel.runNext('parallel-a'),parallel.runNext('parallel-b')];
  await bothEntered.promise;bothRelease.resolve();await Promise.all(simultaneous);
  const parallelEvents=events.slice(eventsBefore);
  assert.deepEqual(parallelEvents.map(e=>e.outcome),['started','started','completed','completed']);
  for(const start of parallelEvents.slice(0,2)){
    const end=parallelEvents.find(e=>e.outcome==='completed'&&e.jobId===start.jobId&&e.attempt===start.attempt);
    assert.equal(end.provider,start.provider);assert.equal(end.artistName,start.artistName);
    assert.equal(start.artistName,context.context.name);assert.equal(end.artistId,id);assert.equal(end.sourceId,source);
  }
  assert.equal((await parallel.biography(source,id)).provenance.provider,'local-a');
  await repo.configureProvider({...secondConfiguration,fetchEnabled:false},secondRevision);
  pass('concurrent providers complete without deadlock and publish one deterministic selection');

  const enqueued=await coordinator.enqueueDue();assert.ok(enqueued>0);
  const duplicate=(await db.query("SELECT payload,count(*) FROM background_jobs WHERE kind='metadata_enrichment' GROUP BY payload HAVING count(*)>1")).rows;
  assert.deepEqual(duplicate,[]);
  assert.equal(await coordinator.enqueueDue(),0);
  assert.equal(Number((await db.query("SELECT count(*) AS n FROM background_jobs WHERE kind<>'metadata_enrichment'")).rows[0].n),0);
  pass('due sweep is idempotent, uses preferred identities and remains isolated from legacy job kinds');
  const blockedJob=await jobs.claim('blocked-worker');assert.ok(blockedJob);
  const locked=gate(),unlock=gate();
  const blocker=db.transaction(async tx=>{
    await tx.query('SELECT id FROM background_jobs WHERE id=$1 FOR UPDATE',[blockedJob.id]);
    locked.resolve();await unlock.promise;
  });
  await locked.promise;
  const blockedAt=performance.now();
  try {
    await assert.rejects(jobs.finish(blockedJob,null,null),error=>error.code==='55P03');
    assert.ok(performance.now()-blockedAt<4500,'job write must use its own 2s lock limit, not the test 5s setting');
  } finally {unlock.resolve();await blocker;}
  assert.equal((await db.query('SELECT status FROM background_jobs WHERE id=$1',[blockedJob.id])).rows[0].status,'running');
  await jobs.finish(blockedJob,null,null);
  assert.equal((await db.query('SELECT status FROM background_jobs WHERE id=$1',[blockedJob.id])).rows[0].status,'completed');
  pass('blocked job writes time out without partial changes and recover after the lock is released');
  // Provider lanes cannot consume each other's jobs, even when the first stalls.
  await db.query("DELETE FROM background_jobs WHERE kind='metadata_enrichment'");
  await repo.configureProvider({...secondConfiguration,fetchEnabled:true},String(BigInt(secondRevision)+1n));
  await jobs.enqueue(source,id,'local-a');await jobs.enqueue(source,id,'local-b');
  const heldLane=await jobs.claim('identity-lane',60000,['local-a']);assert.equal(heldLane.provider,'local-a');
  assert.equal(await jobs.claim('same-lane',60000,['local-a']),null);
  const independent=await jobs.claim('photo-lane',60000,['local-b']);assert.equal(independent.provider,'local-b');
  await jobs.finish(independent,null,null);await jobs.finish(heldLane,Date.now()+60000,'provider_temporarily_unavailable');
  await jobs.enqueue(source,id,'local-b');
  assert.equal(await jobs.claim('backoff-lane',60000,['local-a']),null);
  const photoAgain=await jobs.claim('photo-again',60000,['local-b']);assert.ok(photoAgain);await jobs.finish(photoAgain,null,null);
  pass('provider lanes progress independently of a running lease or retry backoff in another lane');
  await db.query("UPDATE background_jobs SET status='pending',available_at=clock_timestamp()-interval '1 hour',priority=5 WHERE payload->>'provider'='local-b'");
  await db.query("UPDATE background_jobs SET status='pending',available_at=clock_timestamp()-interval '1 second',priority=6 WHERE payload->>'provider'='local-a'");
  const oldest=await jobs.claim('fair-order');assert.equal(oldest.provider,'local-b');await jobs.finish(oldest,null,null);
  pass('old eligible content is not starved by newer higher-priority identities');
  console.log(JSON.stringify({checks,providerCalls:calls,realTrackTimestampTouchMs:Math.round(touchMs),initialRealArtist:a.name,
    catalogTables:tables.length,networkCalls:0}));
} finally {await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
