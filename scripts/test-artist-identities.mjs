// Real reviewed pilot, isolated schema, replayed responses; no external traffic.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {CatalogRepository} from '../apps/api/dist/activity/catalog-repository.js';
import {ArtistIdentityRepository,ArtistIdentityConflict} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {prepareArtist,catalogTransaction,CatalogContextChanged} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {confirmedArtistId} from '../apps/api/dist/metadata/enrichment/contracts.js';
import {ListenBrainzMetadataProvider} from '../apps/api/dist/metadata/enrichment/listenbrainz-provider.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';

const fixture=JSON.parse(readFileSync(process.env.HIRMOS_IDENTITY_FIXTURE,'utf8'));
assert.equal(fixture.decisions.length,8);assert.equal(fixture.localRecordingMappingsApproved,0);
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema=`hirmos_identities_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href),identities=new ArtistIdentityRepository(db),catalog=new CatalogRepository(db),repo=new EnrichmentRepository(db);
let checks=0,replayedRows=0;const pass=text=>{checks++;console.log(`PASS ${text}`);};
const tables=['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members','catalog_sync_runs','background_jobs'];
const gate=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
try {
  for(const table of tables){await db.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);await db.query(`INSERT INTO ${schema}.${table} OVERRIDING SYSTEM VALUE SELECT * FROM public.${table}`);}
  for(const name of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql'])
    await db.transaction(tx=>tx.query(readFileSync(new URL(`../database/migrations/${name}`,import.meta.url),'utf8')));
  const baseline=async()=>Object.fromEntries(await Promise.all(['catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members']
    .map(async table=>[table,createHash('sha256').update(JSON.stringify((await db.query(`SELECT row_to_json(t) value FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows)).digest('hex')])));
  const before=await baseline();
  const inputs=new Map();
  const prepare=d=>prepareArtist(db,d.sourceId,d.preferredId,'policy-v1');
  const united=fixture.decisions.find(d=>d.memberIds.length>1),key=enrichmentContextKey(['es','en'],'US');
  await repo.configureProvider({sourceId:united.sourceId,provider:'local-a',configurationRevision:'v1',capabilities:['biography'],fetchEnabled:true,allowedOrigins:['lab-local']},null);
  const plain=await prepare(united),legacy=await repo.legacyBiography(plain);
  const initialTicket=(await repo.begin(plain,'local-a','biography',key,plain.revision,60000)).ticket;
  await repo.complete(initialTicket,{capability:'biography',result:{status:'found',value:legacy.value,provenance:{provider:'local-a',observedAt:new Date().toISOString(),
    origin:{certainty:'declared',providers:['lab-local'],evidence:['controlled-policy-for-real-text']},attribution:[],persistence:'allowed'}}},24);
  await repo.publishBiography(plain,plain.revision,key,['local-a']);
  const biographyBefore=await repo.biography(plain),successBefore=(await repo.evidence(plain,'biography',key))[0].last_success_at;
  const makeInput=async(d,extra={})=>{
    const p=await prepare(d),links=await identities.links(d.sourceId,d.preferredId,'policy-v1');
    return {requestId:randomUUID(),sourceId:d.sourceId,requestedId:d.preferredId,selectionRevision:'policy-v1',
      expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,
      expectedLinkRevision:links.find(l=>l.namespace===d.externalArtist.namespace)?.revision??null,
      reference:d.externalArtist,action:'confirm',reviewer:fixture.reviewer,reason:d.reason,evidence:d.evidence,...extra};
  };
  for(const d of fixture.decisions){
    const p=await prepare(d);assert.equal(confirmedArtistId(p.context,'musicbrainz'),null);
    assert.deepEqual([...p.context.memberIds].sort(),[...d.memberIds].sort());
    const input=await makeInput(d);inputs.set(d.preferredId,input);
    const result=await identities.review(input);assert.equal(result.status,'applied');
    assert.equal((await identities.review(input)).status,'replayed');
    const confirmed=await prepare(d);assert.equal(confirmedArtistId(confirmed.context,'musicbrainz'),d.externalArtist.id);
    const provider=new ListenBrainzMetadataProvider(()=>'offline-replay-token',async target=>{
      assert.ok(target.pathname.endsWith(d.externalArtist.id));return Response.json(d.ranking);
    });
    const [response]=await provider.observe({artist:confirmed.context,capabilities:['popular'],languages:['es','en'],region:'US',
      providerRevision:'replay-v1',deadlineAt:Date.now()+10000});
    assert.equal(response.result.status,'found');assert.equal(response.result.provenance.persistence,'review_required');
    assert.equal(response.result.value.context.region,null);
    assert.deepEqual(response.result.value.entries.map(e=>e.value),d.ranking.map(r=>r.total_listen_count));
    assert.ok(response.result.value.entries.every(e=>e.recording.version.status==='unverified'));
    replayedRows+=response.result.value.entries.length;
  }
  assert.deepEqual(await baseline(),before);
  assert.deepEqual(await repo.biography(plain),biographyBefore);
  assert.deepEqual((await repo.evidence(plain,'biography',key))[0].last_success_at,successBefore);
  pass('eight reviewed real identities persist with evidence; adapter replay preserves rankings without approving recording versions');
  pass('first confirmed external link preserves the existing biography, attribution and success date');

  await repo.configureProvider({sourceId:united.sourceId,provider:'listenbrainz',configurationRevision:'replay-v1',capabilities:['popular'],fetchEnabled:true,allowedOrigins:[]},null);
  const coordinated=new EnrichmentCoordinator(db,async()=>new ListenBrainzMetadataProvider(()=>'offline-replay-token',async target=>{
    const match=fixture.decisions.find(d=>target.pathname.endsWith(d.externalArtist.id));assert.ok(match);return Response.json(match.ranking);
  }),{revision:'policy-v1',providerOrder:['listenbrainz','local-a']});
  for(const d of fixture.decisions)await coordinated.enqueue(d.sourceId,d.preferredId,'listenbrainz');
  for(const d of fixture.decisions)assert.equal(await coordinated.runNext('identity-replay'),true);
  const rankings=(await db.query("SELECT positive,last_outcome FROM metadata_enrichment_evidence WHERE capability='popular'")).rows;
  assert.equal(rankings.length,8);assert.ok(rankings.every(r=>r.positive===null&&r.last_outcome==='policy_blocked'));
  assert.deepEqual(await repo.biography(plain),biographyBefore);
  pass('the real coordinator consumes reviewed links but does not persist or publish rankings before origin policy permits it');

  const d=fixture.decisions.find(d=>d.memberIds.length>1);assert.ok(d);
  const source=d.sourceId,id=d.preferredId,alias=d.memberIds.find(x=>x!==id);
  assert.deepEqual((await prepare(d)).context.confirmedIdentities,(await prepareArtist(db,source,alias,'policy-v1')).context.confirmedIdentities);
  const library=await catalog.artistLibrary(source,d.memberIds);
  assert.equal(library.songCount,d.expectedLibrary.songCount);assert.equal(library.albums.length,d.expectedLibrary.albumCount);
  pass('both entries of the confirmed local union use one external link and retain the complete real library');
  const linkBefore=(await identities.links(source,id,'policy-v1'))[0];
  await assert.rejects(db.query(`UPDATE metadata_artist_identity_links SET external_id=$3
    WHERE source_id=$1 AND remote_artist_id=$2 AND namespace='musicbrainz'`,[source,id,randomUUID()]),error=>error.code==='23503');
  assert.deepEqual((await identities.links(source,id,'policy-v1'))[0],linkBefore);
  pass('database constraints prevent a link from pointing at an external ID not covered by its review');

  const row=(await db.query('SELECT * FROM catalog_artists WHERE source_id=$1 AND remote_artist_id=$2',[source,id])).rows[0];
  const revision=(await identities.links(source,id,'policy-v1'))[0].revision;
  await catalog.observeArtists(source,[{id,name:row.name,coverArtId:row.cover_art_id,albumCount:row.album_count,musicBrainzId:row.musicbrainz_artist_id,favorite:false}]);
  await db.query('UPDATE catalog_artists SET biography=biography,detail_fetched_at=detail_fetched_at WHERE source_id=$1 AND remote_artist_id=$2',[source,id]);
  await db.query(`INSERT INTO canonical_artist_members SELECT * FROM canonical_artist_members WHERE source_id=$1
    ON CONFLICT (source_id,remote_artist_id) DO UPDATE SET linked_by=EXCLUDED.linked_by`,[source]);
  assert.equal((await identities.links(source,id,'policy-v1'))[0].revision,revision);
  assert.equal(confirmedArtistId((await prepare(d)).context,'musicbrainz'),d.externalArtist.id);
  pass('real catalog upserts, unchanged membership and biography refreshes do not invalidate reviewed links');

  const oldInput=inputs.get(id);
  await assert.rejects(identities.review({...oldInput,reason:'different payload with the same request ID'}),ArtistIdentityConflict);
  const stale=await makeInput(d);
  await db.query('UPDATE catalog_tracks SET title=title||$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,id,' ']);
  await assert.rejects(identities.review(stale),ArtistIdentityConflict);
  assert.equal(confirmedArtistId((await prepare(d)).context,'musicbrainz'),d.externalArtist.id);
  pass('changed catalog or reused request with a different payload cannot confirm stale evidence');

  const conflicting=fixture.decisions.find(x=>x.preferredId!==id);
  await assert.rejects(identities.review(await makeInput(conflicting,{reference:d.externalArtist})),ArtistIdentityConflict);
  assert.equal(confirmedArtistId((await prepare(conflicting)).context,'musicbrainz'),conflicting.externalArtist.id);
  const foreignTrack=(await db.query('SELECT remote_track_id FROM catalog_tracks WHERE source_id=$1 AND remote_artist_id<>ALL($2::text[]) AND missing_since IS NULL LIMIT 1',[source,d.memberIds])).rows[0];
  await assert.rejects(identities.review(await makeInput(d,{evidence:[{...d.evidence[0],localTrackIds:[foreignTrack.remote_track_id]}]})),ArtistIdentityConflict);
  pass('external ID collisions do not merge artists and evidence cannot borrow another artist’s local tracks');

  const same=await makeInput(d);const simultaneous=await Promise.allSettled([identities.review(same),identities.review({...same,requestId:randomUUID()})]);
  assert.equal(simultaneous.filter(x=>x.status==='fulfilled').length,1);
  assert.ok(simultaneous.some(x=>x.status==='rejected'&&x.reason instanceof ArtistIdentityConflict));
  assert.deepEqual(await repo.biography(plain),biographyBefore);
  assert.deepEqual((await repo.evidence(plain,'biography',key))[0].last_success_at,successBefore);
  pass('concurrent confirmations have one winner under revision control');

  const historyBefore=Number((await db.query('SELECT count(*) n FROM metadata_artist_identity_reviews')).rows[0].n);
  const valid=await makeInput(d);
  const failing=new ArtistIdentityRepository({...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const result=await tx.query(sql,args);if(sql.includes('INSERT INTO metadata_artist_identity_links'))throw Error('injected-after-link');return result;
  }}))});
  await assert.rejects(failing.review(valid),/injected-after-link/);
  assert.equal(Number((await db.query('SELECT count(*) n FROM metadata_artist_identity_reviews')).rows[0].n),historyBefore);
  assert.equal((await identities.links(source,id,'policy-v1'))[0].revision,valid.expectedLinkRevision);
  pass('failure after writing the link rolls back review history, link and catalog generation together');

  const p=await prepare(d);
  const ticket=(await repo.begin(p,'local-a','biography',key,p.revision,60000,true)).ticket;
  const revoke=await makeInput(d,{action:'revoke',evidence:[],reason:'Controlled revocation of the test link'});
  await identities.review(revoke);
  await assert.rejects(catalogTransaction(db,source,p.epoch,async()=>{}),CatalogContextChanged);
  assert.equal(await repo.complete(ticket,{capability:'biography',result:{status:'empty',provenance:{provider:'local-a',observedAt:new Date().toISOString(),
    origin:{certainty:'declared',providers:['lab-local'],evidence:['test']},attribution:[],persistence:'allowed'}}},24),'superseded');
  assert.equal((await identities.review(oldInput)).status,'replayed');
  assert.equal(confirmedArtistId((await prepare(d)).context,'musicbrainz'),null);
  assert.equal(await repo.biography(plain),null);
  let calls=0;const unlinked=new ListenBrainzMetadataProvider(()=>'offline-replay-token',async()=>{calls++;throw Error('must not fetch');});
  const response=await unlinked.observe({artist:(await prepare(d)).context,capabilities:['popular'],languages:['es','en'],region:'US',providerRevision:'v1',deadlineAt:Date.now()+1000});
  assert.equal(response[0].result.reason,'identity_required');assert.equal(calls,0);
  pass('revocation fences in-flight publication and adapter requests; replay of an old confirmation never reactivates it');

  await identities.review(await makeInput(d));
  const beforeName=await prepare(d);
  await db.query('UPDATE catalog_artists SET name=name||$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,alias,' ']);
  await db.query('UPDATE catalog_artists SET name=rtrim(name) WHERE source_id=$1 AND remote_artist_id=$2',[source,alias]);
  const afterName=await prepare(d);assert.equal(afterName.context.identityRevision,beforeName.context.identityRevision);
  assert.equal(confirmedArtistId(afterName.context,'musicbrainz'),null);
  assert.equal((await identities.links(source,id,'policy-v1'))[0].state,'needs_review');
  assert.equal(confirmedArtistId((await prepare(conflicting)).context,'musicbrainz'),conflicting.externalArtist.id);
  pass('secondary-member name changes require review even after reverting; unrelated artists keep their links');

  await identities.review(await makeInput(d));
  await db.transaction(async tx=>{
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=false WHERE source_id=$1',[source]);
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=true WHERE source_id=$1 AND remote_artist_id=$2',[source,alias]);
  });
  assert.equal(confirmedArtistId((await prepareArtist(db,source,alias,'policy-v1')).context,'musicbrainz'),null);
  await db.transaction(async tx=>{
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=false WHERE source_id=$1',[source]);
    await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=true WHERE source_id=$1 AND remote_artist_id=$2',[source,id]);
  });
  assert.equal(confirmedArtistId((await prepare(d)).context,'musicbrainz'),null);
  pass('preference changes invalidate the previous review and reverting does not resurrect it');

  await identities.review(await makeInput(d));
  const otherNamespace=await makeInput(d,{reference:{namespace:'future-catalog',kind:'artist',id:'controlled-test-reference'},expectedLinkRevision:null});
  await identities.review(otherNamespace);
  assert.equal((await prepare(d)).context.confirmedIdentities.length,2);
  assert.equal(confirmedArtistId((await prepare(d)).context,'musicbrainz'),d.externalArtist.id);
  pass('the same artist can have independent reviewed namespaces without replacing its MusicBrainz link');

  const membership=(await db.query('SELECT * FROM canonical_artist_members WHERE source_id=$1 AND remote_artist_id=$2',[source,alias])).rows[0];
  await db.query('DELETE FROM canonical_artist_members WHERE source_id=$1 AND remote_artist_id=$2',[source,alias]);
  await db.query(`INSERT INTO canonical_artist_members (canonical_artist_id,source_id,remote_artist_id,linked_by,preferred_for_navigation)
    VALUES ($1,$2,$3,$4,$5)`,[membership.canonical_artist_id,source,alias,membership.linked_by,membership.preferred_for_navigation]);
  assert.equal((await prepare(d)).context.confirmedIdentities.length,0);
  pass('removing and adding a member invalidates all external namespaces, without deleting review evidence');

  await identities.review(await makeInput(d));
  const held=gate(),release=gate();
  const activeContext=await prepare(d);
  const reader=catalogTransaction(db,source,activeContext.epoch,async()=>{held.resolve();await release.promise;});
  await held.promise;
  const pending=await makeInput(d);let finished=false;
  const write=identities.review({...pending,action:'revoke',evidence:[]}).then(()=>{finished=true;});
  await new Promise(resolve=>setTimeout(resolve,60));assert.equal(finished,false);
  release.resolve();await reader;await write;
  assert.equal(confirmedArtistId((await prepare(d)).context,'musicbrainz'),null);
  pass('identity edits and publication contexts serialize; a review cannot change midway through a protected transaction');

  await identities.review(await makeInput(d));
  await db.query('UPDATE music_sources SET enabled=false WHERE id=$1',[source]);
  await assert.rejects(identities.review(await Promise.resolve({...oldInput,requestId:randomUUID()})),CatalogContextChanged);
  await db.query('UPDATE music_sources SET enabled=true WHERE id=$1',[source]);
  assert.equal(confirmedArtistId((await prepare(d)).context,'musicbrainz'),d.externalArtist.id);
  await db.query('UPDATE music_sources SET base_url=base_url||$2 WHERE id=$1',[source,'/']);
  assert.equal((await prepare(d)).context.confirmedIdentities.length,0);
  assert.equal(confirmedArtistId((await prepare(conflicting)).context,'musicbrainz'),null);
  pass('disabled sources reject reviews; re-enabling retains links but changing source address requires new review');
  assert.equal(Number((await db.query("SELECT count(*) n FROM metadata_enrichment_selections WHERE capability='popular'")).rows[0].n),0);
  console.log(JSON.stringify({checks,pilotArtists:8,replayedRows,networkCalls:0,localRecordingMappingsApproved:0,
    rankingPublications:0,controlledBiographyPublications:1}));
}finally{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
