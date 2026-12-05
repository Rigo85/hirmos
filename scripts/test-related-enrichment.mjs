// Archived real metadata/catalog only. All writes are confined to a disposable schema.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist,CatalogContextChanged} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {RelatedRepository} from '../apps/api/dist/metadata/enrichment/related-repository.js';
import {resolveRelated} from '../apps/api/dist/metadata/enrichment/related-resolution.js';
import {OpenSubsonicMetadataProvider} from '../apps/api/dist/metadata/enrichment/opensubsonic-provider.js';
import {MusicBrainzMetadataProvider,MusicBrainzRateGate} from '../apps/api/dist/metadata/enrichment/musicbrainz-provider.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';

const fixture=JSON.parse(readFileSync(process.env.HIRMOS_RELATED_FIXTURE,'utf8'));
assert.equal(fixture.decisions.length,fixture.expected.pilotArtists);
assert.equal(fixture.sourceResponses.length,fixture.expected.sourceCases);
assert.equal(fixture.genreResponses.length,fixture.expected.pilotArtists);
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema=`hirmos_related_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href),repo=new EnrichmentRepository(db),related=new RelatedRepository(db),identities=new ArtistIdentityRepository(db);
const key=enrichmentContextKey(['en'],'US'),policy='policy-v1';
const prepared=d=>prepareArtist(db,d.sourceId,d.preferredId,policy);
const request=p=>({artist:p.context,capabilities:['related'],languages:['es','en'],region:'US',providerRevision:'replay',deadlineAt:Date.now()+10000});
const snapshot=async tables=>Object.fromEntries(await Promise.all(tables.map(async t=>[t,
  createHash('sha256').update(JSON.stringify((await db.query(`SELECT row_to_json(t) value FROM ${t} t ORDER BY to_jsonb(t)::text`)).rows)).digest('hex')])));
let checks=0;const pass=t=>{checks++;console.log(`PASS ${t}`);};
const gate=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const provenance=provider=>({provider,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['lab-local'],evidence:['controlled-policy']},
  attribution:[],persistence:'allowed'});
const record=async(p,provider,result)=>{const attempt=await repo.begin(p,provider,'related',key,p.revision,60000,true);assert.equal(attempt.status,'started');
  try {assert.equal(await repo.complete(attempt.ticket,{capability:'related',result},720),'applied');}
  catch(e){await repo.abandon(attempt.ticket);throw e;}};
const configure=(source,provider,revision=null,extra={})=>repo.configureProvider({sourceId:source,provider,configurationRevision:'v1',capabilities:['related'],
  fetchEnabled:true,allowedOrigins:['lab-local'],...extra},revision);
try {
  const tables=['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members','catalog_sync_runs','background_jobs'];
  for(const t of tables){await db.query(`CREATE TABLE ${schema}.${t} (LIKE public.${t} INCLUDING ALL)`);
    await db.query(`INSERT INTO ${schema}.${t} OVERRIDING SYSTEM VALUE SELECT * FROM public.${t}`);}
  for(const m of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql'])
    await db.transaction(tx=>tx.query(readFileSync(new URL(`../database/migrations/${m}`,import.meta.url),'utf8')));
  const protectedTables=['catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members'];
  const before=await snapshot(protectedTables);
  const artists=(await db.query('SELECT source_id,remote_artist_id,name FROM catalog_artists WHERE missing_since IS NULL')).rows;
  let legacyCount=0,legacyEntries=0;
  for(const a of artists){
    const p=await prepareArtist(db,a.source_id,a.remote_artist_id,policy),read=await related.read(p);
    if(read){assert.equal(read.kind,'legacy');assert.equal(read.selection.validatedAt,null);legacyCount++;legacyEntries+=read.selection.value.entries.length;}
  }
  assert.deepEqual(await snapshot(protectedTables),before);
  pass('all active artists are readable without rewriting historical relations, names or observation dates');
  const replay={cases:0,positive:0,resolvable:0,unmapped:0,duplicates:0,self:0};
  for(const item of fixture.sourceResponses){
    const p=await prepared(item),provider=new OpenSubsonicMetadataProvider(item.sourceId,{getArtist:async()=>item.detail});
    const [observation]=await provider.observe(request(p));replay.cases++;
    if(observation.result.status!=='found')continue;replay.positive++;
    const r=await resolveRelated(db,p.context,observation.result.value);
    assert.equal(observation.result.provenance.persistence,'review_required');
    if(r.entries.length)replay.resolvable++;for(const k of ['unmapped','duplicates','self'])replay[k]+=r[k];
    assert.ok(r.entries.every(e=>!p.context.memberIds.includes(e.remoteArtistId)));
  }
  pass('archived source relations map only to actual local artists; upstream presence is not authorized renewal');
  for(const d of fixture.decisions){
    const p=await prepared(d);await identities.review({requestId:randomUUID(),sourceId:d.sourceId,requestedId:d.preferredId,selectionRevision:policy,
      expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,reference:d.externalArtist,
      action:'confirm',reviewer:fixture.reviewer,reason:d.reason,evidence:d.evidence});
  }
  const united=fixture.decisions.find(d=>d.memberIds.length>1),owner=fixture.decisions.find(d=>d.memberIds.length===1);
  const source=owner.sourceId;let p=await prepared(owner);
  const localRef=id=>({sourceId:source,kind:'artist',id});
  const value=[{reference:localRef(united.memberIds[0]),name:united.name??'source name'},
    {reference:localRef(united.memberIds[1]),name:'alternate credit'},
    {reference:localRef(owner.preferredId),name:owner.name??'self'},
    {reference:{namespace:'future-source',kind:'artist',id:united.preferredId},name:united.name??'same name'},
    {reference:united.externalArtist,name:'reviewed external identity'}];
  const resolved=await resolveRelated(db,p.context,value);
  assert.equal(resolved.entries.length,1);assert.equal(resolved.entries[0].remoteArtistId,united.preferredId);
  assert.equal(resolved.duplicates,2);assert.equal(resolved.self,1);assert.equal(resolved.unmapped,1);
  await assert.rejects(resolveRelated(db,p.context,[{reference:{sourceId:randomUUID(),kind:'artist',id:united.preferredId},name:'other'}]),/Invalid related/);
  pass('canonical aliases and reviewed external IDs deduplicate; self/name-only/cross-source references never create artists');

  await configure(source,'local-related');
  let version=await configure(source,'local-alternative');
  const found=(provider,v)=>({status:'found',value:v,provenance:provenance(provider)});
  const initial=await related.read(p);
  await record(p,'local-related',found('local-related',value));assert.equal(await related.publish(p,key,['local-related']),'published');
  const first=await related.read(p);assert.equal(first.kind,'selected');assert.equal(first.selection.value.entries.length,1);
  const backup=(await db.query("SELECT previous FROM metadata_enrichment_selections WHERE capability='related'")).rows[0].previous;
  assert.deepEqual(backup,initial?.selection??null);
  assert.deepEqual(await snapshot(protectedTables),before);
  pass('selection and attribution are durable, preserve the legacy backup and never insert recommended artists into the catalog');

  for(const result of [{status:'empty',provenance:provenance('local-related')},{status:'failed',reason:'temporary',retryAt:null}]){
    await record(p,'local-related',result);assert.equal(await related.publish(p,key,['local-related']),'retained');assert.deepEqual(await related.read(p),first);
  }
  await record(p,'local-alternative',found('local-alternative',[value[3]]));assert.equal(await related.publish(p,key,['local-alternative']),'retained');
  version=await configure(source,'local-alternative',version,{fetchEnabled:false});assert.deepEqual(await related.read(p),first);
  version=await configure(source,'local-alternative',version);
  await record(p,'local-alternative',found('local-alternative',[value[0]]));
  version=await configure(source,'local-alternative',version,{allowedOrigins:[]});
  assert.equal(await related.publish(p,key,['local-alternative']),'retained');assert.deepEqual(await related.read(p),first);
  version=await configure(source,'local-alternative',version);
  await record(p,'local-alternative',found('local-alternative',[value[0]]));
  await db.query("UPDATE metadata_enrichment_evidence SET positive_expires_at=clock_timestamp()-interval '1 second' WHERE provider='local-alternative'");
  assert.equal(await related.publish(p,key,['local-alternative']),'retained');assert.deepEqual(await related.read(p),first);
  pass('empty/error/unmapped-only/disabled/changed-origin/expired observations preserve useful selected relations');

  const replacement=[{reference:united.externalArtist,name:'reviewed relation'}];
  await record(p,'local-alternative',found('local-alternative',replacement));
  const selectionBefore=await snapshot(['metadata_enrichment_selections']);
  const failed=new RelatedRepository({...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const r=await tx.query(sql,args);if(sql.includes('INSERT INTO metadata_enrichment_selections'))throw Error('injected-after-selection');return r;
  }}))});
  await assert.rejects(failed.publish(p,key,['local-alternative']),/injected/);assert.deepEqual(await snapshot(['metadata_enrichment_selections']),selectionBefore);
  const versions=await Promise.all([related.publish(p,key,['local-alternative']),related.publish(p,key,['local-alternative'])]);
  assert.equal(versions.filter(v=>v==='published').length,1);assert.equal(versions.filter(v=>v==='retained').length,1);
  pass('failed selection writes roll back; simultaneous publishers produce one change without a duplicate backup');

  const replaced=await related.read(p);assert.equal(await related.restore(p,first.revision),false);
  assert.equal(await related.restore(p,replaced.revision),true);
  assert.equal(await related.publish(p,key,['local-alternative']),'paused');
  assert.deepEqual((await new RelatedRepository(db).read(p)).selection,first.selection);
  const restored=await related.read(p);assert.equal(await related.resume(p,restored.revision),true);
  await db.query("UPDATE metadata_enrichment_selections SET previous_until=clock_timestamp()-interval '1 second' WHERE capability='related'");
  assert.equal(await related.restore(p,(await related.read(p)).revision),false);
  pass('reversion is revision/identity/deadline guarded and paused across refresh and restart');

  // Select a reviewed external relation, then revoke only its target's identity.
  await record(p,'local-alternative',found('local-alternative',replacement));await related.publish(p,key,['local-alternative']);
  const u=await prepared(united),link=(await identities.links(source,united.preferredId,policy))[0];
  await identities.review({requestId:randomUUID(),sourceId:source,requestedId:united.preferredId,selectionRevision:policy,
    expectedTargetRevision:u.revision,expectedIdentityRevision:u.context.identityRevision,expectedLinkRevision:link.revision,
    reference:united.externalArtist,action:'revoke',reviewer:fixture.reviewer,reason:'Controlled revocation',evidence:[]});
  await assert.rejects(related.read(p),CatalogContextChanged);p=await prepared(owner);
  assert.equal((await related.read(p)).selection.value.entries.length,0);
  assert.equal((await resolveRelated(db,p.context,replacement)).unmapped,1);
  pass('revoked target identity removes an external link from the visible selection without deleting its evidence');

  // Local references continue to follow confirmed navigation preference independently.
  await record(p,'local-related',found('local-related',[value[0]]));await related.publish(p,key,['local-related']);
  await db.query('UPDATE catalog_artists SET missing_since=clock_timestamp() WHERE source_id=$1 AND remote_artist_id=$2',[source,united.preferredId]);
  p=await prepared(owner);assert.equal((await related.read(p)).selection.value.entries.length,0);
  await db.query('UPDATE catalog_artists SET missing_since=NULL WHERE source_id=$1 AND remote_artist_id=$2',[source,united.preferredId]);
  p=await prepared(owner);assert.equal((await related.read(p)).selection.value.entries.length,1);
  pass('retired related artists disappear from navigation and never resurrect through an external name');

  const events=[];await configure(source,'local-coordinated');
  const coordinator=new EnrichmentCoordinator(db,async()=>({id:'local-coordinated',capabilities:['related'],
    observe:async()=>[{capability:'related',result:found('local-coordinated',[value[0]])}]}),
    {revision:policy,providerOrder:['local-coordinated'],relatedProviderOrder:['local-coordinated']},e=>events.push(e));
  await coordinator.enqueue(source,p.artistId,'local-coordinated');await coordinator.runNext('related-test');
  assert.equal(events.at(-1).outcome,'completed');assert.equal(events.at(-1).related,'published');
  assert.equal((await coordinator.related(source,p.artistId)).selection.value.entries.length,1);
  pass('opt-in coordinator confirms evidence, related selection and durable job completion together');

  await configure(source,'local-failed');
  const brokenDb={...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const r=await tx.query(sql,args);if(sql.includes('INSERT INTO metadata_enrichment_selections'))throw Error('injected-coordinator');return r;
  }}))};
  const saved=await snapshot(['metadata_enrichment_selections']),failedEvents=[];
  const faulty=new EnrichmentCoordinator(brokenDb,async()=>({id:'local-failed',capabilities:['related'],observe:async()=>[
    {capability:'related',result:found('local-failed',[value[0]])}]}),{revision:policy,providerOrder:['local-failed'],relatedProviderOrder:['local-failed']},e=>failedEvents.push(e));
  await faulty.enqueue(source,p.artistId,'local-failed');await faulty.runNext('related-failed');
  assert.equal(failedEvents.at(-1).outcome,'enrichment_failed');assert.deepEqual(await snapshot(['metadata_enrichment_selections']),saved);
  assert.equal((await db.query("SELECT positive FROM metadata_enrichment_evidence WHERE provider='local-failed'")).rows[0].positive,null);
  pass('failure while publishing relations rolls back fresh evidence and leaves a recoverable job');

  // Replay real MusicBrainz bodies against all reviewed pilot identities, restoring
  // the one deliberately revoked above. This stores evidence, not genre publication.
  const linked=await prepared(united),oldLink=(await identities.links(source,united.preferredId,policy))[0];
  await identities.review({requestId:randomUUID(),sourceId:source,requestedId:united.preferredId,selectionRevision:policy,
    expectedTargetRevision:linked.revision,expectedIdentityRevision:linked.context.identityRevision,expectedLinkRevision:oldLink.revision,
    reference:united.externalArtist,action:'confirm',reviewer:fixture.reviewer,reason:united.reason,evidence:united.evidence});
  await configure(source,'musicbrainz',null,{capabilities:['genres'],allowedOrigins:['musicbrainz']});
  const genreEvents=[];
  const genres=new EnrichmentCoordinator(db,async()=>new MusicBrainzMetadataProvider(async target=>{
    const id=new URL(target).pathname.split('/').at(-1),r=fixture.genreResponses.find(r=>r.id===id);assert.ok(r);return Response.json(r.body);
  },undefined,new MusicBrainzRateGate()),{revision:policy,providerOrder:['musicbrainz']},e=>genreEvents.push(e));
  for(const d of fixture.decisions)await genres.enqueue(source,d.preferredId,'musicbrainz');
  for(const d of fixture.decisions)assert.equal(await genres.runNext('genres-replay'),true);
  assert.ok(genreEvents.every(e=>e.outcome==='completed'));
  const genreRows=(await db.query("SELECT remote_artist_id,positive,last_outcome FROM metadata_enrichment_evidence WHERE provider='musicbrainz' AND capability='genres'")).rows;
  assert.equal(genreRows.length,fixture.expected.pilotArtists);
  for(const row of genreRows){const d=fixture.decisions.find(d=>d.preferredId===row.remote_artist_id),raw=fixture.genreResponses.find(r=>r.id===d.externalArtist.id).body;
    assert.equal(row.last_outcome,'found');assert.deepEqual(row.positive.value,raw.genres.filter(g=>g.count>0).map(g=>({name:g.name,score:g.count})));
    assert.equal(row.positive.provenance.attribution[0].license,'CC-BY-NC-SA-3.0');}
  assert.equal(Number((await db.query("SELECT count(*) n FROM metadata_enrichment_selections WHERE capability='genres'")).rows[0].n),0);
  pass('real MusicBrainz genre responses pass the new adapter, reviewed identity gate and durable evidence without name search');

  p=await prepared(owner);await db.query('UPDATE catalog_artists SET name=name||$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId,' ']);
  p=await prepared(owner);assert.equal(await related.read(p),null);
  pass('owner identity changes cannot re-expose an invalid selection through the legacy fallback');
  console.log(JSON.stringify({checks,activeArtists:artists.length,legacyCount,legacyEntries,replay,genreArtists:genreRows.length,
    genreEvidence:genreRows.reduce((n,r)=>n+r.positive.value.length,0),genrePublications:0,networkCalls:0,controlledRelatedPublicationsOnly:true}));
}finally{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
