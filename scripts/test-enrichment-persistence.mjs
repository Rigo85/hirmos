// Requires an isolated database containing a real catalog snapshot. No provider traffic.
// Only a random schema is mutated; public tables and audio files are never written.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {CatalogRepository} from '../apps/api/dist/activity/catalog-repository.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';

const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL ?? '');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname) && url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href}); await admin.connect();
const schema=`hirmos_enrichment_${randomUUID().replaceAll('-','')}`;
await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href), repo=new EnrichmentRepository(db);
let checks=0; const pass=message=>{checks++;console.log(`PASS ${message}`);};
const gate=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {resolve,promise};};
try {
  for(const table of ['music_sources','catalog_artists']) {
    await db.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);
    await db.query(`INSERT INTO ${schema}.${table} SELECT * FROM public.${table}`);
  }
  const before=(await db.query('SELECT row_to_json(a) AS value FROM catalog_artists a ORDER BY source_id,remote_artist_id')).rows;
  await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/0027_metadata_enrichment.sql',import.meta.url),'utf8')));
  await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/0035_metadata_biography_language_reviews.sql',import.meta.url),'utf8')));
  const a=(await db.query(`SELECT a.* FROM catalog_artists a JOIN public.canonical_artist_members m
    ON m.source_id=a.source_id AND m.remote_artist_id=a.remote_artist_id
    WHERE m.preferred_for_navigation AND a.biography IS NOT NULL AND a.missing_since IS NULL LIMIT 1`)).rows[0];
  assert.ok(a,'Requires a real confirmed group with preferred artist and biography');
  const catalog=new CatalogRepository(db), group=await catalog.artistIdentity(a.source_id,a.remote_artist_id);
  assert.ok(group.memberIds.length>1);
  const target={sourceId:a.source_id,artistId:group.preferredId};
  const ctx={sourceId:a.source_id,requestedId:group.preferredId,preferredId:group.preferredId,memberIds:group.memberIds,
    name:a.name,aliases:[],identityRevision:'real-group-v1',catalogRevision:'snapshot-v1',selectionRevision:'es-en-v1',confirmedIdentities:[]};
  let targetRevision=await repo.synchronizeContext(ctx,null);assert.equal(targetRevision,'1');
  assert.equal(await repo.synchronizeContext({...ctx,requestedId:group.memberIds.find(id=>id!==group.preferredId),memberIds:[...group.memberIds].reverse()},targetRevision),targetRevision);
  assert.deepEqual((await repo.target(target)).context.memberIds,[...group.memberIds].sort());
  pass('real canonical group and alternate entry share the preferred target, without dropping members');
  const configuration=(provider,fetchEnabled=true)=>({sourceId:a.source_id,provider,configurationRevision:'credentials-v1',
    capabilities:['identity','biography','image','genres','related','popular'],fetchEnabled,allowedOrigins:['lab-local']});
  let pVersion=await repo.configureProvider(configuration('local-a'),null);
  await repo.configureProvider(configuration('local-b'),null);
  const key=enrichmentContextKey(['en'],'US');
  const begin=async(provider='local-a',rev=targetRevision,capability='biography')=>{
    const result=await repo.begin(target,provider,capability,key,rev,60000,true);
    assert.equal(result.status,'started',JSON.stringify(result));return result.ticket;
  };
  // Control metadata is explicit test-only policy. Text and catalog are real;
  // these tags do NOT adjudicate actual providers, licenses or biography languages.
  let observed=Date.now()-100000;
  const found=(provider='local-a',language='en',text=a.biography)=>({capability:'biography',result:{status:'found',value:{text,language,url:a.external_url},
    provenance:{provider,observedAt:new Date(observed+=1000).toISOString(),origin:{certainty:'declared',providers:['lab-local'],evidence:['isolated-test-only']},
      attribution:[{name:'Local test',url:null,license:null}],persistence:'allowed'}}});
  assert.equal(await repo.complete(await begin(),found(),24),'applied');
  assert.equal(await repo.publishBiography(target,targetRevision,key,['local-a','local-b']),'published');
  const original=await repo.biography(target), baseline=(await repo.evidence(target,'biography',key))[0];
  assert.equal(original.selected.value.text,a.biography);
  pass('real text and attribution publish together with independent attempt/success timestamps');

  for(const result of [
    {status:'empty',provenance:found().result.provenance},
    {status:'failed',reason:'temporary',retryAt:null},
    {status:'failed',reason:'invalid_response',retryAt:null},
    {status:'unresolved',reason:'ambiguous'},
  ]) {
    assert.equal(await repo.complete(await begin(),{capability:'biography',result},24),'applied');
    const current=(await repo.evidence(target,'biography',key))[0];
    for(const field of ['positive','last_success_at','positive_expires_at']) assert.deepEqual(current[field],baseline[field]);
    assert.equal(await repo.publishBiography(target,targetRevision,key,['local-a','local-b']),'retained');
    assert.deepEqual(await repo.biography(target),original);
  }
  pass('empty, temporary/invalid responses and ambiguity preserve exact positive data and success dates');

  for(const change of [p=>p.persistence='review_required',p=>p.persistence='disallowed',
    p=>p.origin.certainty='unknown',p=>p.origin.providers=['unapproved-origin'],
    p=>{p.origin.certainty='inferred';p.origin.evidence=[];}]) {
    const candidate=found();change(candidate.result.provenance);
    assert.equal(await repo.complete(await begin(),candidate,24),'policy_blocked');
    assert.deepEqual((await repo.evidence(target,'biography',key))[0].positive,baseline.positive);
  }
  const emptyTarget=(await db.query(`SELECT remote_artist_id FROM catalog_artists WHERE source_id=$1
    AND remote_artist_id<>$2 AND missing_since IS NULL LIMIT 1`,[a.source_id,a.remote_artist_id])).rows[0];
  const other={sourceId:a.source_id,artistId:emptyTarget.remote_artist_id};
  const otherRevision=await repo.synchronizeContext({...ctx,requestedId:other.artistId,preferredId:other.artistId,memberIds:[other.artistId]},null);
  const unauthorized=found();unauthorized.result.provenance.origin.providers=['unapproved-origin'];
  const newTicket=await repo.begin(other,'local-a','biography',key,otherRevision,60000);
  assert.equal(await repo.complete(newTicket.ticket,unauthorized,24),'policy_blocked');
  assert.equal((await repo.evidence(other,'biography',key))[0].positive,null);
  pass('pending/disallowed/unknown origins never persist new content, direct or upstream');

  let ticket=await begin();
  assert.equal((await repo.begin(target,'local-a','biography',key,targetRevision,60000,true)).status,'pending');
  const writes=await Promise.all([repo.complete(ticket,found(),24),repo.complete(ticket,found(),24)]);
  assert.deepEqual(writes.sort(),['applied','superseded']);
  pass('one attempt owner and one commit winner; retry cannot publish twice');

  ticket=await begin();
  pVersion=await repo.configureProvider(configuration('local-a'),pVersion);
  assert.equal(await repo.complete(ticket,found(),24),'superseded');
  assert.equal(await repo.configureProvider(configuration('local-a'),'1'),null);
  ticket=await begin();
  targetRevision=await repo.synchronizeContext({...ctx,catalogRevision:'snapshot-v2'},targetRevision);
  assert.equal(await repo.complete(ticket,found(),24),'superseded');
  assert.equal(await repo.synchronizeContext(ctx,'1'),null);
  pass('credential/configuration and catalog CAS reject late results and stale reconfiguration');

  ticket=await begin();
  await db.query(`UPDATE metadata_enrichment_evidence SET attempt_deadline=clock_timestamp()-interval '1 second'
    WHERE attempt_id=$1`,[ticket.attemptId]);
  assert.equal(await repo.complete(ticket,found(),24),'superseded');
  const recovered=await new EnrichmentRepository(db).begin(target,'local-a','biography',key,targetRevision,60000);
  assert.equal(recovered.status,'started');
  await repo.complete(recovered.ticket,found(),24);
  pass('expired ownership is rejected and a restarted repository recovers interrupted work');

  ticket=await begin();
  const expiring=new EnrichmentRepository({...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const value=await tx.query(sql,args);
    if(sql.includes('SELECT 1 FROM metadata_enrichment_evidence')) await tx.query(
      `UPDATE metadata_enrichment_evidence SET attempt_deadline=clock_timestamp()-interval '1 second' WHERE attempt_id=$1`,[ticket.attemptId]);
    return value;
  }}))});
  const beforeDeadline=(await repo.evidence(target,'biography',key))[0].positive;
  assert.equal(await expiring.complete(ticket,found(),24),'superseded');
  assert.deepEqual((await repo.evidence(target,'biography',key))[0].positive,beforeDeadline);
  await assert.rejects(db.query(`UPDATE metadata_enrichment_evidence SET positive_identity_hash=NULL WHERE positive IS NOT NULL`),
    error=>error.code==='23514');
  pass('deadline is checked again on the write; SQL rejects a positive without its identity fence');

  await repo.complete(await begin(),{capability:'biography',result:{status:'failed',reason:'authorization',retryAt:null}},24);
  assert.equal((await new EnrichmentRepository(db).begin(other,'local-a','biography',key,otherRevision,60000,true)).status,'blocked');
  pVersion=await repo.configureProvider(configuration('local-a'),pVersion);
  const until=Date.now()+60000;
  await repo.complete(await begin(),{capability:'biography',result:{status:'failed',reason:'rate_limited',retryAt:until}},24);
  assert.equal((await new EnrichmentRepository(db).begin(other,'local-a','biography',key,otherRevision,60000,true)).status,'blocked');
  pVersion=await repo.configureProvider(configuration('local-a',false),pVersion);
  assert.equal((await repo.begin(target,'local-a','biography',key,targetRevision,60000,true)).status,'disabled');
  assert.ok((await repo.evidence(target,'biography',key))[0].positive);
  pass('authorization and Retry-After survive restart and apply across artists; disabling queries retains history');
  pVersion=await repo.configureProvider(configuration('local-a'),pVersion);

  await repo.complete(await begin('local-b'),found('local-b','es'),24);
  assert.equal(await repo.publishBiography(target,targetRevision,key,['local-b','local-a']),'validated');
  assert.equal((await repo.biography(target)).selected.value.language,'en');
  pass('Spanish cannot replace English even when its provider has higher priority');
  await repo.complete(await begin('local-b'),found('local-b','en',a.biography+'\n'),24);
  assert.equal(await repo.publishBiography(target,targetRevision,key,['local-b','local-a']),'published');
  const revised=await repo.biography(target);
  assert.equal(await repo.restoreBiography(target,targetRevision,original.revision),false);
  assert.equal(await repo.restoreBiography(target,targetRevision,revised.revision),true);
  assert.equal((await repo.biography(target)).selected.value.text,a.biography);
  assert.equal(await repo.publishBiography(target,targetRevision,key,['local-b','local-a']),'retained');
  assert.equal((await new EnrichmentRepository(db).biography(target)).selected.value.language,'en');
  const rollbackVersion=(await repo.biography(target)).revision;
  assert.equal(await repo.restoreBiography(target,targetRevision,rollbackVersion),true);
  assert.equal((await repo.biography(target)).selected.value.text,a.biography+'\n');
  assert.equal(await repo.resumeBiography(target,targetRevision,rollbackVersion),false);
  assert.equal(await repo.resumeBiography(target,targetRevision,(await repo.biography(target)).revision),true);
  pass('reversion is revision-guarded and held across refresh/restart until explicitly resumed');

  const forOther=await repo.begin(other,'local-a','biography',key,otherRevision,60000,true);
  await repo.complete(forOther.ticket,found(),24);
  pVersion=await repo.configureProvider({...configuration('local-a'),allowedOrigins:[]},pVersion);
  assert.equal(await repo.publishBiography(other,otherRevision,key,['local-a']),'retained');
  assert.equal(await repo.biography(other),null);
  assert.ok((await repo.evidence(other,'biography',key))[0].positive);
  assert.equal((await repo.biography(target)).selected.value.language,'en');
  pVersion=await repo.configureProvider(configuration('local-a'),pVersion);
  pass('publication rechecks current origin policy without purging historical evidence or current text');

  const replacement=found('local-b','en',a.biography+'\n\n'); // Real text; whitespace-only controlled replacement.
  const faulty=new EnrichmentRepository({...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const value=await tx.query(sql,args);if(sql.includes('UPDATE metadata_enrichment_evidence SET'))throw Error('injected');return value;
  }}))});
  ticket=await begin('local-b');
  const evidenceBefore=await repo.evidence(target,'biography',key);
  await assert.rejects(faulty.complete(ticket,replacement,24),/injected/);
  assert.deepEqual(await repo.evidence(target,'biography',key),evidenceBefore);
  assert.equal(await repo.complete(ticket,replacement,24),'applied');
  const saved=await repo.biography(target);
  const failedPublisher=new EnrichmentRepository({...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const value=await tx.query(sql,args);if(sql.includes('INSERT INTO metadata_enrichment_selections'))throw Error('injected');return value;
  }}))});
  await assert.rejects(failedPublisher.publishBiography(target,targetRevision,key,['local-b','local-a']),/injected/);
  assert.deepEqual(await repo.biography(target),saved);
  pass('post-write failures roll back evidence, attempt ownership, value and attribution together');

  const written=gate(),release=gate();
  const delayed=new EnrichmentRepository({...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{
    const result=await tx.query(sql,args);if(sql.includes('INSERT INTO metadata_enrichment_selections')){written.resolve();await release.promise;}return result;
  }}))});
  const publishing=delayed.publishBiography(target,targetRevision,key,['local-b','local-a']);
  await written.promise;
  try {assert.deepEqual(await repo.biography(target),saved);}finally{release.resolve();}
  assert.equal(await publishing,'published');
  pass('concurrent readers see one whole selection; never mismatched text and attribution');

  ticket=await begin();
  const invalid=found();invalid.result.value.text='';
  await assert.rejects(repo.complete(ticket,invalid,24),/Invalid metadata evidence/);
  const wrongSource={capability:'image',result:{status:'found',value:{locator:{kind:'source-cover',sourceId:randomUUID(),coverArtId:'x'}},provenance:found().result.provenance}};
  const imageTicket=await begin('local-a',targetRevision,'image');
  await assert.rejects(repo.complete(imageTicket,wrongSource,24),/another source/);
  await repo.complete(ticket,found(),24);
  assert.equal(await repo.restoreBiography(target,targetRevision,(await repo.biography(target)).revision),true);
  const oldRevision=targetRevision;
  targetRevision=await repo.synchronizeContext({...ctx,catalogRevision:'snapshot-v2',identityRevision:'corrected-v2',memberIds:[ctx.preferredId]},targetRevision);
  assert.equal(await repo.publishBiography(target,oldRevision,key,['local-a']),'superseded');
  assert.equal(await repo.biography(target),null);
  assert.equal(await repo.restoreBiography(target,targetRevision,(await db.query('SELECT revision::text FROM metadata_enrichment_selections LIMIT 1')).rows[0].revision),false);
  assert.equal(await repo.publishBiography(target,targetRevision,key,['local-a','local-b']),'retained');
  pass('invalid payloads/cross-source references are rejected; changed identity cannot inherit or restore old text');
  const staleEvidence=(await repo.evidence(target,'biography',key)).map(e=>[e.positive,e.last_success_at]);
  targetRevision=await repo.synchronizeContext({...ctx,catalogRevision:'snapshot-v3'},targetRevision);
  assert.equal(await repo.biography(target),null);
  assert.equal(await repo.publishBiography(target,targetRevision,key,['local-a','local-b']),'retained');
  assert.deepEqual((await repo.evidence(target,'biography',key)).map(e=>[e.positive,e.last_success_at]),staleEvidence);
  pass('returning to a previously observed identity does not reactivate evidence or selection, and preserves historical values');
  await repo.complete(await begin(),found(),24);
  assert.equal(await repo.publishBiography(target,targetRevision,key,['local-a','local-b']),'published');
  assert.ok(await repo.biography(target));
  await db.query(`UPDATE metadata_enrichment_selections SET previous_until=clock_timestamp()-interval '1 second'`);
  assert.equal(await repo.restoreBiography(target,targetRevision,(await repo.biography(target)).revision),false);
  pass('an old identity hold does not block corrected evidence; expired previous versions cannot be restored');

  let legacyPositive=0;
  for(const {value:artist} of before) {
    const old=await repo.legacyBiography({sourceId:artist.source_id,artistId:artist.remote_artist_id});
    if(!artist.missing_since && artist.biography?.trim()) {
      legacyPositive++;assert.equal(old.value.text,artist.biography);assert.equal(old.provenance.persistence,'review_required');
      assert.equal(old.provenance.observedAt,artist.detail_fetched_at ? new Date(artist.detail_fetched_at).toISOString() : null);
    }else assert.equal(old,null);
  }
  assert.deepEqual((await db.query('SELECT row_to_json(a) AS value FROM catalog_artists a ORDER BY source_id,remote_artist_id')).rows,before);
  pass(`legacy read-through preserves ${legacyPositive} real biographies without migration, invented freshness or changed catalog`);
  console.log(JSON.stringify({checks,realArtists:before.length,legacyPositive,schemaDiscarded:true,providerCalls:0}));
} finally {await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
