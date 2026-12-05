import {testEnrichmentRefresh} from './test-enrichment-refresh.mjs';
// Real catalog snapshot and archived provider responses, disposable schema only.
// Controlled provider policies/faults test mechanics, not licensing or coverage.
import assert from 'node:assert/strict';
import {testCanonicalCards} from './test-canonical-cards.mjs';
import {testRecordingIdentities} from './test-recording-identities.mjs';
import {testPopularSongSelection} from './test-popular-song-selection.mjs';
import {readFileSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist,CatalogContextChanged} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {PopularRepository} from '../apps/api/dist/metadata/enrichment/popular-repository.js';
import {resolveCatalogRanking} from '../apps/api/dist/metadata/enrichment/popular-resolution.js';
import {ListenBrainzMetadataProvider} from '../apps/api/dist/metadata/enrichment/listenbrainz-provider.js';
import {OpenSubsonicMetadataProvider} from '../apps/api/dist/metadata/enrichment/opensubsonic-provider.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';

const fixture=JSON.parse(readFileSync(process.env.HIRMOS_POPULAR_FIXTURE,'utf8'));
assert.ok(fixture.decisions.length>1);assert.equal(fixture.decisions.length,fixture.expected.pilotArtists);
assert.equal(fixture.sourceResponses.length,fixture.expected.sourceCases);
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema=`hirmos_popular_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href),repo=new EnrichmentRepository(db),popular=new PopularRepository(db),identities=new ArtistIdentityRepository(db);
const key=enrichmentContextKey(['en'],'US'),policy='policy-v1';
let checks=0;const pass=text=>{checks++;console.log(`PASS ${text}`);};
const request=p=>({artist:p.context,capabilities:['popular'],languages:['es','en'],region:'US',providerRevision:'replay-v1',deadlineAt:Date.now()+10000});
const snapshot=async tables=>Object.fromEntries(await Promise.all(tables.map(async table=>[table,
  createHash('sha256').update(JSON.stringify((await db.query(`SELECT row_to_json(t) value FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows)).digest('hex')])));
const gate=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const projection=async p=>(await db.query('SELECT remote_track_id FROM artist_top_songs_items WHERE source_id=$1 AND remote_artist_id=$2 ORDER BY rank',[p.sourceId,p.artistId])).rows.map(t=>t.remote_track_id);
const provenance=provider=>({provider,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['lab-local'],
  evidence:['controlled-test-policy-on-real-catalog']},attribution:[],persistence:'allowed'});
const configure=(source,provider,expected=null,extra={})=>repo.configureProvider({sourceId:source,provider,configurationRevision:'v1',
  capabilities:['popular'],fetchEnabled:true,allowedOrigins:['lab-local'],...extra},expected);
const record=async(p,provider,result)=>{
  const attempt=await repo.begin(p,provider,'popular',key,p.revision,60000,true);assert.equal(attempt.status,'started');
  try {assert.equal(await repo.complete(attempt.ticket,{capability:'popular',result},168),'applied');}
  catch(error){await repo.abandon(attempt.ticket);throw error;}
};
try {
  const tables=['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members',
    'catalog_sync_runs','background_jobs','artist_top_songs_state','artist_top_songs_items'];
  for(const table of tables){await db.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);
    await db.query(`INSERT INTO ${schema}.${table} OVERRIDING SYSTEM VALUE SELECT * FROM public.${table}`);}
  for(const migration of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql','0030_metadata_popular_publication.sql','0032_metadata_recording_identities.sql','0033_metadata_song_selection.sql','0034_metadata_edition_duration.sql'])
    await db.transaction(tx=>tx.query(readFileSync(new URL(`../database/migrations/${migration}`,import.meta.url),'utf8')));
  await testCanonicalCards({db,fixture,pass});
  const untouched=['artist_top_songs_state','artist_top_songs_items','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members'];
  const before=await snapshot(untouched);
  assert.equal(Number((await db.query('SELECT count(*) n FROM catalog_tracks WHERE musicbrainz_recording_id IS NOT NULL')).rows[0].n),0);
  const artists=(await db.query('SELECT source_id,remote_artist_id FROM catalog_artists WHERE missing_since IS NULL')).rows;
  let legacyRead=0;
  for(const a of artists){
    const p=await prepareArtist(db,a.source_id,a.remote_artist_id,policy),old=await popular.read(p),ids=await projection(p);
    const active=(await db.query(`SELECT i.remote_track_id FROM artist_top_songs_items i JOIN catalog_tracks t USING(source_id,remote_track_id)
      WHERE i.source_id=$1 AND i.remote_artist_id=$2 AND t.missing_since IS NULL ORDER BY i.rank`,[p.sourceId,p.artistId])).rows.map(t=>t.remote_track_id);
    if(active.length){assert.equal(old.kind,'legacy');assert.deepEqual(old.selection.value.trackIds,active);
      assert.equal(old.selection.provenance.observedAt,null);legacyRead++;}
    else assert.equal(old,null);
    assert.ok(ids.length<=50);
  }
  pass('all active artists preserve historical local IDs and dates without fabricated renewal');

  const sourceReplay={cases:0,positive:0,resolvable:0,needsReview:0,matched:0,reasons:{}};
  for(const item of fixture.sourceResponses){
    const p=await prepareArtist(db,item.sourceId,item.preferredId,policy);
    const provider=new OpenSubsonicMetadataProvider(item.sourceId,{getArtist:async id=>{assert.equal(id,item.preferredId);return item.detail;}});
    const observation=(await provider.observe(request(p)))[0];sourceReplay.cases++;
    if(observation.result.status!=='found')continue;
    assert.equal(observation.result.provenance.persistence,'review_required');sourceReplay.positive++;
    const r=await resolveCatalogRanking(db,p.context,observation.result.value);
    if(r.requiresReview)sourceReplay.needsReview++;else sourceReplay.resolvable++;
    sourceReplay.matched+=r.trackIds.length;
    for(const m of r.matches)sourceReplay.reasons[m.reason]=(sourceReplay.reasons[m.reason]??0)+1;
  }
  assert.equal(sourceReplay.cases,fixture.expected.sourceCases);assert.ok(sourceReplay.needsReview>0);
  pass('archived source responses checked against actual IDs and artist credits; collaboration is not artist equivalence');

  const external=[];
  for(const d of fixture.decisions){
    let p=await prepareArtist(db,d.sourceId,d.preferredId,policy);
    await identities.review({requestId:randomUUID(),sourceId:d.sourceId,requestedId:d.preferredId,selectionRevision:policy,
      expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,
      reference:d.externalArtist,action:'confirm',reviewer:fixture.reviewer,reason:d.reason,evidence:d.evidence});
    p=await prepareArtist(db,d.sourceId,d.preferredId,policy);
    const provider=new ListenBrainzMetadataProvider(()=>'offline-replay-token',async()=>Response.json(d.ranking));
    const observation=(await provider.observe(request(p)))[0];assert.equal(observation.result.status,'found');
    const r=await resolveCatalogRanking(db,p.context,observation.result.value);
    assert.equal(r.trackIds.length,0);assert.equal(r.requiresReview,true);
    external.push({artist:p.context.name,rows:r.matches.length,observedRows:r.matches.length+(observation.result.value.normalization?.repeatedReferences??[]).reduce((n,g)=>n+g.observations.length-1,0),candidates:r.matches.filter(m=>m.candidateIds.length).length,
      versionUnconfirmed:r.matches.filter(m=>m.reason==='version_evidence_required').length});
  }
  assert.equal(external.reduce((s,e)=>s+e.observedRows,0),fixture.expected.externalRows);assert.deepEqual(await snapshot(untouched),before);
  pass('real external recordings never become local matches from title/duration alone; all historical rows preserved');

  if(process.env.HIRMOS_RECORDING_ONLY==='1'){await testRecordingIdentities({db,fixture,policy,key,pass});process.exitCode=0;}else{
  const united=fixture.decisions.find(d=>d.memberIds.length>1),source=united.sourceId;
  let p=await prepareArtist(db,source,united.preferredId,policy);
  const tracks=(await db.query(`SELECT remote_track_id id,remote_artist_id artist_id,title,album_name,duration_ms FROM catalog_tracks
    WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) AND missing_since IS NULL ORDER BY remote_track_id`,[source,p.context.memberIds])).rows;
  const secondary=tracks.find(t=>t.artist_id!==p.artistId);assert.ok(secondary);
  const rankedTracks=[secondary,...tracks.filter(t=>t.id!==secondary.id)].slice(0,50);
  const ranking=(rows=rankedTracks,scope={})=>({context:{metric:'source-order',unit:null,population:'source',period:null,region:null,limit:50,hasMore:false,...scope},
    entries:rows.map((t,i)=>({position:i+1,value:null,issues:[],recording:{reference:{kind:'local',value:{sourceId:source,kind:'track',id:t.id}},
      title:t.title,durationMs:t.duration_ms,album:t.album_name,credits:[{name:null,reference:{sourceId:source,kind:'artist',id:t.artist_id}}],
      version:{status:'unverified',description:null}}}))});
  const found=(provider='local-a',value=ranking())=>({status:'found',value,provenance:provenance(provider)});
  let aRevision=await configure(source,'local-a');await configure(source,'local-b');
  const legacy=await popular.read(p);
  await record(p,'local-a',found());assert.equal(await popular.publish(p,key,['local-a']),'published');
  assert.deepEqual(await projection(p),rankedTracks.map(t=>t.id));
  let first=await popular.read(p);assert.equal(first.kind,'selected');assert.equal(first.selection.value.trackIds[0],secondary.id);
  const alias=await prepareArtist(db,source,united.memberIds.find(id=>id!==p.artistId),policy);
  assert.deepEqual(await popular.read(alias),first);
  const backup=(await db.query("SELECT previous FROM metadata_enrichment_selections WHERE source_id=$1 AND remote_artist_id=$2 AND capability='popular'",[source,p.artistId])).rows[0].previous;
  assert.deepEqual(backup,legacy.selection);
  pass('publication uses both confirmed members; IDs, positions, provenance and the real legacy backup commit together');

  const outside=tracks.filter(t=>!rankedTracks.some(x=>x.id===t.id)).slice(0,2);assert.equal(outside.length,2);
  const promoted=ranking([outside[0],...rankedTracks,outside[1]]);promoted.entries.at(-1).issues=['artist_credit_unconfirmed'];
  await record(p,'local-a',found('local-a',promoted));assert.equal(await popular.publish(p,key,['local-a']),'published');
  assert.deepEqual(await projection(p),[outside[0],...rankedTracks].slice(0,50).map(t=>t.id));
  await record(p,'local-a',found());assert.equal(await popular.publish(p,key,['local-a']),'published');first=await popular.read(p);
  pass('partial publication allows proven rank movement beyond the 50-song display cap without requiring unresolved entries');

  const initialState=await snapshot(['artist_top_songs_state','artist_top_songs_items','metadata_enrichment_selections']);
  for(const result of [{status:'empty',provenance:provenance('local-a')},{status:'failed',reason:'temporary',retryAt:null}]){
    await record(p,'local-a',result);assert.equal(await popular.publish(p,key,['local-a']),'retained');
    assert.deepEqual(await popular.read(p),first);
  }
  assert.deepEqual(await snapshot(['artist_top_songs_state','artist_top_songs_items','metadata_enrichment_selections']),initialState);
  aRevision=await configure(source,'local-a',aRevision,{fetchEnabled:false});assert.deepEqual(await popular.read(p),first);
  aRevision=await configure(source,'local-a',aRevision);
  await record(p,'local-a',found());aRevision=await configure(source,'local-a',aRevision,{allowedOrigins:[]});
  assert.equal(await popular.publish(p,key,['local-a']),'retained');assert.deepEqual(await popular.read(p),first);
  aRevision=await configure(source,'local-a',aRevision);
  pass('empty/error/disabled fetch/origin policy changes preserve previous popularity and its success date');

  await record(p,'local-a',found());
  await db.query("UPDATE metadata_enrichment_evidence SET positive_expires_at=clock_timestamp()-interval '1 second' WHERE provider='local-a'");
  assert.equal(await popular.publish(p,key,['local-a']),'retained');assert.deepEqual(await popular.read(p),first);
  const unavailable=ranking();unavailable.entries=unavailable.entries.map(e=>({...e,recording:{...e.recording,
    reference:{kind:'local',value:{sourceId:source,kind:'track',id:`absent-${e.position}`}}}}));
  await record(p,'local-a',found('local-a',unavailable));
  assert.equal(await popular.publish(p,key,['local-a']),'retained');assert.deepEqual(await popular.read(p),first);
  pass('expired evidence and nonempty rankings with no available local IDs cannot renew or clear the selection');

  for(const modify of [r=>{r.entries[0].issues=['artist_credit_unconfirmed'];},
    r=>{r.entries[1].recording=structuredClone(r.entries[0].recording);}]){
    const r=ranking();modify(r);await record(p,'local-a',found('local-a',r));
    assert.equal(await popular.publish(p,key,['local-a']),'needs_review');assert.deepEqual(await popular.read(p),first);
  }
  const foreign=ranking();foreign.entries[0].recording.reference.value.sourceId=randomUUID();
  await assert.rejects(record(p,'local-a',found('local-a',foreign)),/another source/);
  assert.equal(await popular.publish(p,key,['local-a']),'retained');assert.deepEqual(await popular.read(p),first);
  pass('unconfirmed credit, cross-source IDs and duplicates cannot overwrite a usable ranking');

  const tiny=ranking(rankedTracks.slice(0,1));
  await record(p,'local-a',found('local-a',tiny));assert.equal(await popular.publish(p,key,['local-a']),'suspect');
  assert.equal(await popular.publish(p,key,['local-a']),'already_observed');assert.deepEqual(await popular.read(p),first);
  await record(p,'local-b',found('local-b',tiny));assert.equal(await popular.publish(p,key,['local-b']),'suspect');
  await record(p,'local-a',found('local-a',tiny));assert.equal(await popular.publish(p,key,['local-a']),'suspect');
  const region=ranking(rankedTracks.slice(0,1),{region:'US'});
  await record(p,'local-a',found('local-a',region));assert.equal(await popular.publish(p,key,['local-a']),'suspect');
  const stale=p;
  await db.query('UPDATE catalog_tracks SET title=title||$3 WHERE source_id=$1 AND remote_track_id=$2',[source,rankedTracks.at(-1).id,' ']);
  await assert.rejects(popular.publish(stale,key,['local-a']),CatalogContextChanged);
  p=await prepareArtist(db,source,united.preferredId,policy);
  await record(p,'local-a',found('local-a',region));assert.equal(await popular.publish(p,key,['local-a']),'suspect');
  await record(p,'local-a',found('local-a',region));assert.equal(await popular.publish(p,key,['local-a']),'published');
  assert.equal((await projection(p)).length,1);
  pass('a reduction below 25% requires distinct agreeing observations with the same provider, scope and catalog');

  const small=await popular.read(p);
  assert.equal(await popular.restore(p,first.revision),false);
  assert.equal(await popular.restore(p,small.revision),true);assert.equal((await projection(p)).length,49); // Changed title invalidates that stored proof.
  await record(p,'local-a',found('local-a',region));assert.equal(await popular.publish(p,key,['local-a']),'paused');
  const restored=await new PopularRepository(db).read(p);assert.deepEqual(restored.selection.value.trackIds,first.selection.value.trackIds.filter(id=>id!==rankedTracks.at(-1).id));
  await db.query('UPDATE catalog_tracks SET missing_since=clock_timestamp() WHERE source_id=$1 AND remote_track_id=$2',[source,secondary.id]);
  p=await prepareArtist(db,source,united.preferredId,policy);
  assert.equal(await popular.restore(p,restored.revision),false);
  await db.query('UPDATE catalog_tracks SET missing_since=NULL WHERE source_id=$1 AND remote_track_id=$2',[source,secondary.id]);
  p=await prepareArtist(db,source,united.preferredId,policy);
  await db.query("UPDATE metadata_enrichment_selections SET previous_until=clock_timestamp()-interval '1 second' WHERE capability='popular'");
  assert.equal(await popular.restore(p,restored.revision),false);
  assert.equal(await popular.resume(p,restored.revision),true);
  pass('revision-guarded reversion survives restart/refresh; expired or wholly unavailable backups cannot restore');

  // Real local rows reordered to exercise a replacement, without fabricating audio/catalog.
  const replacement=ranking([...rankedTracks].reverse());await record(p,'local-a',found('local-a',replacement));
  const saved=await snapshot(['artist_top_songs_items','artist_top_songs_state','metadata_enrichment_selections']);
  const faulty=new PopularRepository({...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const result=await tx.query(sql,args);if(sql.includes('DELETE FROM artist_top_songs_items'))throw Error('injected-after-delete');return result;
  }}))});
  await assert.rejects(faulty.publish(p,key,['local-a']),/injected-after-delete/);
  assert.deepEqual(await snapshot(['artist_top_songs_items','artist_top_songs_state','metadata_enrichment_selections']),saved);
  pass('failure after replacing the selection and deleting the projection rolls everything back');

  const reached=gate(),release=gate();
  const delayed=new PopularRepository({...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const result=await tx.query(sql,args);if(sql.includes('DELETE FROM artist_top_songs_items')){reached.resolve();await release.promise;}return result;
  }}))});
  const publishing=delayed.publish(p,key,['local-a']);await reached.promise;
  assert.equal((await projection(p)).length,49);release.resolve();assert.equal(await publishing,'published');
  assert.deepEqual(await projection(p),[...rankedTracks].reverse().map(t=>t.id));
  const parallel=await Promise.all([popular.publish(p,key,['local-a']),popular.publish(p,key,['local-a'])]);
  assert.deepEqual(parallel,['already_observed','already_observed']);
  pass('concurrent readers see complete old/new projections; repeated publishers do not publish the same observation again');

  await db.query('UPDATE catalog_tracks SET missing_since=clock_timestamp() WHERE source_id=$1 AND remote_track_id=$2',[source,secondary.id]);
  p=await prepareArtist(db,source,united.preferredId,policy);
  const filtered=await popular.read(p);assert.equal(filtered.selection.value.trackIds.length,49);
  assert.equal(filtered.selection.value.entries.find(e=>e.trackId===secondary.id),undefined);
  assert.equal(filtered.selection.value.entries[0].position,1);
  await db.query('UPDATE catalog_tracks SET missing_since=NULL WHERE source_id=$1 AND remote_track_id=$2',[source,secondary.id]);
  p=await prepareArtist(db,source,united.preferredId,policy);
  pass('catalog retirement hides unavailable tracks without deleting evidence or renumbering upstream positions');

  const foreignArtist=artists.find(a=>!p.context.memberIds.includes(a.remote_artist_id)).remote_artist_id;
  await db.query('UPDATE catalog_tracks SET remote_artist_id=$3 WHERE source_id=$1 AND remote_track_id=$2',[source,secondary.id,foreignArtist]);
  p=await prepareArtist(db,source,united.preferredId,policy);
  assert.equal((await popular.read(p)).selection.value.trackIds.includes(secondary.id),false);
  await db.query('UPDATE catalog_tracks SET remote_artist_id=$3 WHERE source_id=$1 AND remote_track_id=$2',[source,secondary.id,secondary.artist_id]);
  p=await prepareArtist(db,source,united.preferredId,policy);
  assert.equal((await popular.read(p)).selection.value.trackIds.includes(secondary.id),true);
  pass('a changed track credit cannot silently remain certified as belonging to the old artist');

  await configure(source,'local-coordinated');
  const events=[];
  const coordinator=new EnrichmentCoordinator(db,async()=>({id:'local-coordinated',capabilities:['popular'],
    observe:async()=>[{capability:'popular',result:found('local-coordinated',ranking())}]}),
  {revision:policy,providerOrder:['local-coordinated'],popularProviderOrder:['local-coordinated']},e=>events.push(e));
  await coordinator.enqueue(source,p.artistId,'local-coordinated');assert.equal(await coordinator.runNext('popular-test'),true);
  assert.equal(events.at(-1).outcome,'completed');assert.equal(events.at(-1).popular,'published');
  assert.deepEqual((await coordinator.popular(source,p.artistId)).selection.value.trackIds,rankedTracks.map(t=>t.id));
  const complete=(await db.query("SELECT status FROM background_jobs WHERE kind='metadata_enrichment' AND payload->>'provider'='local-coordinated'")).rows;
  assert.ok(complete.every(r=>r.status==='completed'));
  pass('the opt-in coordinator commits evidence, popular selection, projection and job completion together');

  await configure(source,'local-failing');
  const atomicBefore=await snapshot(['artist_top_songs_items','artist_top_songs_state','metadata_enrichment_selections']);
  const failingDb={...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const result=await tx.query(sql,args);if(sql.includes('DELETE FROM artist_top_songs_items'))throw Error('injected-coordinator');return result;
  }}))};
  const failedEvents=[];
  const failingCoordinator=new EnrichmentCoordinator(failingDb,async()=>({id:'local-failing',capabilities:['popular'],
    observe:async()=>[{capability:'popular',result:found('local-failing',replacement)}]}),
  {revision:policy,providerOrder:['local-failing'],popularProviderOrder:['local-failing']},e=>failedEvents.push(e));
  await failingCoordinator.enqueue(source,p.artistId,'local-failing');await failingCoordinator.runNext('popular-failing');
  assert.equal(failedEvents.at(-1).outcome,'enrichment_failed');
  assert.deepEqual(await snapshot(['artist_top_songs_items','artist_top_songs_state','metadata_enrichment_selections']),atomicBefore);
  const failedEvidence=(await db.query("SELECT positive,last_success_at FROM metadata_enrichment_evidence WHERE provider='local-failing'")).rows[0];
  assert.equal(failedEvidence.positive,null);assert.equal(failedEvidence.last_success_at,null);
  pass('a coordinator publication failure rolls back fresh evidence too and leaves the job recoverable');

  await db.query('UPDATE catalog_artists SET name=name||$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId,' ']);
  p=await prepareArtist(db,source,united.preferredId,policy);
  assert.equal(await popular.read(p),null);
  assert.equal(await popular.restore(p,(await db.query("SELECT revision::text FROM metadata_enrichment_selections WHERE capability='popular'")).rows[0].revision),false);
  pass('changed artist identity cannot serve or restore an old selection by passing through the legacy projection');
  await testRecordingIdentities({db,fixture,policy,key,pass});
  await testPopularSongSelection({db,fixture,policy,key,pass});
  await testEnrichmentRefresh({db,fixture,policy,key,pass});
  console.log(JSON.stringify({checks,activeArtists:artists.length,legacyRead,sourceReplay,external,networkCalls:0,
    realExternalPublications:0,controlledPublicationsOnly:true,productionTouched:false}));}
}finally{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
