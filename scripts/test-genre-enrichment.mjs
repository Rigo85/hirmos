import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist,CatalogContextChanged} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {GenreRepository} from '../apps/api/dist/metadata/enrichment/genre-repository.js';
import {MusicBrainzMetadataProvider,MusicBrainzRateGate} from '../apps/api/dist/metadata/enrichment/musicbrainz-provider.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';

const fixture=JSON.parse(readFileSync(process.env.HIRMOS_RELATED_FIXTURE,'utf8'));
assert.equal(fixture.decisions.length,fixture.expected.pilotArtists);
assert.equal(fixture.genreResponses.length,fixture.expected.pilotArtists);
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema=`hirmos_genres_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href),repo=new EnrichmentRepository(db),genres=new GenreRepository(db),identities=new ArtistIdentityRepository(db);
const key=enrichmentContextKey(['en'],'US'),policy='policy-v1';
const rules=[{provider:'musicbrainz',baseWeight:20,voteWeight:3,maxWeight:80}];
const prepared=d=>prepareArtist(db,d.sourceId,d.preferredId,policy);
const snapshot=async tables=>Object.fromEntries(await Promise.all(tables.map(async t=>[t,
  createHash('sha256').update(JSON.stringify((await db.query(`SELECT row_to_json(t) value FROM ${t} t ORDER BY to_jsonb(t)::text`)).rows)).digest('hex')])));
let checks=0;const pass=t=>{checks++;console.log(`PASS ${t}`);};
const provenance=provider=>({provider,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['lab-local'],evidence:['controlled-policy']},
  attribution:[],persistence:'allowed'});
const record=async(p,provider,result)=>{const attempt=await repo.begin(p,provider,'genres',key,p.revision,60000,true);assert.equal(attempt.status,'started');
  try {assert.equal(await repo.complete(attempt.ticket,{capability:'genres',result},720),'applied');}
  catch(e){await repo.abandon(attempt.ticket);throw e;}};
const configure=(source,provider,revision=null,extra={})=>repo.configureProvider({sourceId:source,provider,configurationRevision:'v1',capabilities:['genres'],
  fetchEnabled:true,allowedOrigins:['lab-local'],...extra},revision);
try {
  const tables=['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members',
    'catalog_sync_runs','background_jobs','metadata_tag_aliases','metadata_tag_evidence','metadata_provider_cache','resolved_entity_tags'];
  for(const t of tables){await db.query(`CREATE TABLE ${schema}.${t} (LIKE public.${t} INCLUDING ALL)`);
    await db.query(`INSERT INTO ${schema}.${t} OVERRIDING SYSTEM VALUE SELECT * FROM public.${t}`);}
  for(const m of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql'])
    await db.transaction(tx=>tx.query(readFileSync(new URL(`../database/migrations/${m}`,import.meta.url),'utf8')));
  const protectedTables=['catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members',
    'metadata_tag_evidence','metadata_provider_cache','metadata_tag_aliases'];
  const before=await snapshot(protectedTables);
  const artists=(await db.query('SELECT source_id,remote_artist_id FROM catalog_artists WHERE missing_since IS NULL ORDER BY remote_artist_id')).rows;
  let historicalArtists=0,retainedArtists=0;const legacyById=new Map();
  for(const a of artists){
    const p=await prepareArtist(db,a.source_id,a.remote_artist_id,policy),read=await genres.read(p);
    if(read){assert.equal(read.kind,'legacy');historicalArtists++;legacyById.set(p.artistId,read.selection);
      assert.ok(read.selection.sources.every(s=>s.validatedAt===null&&s.provenance===null));}
  }
  assert.deepEqual(await snapshot(protectedTables),before);
  for(const a of artists){
    const p=await prepareArtist(db,a.source_id,a.remote_artist_id,policy);await genres.publish(p,key,[]);
    const read=await genres.read(p);if(legacyById.has(p.artistId)){assert.ok(read?.tags.length);retainedArtists++;}
    if(read)assert.ok(read.selection.sources.every(s=>s.validatedAt===null));
  }
  assert.equal(historicalArtists,retainedArtists);assert.deepEqual(await snapshot(protectedTables),before);
  pass('all active artists retain non-empty genre fields without fetching or recertifying historical evidence');

  const united=fixture.decisions.find(d=>d.memberIds.length>1),owner=fixture.decisions.find(d=>d.memberIds.length===1),source=owner.sourceId;
  const unitedP=await prepared(united),unionRead=await genres.read(unitedP);
  for(const member of united.memberIds)assert.deepEqual(await genres.read(await prepareArtist(db,source,member,policy)),unionRead);
  const unionAlbums=(await db.query('SELECT remote_album_id,genres FROM catalog_albums WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) AND missing_since IS NULL',
    [source,united.memberIds])).rows;
  assert.ok(unionAlbums.length);assert.ok(unionRead.selection.sources.some(s=>s.provider==='hirmos-catalog'));
  assert.ok(!unionRead.selection.sources.some(s=>s.provider==='opensubsonic'));
  for(const tag of unionRead.selection.value.tags){const providers=tag.evidence.map(e=>e.provider);assert.equal(new Set(providers).size,providers.length);}
  pass('confirmed variants share one preferred genre selection and never double-count a provider across members');

  for(const d of fixture.decisions){
    const p=await prepared(d);await identities.review({requestId:randomUUID(),sourceId:d.sourceId,requestedId:d.preferredId,selectionRevision:policy,
      expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,reference:d.externalArtist,
      action:'confirm',reviewer:fixture.reviewer,reason:d.reason,evidence:d.evidence});
  }
  let configuration=await configure(source,'musicbrainz',null,{allowedOrigins:['musicbrainz']});
  const events=[];
  const coordinator=new EnrichmentCoordinator(db,async()=>new MusicBrainzMetadataProvider(async target=>{
    const id=new URL(target).pathname.split('/').at(-1),r=fixture.genreResponses.find(r=>r.id===id);assert.ok(r);return Response.json(r.body);
  },undefined,new MusicBrainzRateGate()),{revision:policy,providerOrder:['musicbrainz'],genreRules:rules},e=>events.push(e));
  for(const d of fixture.decisions)await coordinator.enqueue(source,d.preferredId,'musicbrainz');
  for(const d of fixture.decisions)assert.equal(await coordinator.runNext('genres-replay'),true);
  assert.equal(events.filter(e=>e.outcome==='started').length,fixture.expected.pilotArtists);
  const closed=events.filter(e=>e.outcome!=='started');
  assert.equal(closed.length,fixture.expected.pilotArtists);assert.ok(closed.every(e=>e.outcome==='completed'&&e.genres==='published'));
  let genreEvidence=0;
  for(const d of fixture.decisions){
    const read=await coordinator.genres(source,d.preferredId),s=read.selection.sources.find(s=>s.provider==='musicbrainz');
    const raw=fixture.genreResponses.find(r=>r.id===d.externalArtist.id).body.genres.filter(g=>g.count>0);genreEvidence+=raw.length;
    assert.equal(s.evidence.length,raw.length);assert.equal(s.provenance.attribution[0].license,'CC-BY-NC-SA-3.0');
    assert.deepEqual(s.rule,rules[0]);assert.ok(s.validatedAt);
    const legacy=legacyById.get(d.preferredId)?.sources.find(s=>s.provider==='lastfm');
    if(legacy){assert.deepEqual(read.selection.sources.find(s=>s.provider==='lastfm'),legacy);}
    const projected=(await db.query("SELECT tag_name FROM resolved_entity_tags WHERE source_id=$1 AND remote_entity_id=$2 AND entity_type='artist' ORDER BY rank",
      [source,d.preferredId])).rows.map(r=>r.tag_name);assert.deepEqual(projected,read.tags.map(t=>t.name));
  }
  assert.deepEqual(await snapshot(protectedTables),before);
  pass('archived MusicBrainz responses publish calibrated attributed genres atomically while keeping disabled-provider history');

  let p=await prepared(owner),first=await genres.read(p);
  for(const result of [{status:'empty',provenance:{...provenance('musicbrainz'),
    origin:{certainty:'declared',providers:['musicbrainz'],evidence:['controlled-empty']}}},{status:'failed',reason:'temporary',retryAt:null}]){
    await record(p,'musicbrainz',result);assert.equal(await genres.publish(p,key,rules),'retained');assert.deepEqual(await genres.read(p),first);
  }
  configuration=await configure(source,'musicbrainz',configuration,{allowedOrigins:['musicbrainz'],fetchEnabled:false});
  assert.equal(await genres.publish(p,key,rules),'retained');assert.deepEqual(await genres.read(p),first);
  configuration=await configure(source,'musicbrainz',configuration,{allowedOrigins:['musicbrainz']});
  const positive=(await db.query("SELECT positive FROM metadata_enrichment_evidence WHERE provider='musicbrainz' AND remote_artist_id=$1",[p.artistId])).rows[0].positive;
  const refreshed={status:'found',...positive,provenance:{...positive.provenance,observedAt:new Date(Date.now()+1).toISOString()}};
  await record(p,'musicbrainz',refreshed);
  configuration=await configure(source,'musicbrainz',configuration,{allowedOrigins:[]});
  assert.equal(await genres.publish(p,key,rules),'retained');assert.deepEqual(await genres.read(p),first);
  configuration=await configure(source,'musicbrainz',configuration,{allowedOrigins:['musicbrainz']});
  await record(p,'musicbrainz',refreshed);
  await db.query("UPDATE metadata_enrichment_evidence SET positive_expires_at=clock_timestamp()-interval '1 second' WHERE provider='musicbrainz' AND remote_artist_id=$1",[p.artistId]);
  assert.equal(await genres.publish(p,key,rules),'retained');assert.deepEqual(await genres.read(p),first);
  pass('empty, failure, disabled fetch, changed eligibility and expired observations keep values, provenance and success dates');

  const backupBefore=(await db.query("SELECT previous,previous_until FROM metadata_enrichment_selections WHERE capability='genres' AND remote_artist_id=$1",[p.artistId])).rows[0];
  await record(p,'musicbrainz',refreshed);assert.equal(await genres.publish(p,key,rules),'validated');
  assert.deepEqual((await genres.read(p)).selection.value,first.selection.value);
  assert.deepEqual((await db.query("SELECT previous,previous_until FROM metadata_enrichment_selections WHERE capability='genres' AND remote_artist_id=$1",[p.artistId])).rows[0],backupBefore);
  first=await genres.read(p);
  pass('a successful same-content refresh validates its source without replacing the previous-value backup');

  let u=await prepared(united);const unionBefore=await genres.read(u);
  for(const tag of unionBefore.tags)if(tag.browsable)assert.ok(unionAlbums.some(a=>a.genres.includes(tag.reference)));
  await db.query("UPDATE catalog_albums SET genres='[]'::jsonb WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) AND missing_since IS NULL",[source,united.memberIds]);
  await assert.rejects(genres.read(u),CatalogContextChanged);u=await prepared(united);
  const withoutLocal=await genres.read(u);assert.ok(withoutLocal.tags.length);assert.ok(withoutLocal.tags.every(t=>!t.browsable&&t.reference===null));
  assert.equal(await genres.publish(u,key,rules),'retained');assert.deepEqual((await genres.read(u)).selection,unionBefore.selection);
  for(const album of unionAlbums)await db.query('UPDATE catalog_albums SET genres=$3 WHERE source_id=$1 AND remote_album_id=$2',[source,album.remote_album_id,JSON.stringify(album.genres)]);
  u=await prepared(united);assert.deepEqual((await genres.read(u)).tags,unionBefore.tags);p=await prepared(owner);
  assert.deepEqual(await snapshot(protectedTables),before);
  pass('genre links require current local albums; losing local tags retains context without duplicate weights or dead links');

  const alternativeRules=[...rules,{provider:'future-genres',baseWeight:40,voteWeight:2,maxWeight:90}];
  await configure(source,'future-genres');const alternative={status:'found',value:positive.value,provenance:provenance('future-genres')};
  await record(p,'future-genres',alternative);
  const selectionBefore=await snapshot(['metadata_enrichment_selections','resolved_entity_tags']);
  const failed=new GenreRepository({...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const r=await tx.query(sql,args);if(sql.startsWith('DELETE FROM resolved_entity_tags'))throw Error('injected-after-delete');return r;
  }}))});
  await assert.rejects(failed.publish(p,key,alternativeRules),/injected/);
  assert.deepEqual(await snapshot(['metadata_enrichment_selections','resolved_entity_tags']),selectionBefore);
  const outcomes=await Promise.all([genres.publish(p,key,alternativeRules),genres.publish(p,key,alternativeRules)]);
  assert.equal(outcomes.filter(v=>v==='published').length,1);assert.equal(outcomes.filter(v=>v==='retained').length,1);
  assert.ok((await genres.read(p)).selection.sources.some(s=>s.provider==='future-genres'));
  assert.deepEqual(await snapshot(protectedTables),before);
  pass('a new provider uses the existing contract; partial projection failure rolls back and concurrent publishers commit once');

  const changed=await genres.read(p);assert.equal(await genres.restore(p,first.revision),false);
  assert.equal(await genres.restore(p,changed.revision),true);assert.equal(await genres.publish(p,key,alternativeRules),'paused');
  assert.deepEqual((await new GenreRepository(db).read(p)).selection,first.selection);
  assert.deepEqual((await db.query("SELECT tag_name FROM resolved_entity_tags WHERE remote_entity_id=$1 AND entity_type='artist' ORDER BY rank",[p.artistId])).rows.map(r=>r.tag_name),first.tags.map(t=>t.name));
  assert.equal(await genres.resume(p,(await genres.read(p)).revision),true);
  await db.query("UPDATE metadata_enrichment_selections SET previous_until=clock_timestamp()-interval '1 second' WHERE capability='genres' AND remote_artist_id=$1",[p.artistId]);
  assert.equal(await genres.restore(p,(await genres.read(p)).revision),false);
  pass('restore swaps selection and projection together, checks revision/deadline and remains paused after repository recreation');

  await configure(source,'failed-genres');const faultyEvents=[];
  const brokenDb={...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const r=await tx.query(sql,args);if(sql.startsWith('DELETE FROM resolved_entity_tags'))throw Error('injected-coordinator-delete');return r;
  }}))};
  const faulty=new EnrichmentCoordinator(brokenDb,async()=>({id:'failed-genres',capabilities:['genres'],observe:async()=>[
    {capability:'genres',result:{...alternative,provenance:provenance('failed-genres')}}]}),
    {revision:policy,providerOrder:[],genreRules:[{provider:'failed-genres',baseWeight:30,voteWeight:3,maxWeight:80}]},e=>faultyEvents.push(e));
  const saved=await snapshot(['metadata_enrichment_selections','resolved_entity_tags']);
  await faulty.enqueue(source,p.artistId,'failed-genres');await faulty.runNext('genres-failure');
  assert.equal(faultyEvents.at(-1).outcome,'enrichment_failed');assert.deepEqual(await snapshot(['metadata_enrichment_selections','resolved_entity_tags']),saved);
  assert.equal((await db.query("SELECT positive FROM metadata_enrichment_evidence WHERE provider='failed-genres'")).rows[0].positive,null);
  const job=(await db.query("SELECT status,payload FROM background_jobs WHERE payload->>'provider'='failed-genres'")).rows[0];
  assert.equal(job.status,'failed');
  pass('coordinator rollback includes evidence, selection and projection while leaving a retryable job');

  await assert.rejects(genres.publish(p,key,[{provider:'hirmos-catalog',baseWeight:1,voteWeight:1,maxWeight:2}]),/Invalid genre policy/);
  await assert.rejects(genres.publish(p,key,[...rules,...rules]),/Invalid genre policy/);
  await assert.rejects(genres.publish(p,key,[{provider:'new-provider',baseWeight:NaN,voteWeight:1,maxWeight:2}]),/Invalid genre policy/);
  pass('calibration rejects duplicate providers, reserved local identity and invalid weights');

  const oldName=(await db.query('SELECT name FROM catalog_artists WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId])).rows[0].name;
  await db.query('UPDATE catalog_artists SET name=name||$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId,' ']);
  p=await prepared(owner);assert.equal(await genres.read(p),null);
  await genres.publish(p,key,alternativeRules);
  const corrected=await genres.read(p);
  assert.ok(corrected?.tags.length);assert.ok(corrected.selection.sources.every(s=>s.basis==='catalog'));
  await genres.publish(p,key,alternativeRules);assert.deepEqual(await genres.read(p),corrected);
  assert.equal(await genres.restore(p,corrected.revision),false);
  await db.query('UPDATE catalog_artists SET name=$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId,oldName]);
  p=await prepared(owner);assert.equal(await genres.read(p),null);
  assert.deepEqual(await snapshot(protectedTables),before);
  pass('corrected artist identity cannot resurrect old external tags on this or a later refresh or reversion');
  console.log(JSON.stringify({checks,activeArtists:artists.length,historicalArtists,retainedArtists,pilotArtists:fixture.decisions.length,
    genreEvidence,unionAlbums:unionAlbums.length,networkCalls:0,legacyEvidenceUnchanged:true}));
}finally{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
