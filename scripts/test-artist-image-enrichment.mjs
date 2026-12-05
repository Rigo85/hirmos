import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readFile,writeFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {CacheRepository} from '../apps/api/dist/cache/cache-repository.js';
import {ImageCacheService,imageKey} from '../apps/api/dist/cache/image-cache-service.js';
import {ObjectStore} from '../apps/api/dist/cache/object-store.js';
import {prepareArtist,CatalogContextChanged} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {ArtistImageRepository} from '../apps/api/dist/metadata/enrichment/artist-image-repository.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
import {MetadataRequestError} from '../apps/api/dist/metadata/enrichment/metadata-http.js';

const fixture=JSON.parse(readFileSync(process.env.HIRMOS_RELATED_FIXTURE,'utf8'));
const root=process.env.HIRMOS_IMAGE_TEST_ROOT,base=process.env.HIRMOS_IMAGE_BASE;
assert.ok(root&&base&&root!==base&&/^hirmos-image-test-[a-zA-Z0-9]+$/.test(basename(root)));
// All writes/deletions stay in the disposable overlay. Original objects are read
// only; corruption in the overlay deliberately does not fall back to the original.
class TestStore extends ObjectStore {
  async read(path,hash){try{return await super.read(path,hash);}catch(e){if(e.code!=='ENOENT')throw e;return new ObjectStore(base).read(path,hash);}}
}
const store=new TestStore(root);await store.initialize();
const inventory=async()=>{const result=[];for await(const o of store.inventory())result.push(o);return result;};
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema=`hirmos_images_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
// Explicit historical-adoption exercise; the runtime defaults to isolated reads.
const db=createDatabase(url.href),repo=new EnrichmentRepository(db),images=new ArtistImageRepository(db,store,true),cache=new CacheRepository(db);
const key=enrichmentContextKey(['en'],'US'),policy='policy-v1';
const prepared=d=>prepareArtist(db,d.sourceId,d.preferredId,policy);
const snapshot=async tables=>Object.fromEntries(await Promise.all(tables.map(async t=>[t,
  createHash('sha256').update(JSON.stringify((await db.query(`SELECT row_to_json(t) value FROM ${t} t ORDER BY to_jsonb(t)::text`)).rows)).digest('hex')])));
const referenceRows=async()=>createHash('sha256').update(JSON.stringify((await db.query(`SELECT row_to_json(t) value FROM cache_entries t
  WHERE image_owner_artist_id IS NULL ORDER BY to_jsonb(t)::text`)).rows)).digest('hex');
let checks=0;const pass=t=>{checks++;console.log(`PASS ${t}`);};
const gate=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const bounded=async(promise,label)=>{let timeout;try{return await Promise.race([promise,new Promise((_,reject)=>{
  timeout=setTimeout(()=>reject(Error(`Timed out: ${label}`)),10000);
})]);}finally{clearTimeout(timeout);}};
const media=bytes=>({status:200,body:new ReadableStream({start(c){c.enqueue(bytes);c.close();}}),contentType:'image/webp',
  contentLength:String(bytes.length),contentRange:null,acceptRanges:null,etag:null});
const observed=(provider,cover)=>({capability:'image',result:{status:'found',value:{locator:{kind:'source-cover',sourceId:source,coverArtId:cover}},
  provenance:{provider,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['lab-local'],evidence:['controlled-byte-publication']},
    attribution:[{name:provider,url:null,license:null}],persistence:'allowed'}}});
const record=async(p,provider,observation)=>{const a=await repo.begin(p,provider,'image',key,p.revision,60000,true);assert.equal(a.status,'started');
  try{assert.equal(await repo.complete(a.ticket,observation,720),'applied');}catch(e){await repo.abandon(a.ticket);throw e;}};
const configure=(provider,revision=null,extra={})=>repo.configureProvider({sourceId:source,provider,configurationRevision:'v1',
  capabilities:['image'],fetchEnabled:true,allowedOrigins:['lab-local'],...extra},revision);
const united=fixture.decisions.find(d=>d.memberIds.length>1),source=united.sourceId;
try {
  for(const t of ['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members',
    'catalog_sync_runs','background_jobs','cache_entries','cache_object_gc']){
    await db.query(`CREATE TABLE ${schema}.${t} (LIKE public.${t} INCLUDING ALL)`);
    await db.query(`INSERT INTO ${schema}.${t} OVERRIDING SYSTEM VALUE SELECT * FROM public.${t}`);
  }
  await db.query("SELECT setval(pg_get_serial_sequence('cache_entries','id'),COALESCE((SELECT max(id) FROM cache_entries),1),true)");
  for(const m of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql','0031_metadata_artist_images.sql'])
    await db.transaction(tx=>tx.query(readFileSync(new URL(`../database/migrations/${m}`,import.meta.url),'utf8')));
  const protectedTables=['catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members'];
  const before=await snapshot(protectedTables),originalEntries=await referenceRows();
  const artists=(await db.query('SELECT source_id,remote_artist_id FROM catalog_artists WHERE missing_since IS NULL')).rows;
  let legacyRead=0;
  for(const a of artists){const r=await images.read(await prepareArtist(db,a.source_id,a.remote_artist_id,policy));
    if(r){assert.equal(r.kind,'legacy');assert.equal(r.selection.validatedAt,null);legacyRead++;await r.media.body.cancel();}}
  assert.deepEqual(await snapshot(protectedTables),before);assert.equal(await referenceRows(),originalEntries);assert.equal((await inventory()).length,0);
  pass('all active artist images are inspected from real objects without writing bytes or recertifying history');

  let p=await prepared(united),legacy=await images.read(p);assert.ok(legacy);await legacy.media.body.cancel();
  assert.equal(await images.adoptLegacy(p),true);assert.equal(await images.adoptLegacy(p),false);
  let first=await images.read(p);assert.equal(first.kind,'selected');assert.deepEqual(first.selection,legacy.selection);
  const internalId=first.selection.remoteId,cacheKey=imageKey(source,internalId,640);
  assert.equal((await inventory()).length,0);assert.equal((await cache.get('image',cacheKey)).fetchedAt.toISOString(),legacy.selection.value.fetchedAt);
  for(const id of united.memberIds){const r=await images.read(await prepareArtist(db,source,id,policy));assert.equal(r.selection.remoteId,internalId);await r.media.body.cancel();}
  assert.equal(await referenceRows(),originalEntries);
  pass('legacy adoption shares existing objects and dates; confirmed aliases receive one stable internal image reference');

  const cover=(await db.query('SELECT cover_art_id FROM catalog_artists WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId])).rows[0].cover_art_id;
  const rows=(await db.query("SELECT cache_key FROM cache_entries WHERE source_id=$1 AND remote_entity_id=$2 AND namespace='image' ORDER BY variant",[source,cover])).rows;
  const inspector=new ImageCacheService(cache,store),real=[];
  for(const row of rows){try{const v=await inspector.inspectObject(await cache.get('image',row.cache_key));if(!real.some(i=>i.hash===v.hash))real.push(v);}catch{}}
  // Real archived image of the same artist from the evaluated external source.
  // This is controlled publication, not permission/certification of that origin.
  const archived=await inspector.prepareCandidate(async()=>media(new Uint8Array(await readFile(process.env.HIRMOS_IMAGE_CANDIDATE))),AbortSignal.timeout(5000));
  real.push(archived);
  const replacement=real.find(v=>v.hash!==first.selection.value.contentHash);assert.ok(replacement,'need distinct real images of the same artist');
  let providerRevision=await configure('image-a');await configure('image-b');
  let observation=observed('image-a',cover);
  const alternatives=structuredClone(observation);
  alternatives.result.value.alternatives=[{locator:{kind:'source-cover',sourceId:source,coverArtId:'alternative'},provenance:alternatives.result.provenance}];
  let loads=0;
  const fallback=await images.stage(p,alternatives,async()=>++loads===1?media(new TextEncoder().encode('invalid image')):media(replacement.bytes),AbortSignal.timeout(5000));
  assert.equal(loads,2);assert.equal(fallback.observation.result.value.locator.coverArtId,'alternative');
  assert.equal(fallback.image.hash,replacement.hash);
  for(const reason of ['temporary','rate_limited','authorization']){
    loads=0;await assert.rejects(images.stage(p,alternatives,async()=>{loads++;throw new MetadataRequestError(reason);},AbortSignal.timeout(5000)));
    assert.equal(loads,1);
  }
  pass('invalid first image tries next bytes; rate limits and provider failures do not fan out to alternatives');
  const stage=await images.stage(p,observation,async()=>media(replacement.bytes),AbortSignal.timeout(5000));
  await record(p,'image-a',observation);
  const outcomes=await Promise.all([images.publish(p,key,stage,['image-a']),images.publish(p,key,stage,['image-a'])]);
  assert.equal(outcomes.filter(v=>v==='published').length,1);assert.equal(outcomes.filter(v=>v==='retained').length,1);
  let current=await images.read(p);assert.equal(current.selection.remoteId,internalId);assert.equal(current.selection.value.contentHash,replacement.hash);
  assert.equal(current.selection.provenance.provider,'image-a');const replaced=await cache.get('image',cacheKey);
  assert.equal(replaced.previousImage.contentHash,first.selection.value.contentHash);
  assert.ok((await cache.referencedHashes()).has(first.selection.value.contentHash));
  pass('one concurrent publisher commits bytes, attribution and backup; provider changes preserve the public reference');

  for(const result of [{status:'empty',provenance:observation.result.provenance},{status:'failed',reason:'temporary',retryAt:null}]){
    await record(p,'image-a',{capability:'image',result});const r=await images.read(p);assert.deepEqual(r.selection,current.selection);await r.media.body.cancel();}
  const nextObservation=observed('image-a',cover),nextStage=await images.stage(p,nextObservation,async()=>media(replacement.bytes),AbortSignal.timeout(5000));
  await record(p,'image-a',nextObservation);
  providerRevision=await configure('image-a',providerRevision,{allowedOrigins:[]});
  assert.equal(await images.publish(p,key,nextStage,['image-a']),'retained');
  providerRevision=await configure('image-a',providerRevision);
  await record(p,'image-a',nextObservation);
  await db.query("UPDATE metadata_enrichment_evidence SET positive_expires_at=clock_timestamp()-interval '1 second' WHERE provider='image-a'");
  assert.equal(await images.publish(p,key,nextStage,['image-a']),'retained');
  assert.deepEqual((await images.read(p)).selection,current.selection);
  pass('empty, failure, changed origin and expired evidence cannot replace or renew a selected image');

  const backupBefore=(await cache.get('image',cacheKey)).previousImageExpiresAt;
  await record(p,'image-a',nextObservation);assert.equal(await images.publish(p,key,nextStage,['image-a']),'validated');
  assert.deepEqual((await cache.get('image',cacheKey)).previousImageExpiresAt,backupBefore);
  current=await images.read(p);
  assert.equal(await images.restore(p,first.revision),false);assert.equal(await images.restore(p,current.revision),true);
  assert.deepEqual((await images.read(p)).selection,first.selection);assert.equal((await cache.get('image',cacheKey)).contentHash,first.selection.value.contentHash);
  const pausedStage=await images.stage(p,nextObservation,async()=>media(replacement.bytes),AbortSignal.timeout(5000));
  assert.equal(await images.publish(p,key,pausedStage,['image-a']),'paused');
  assert.equal(await images.resume(p,(await images.read(p)).revision),true);
  await assert.rejects(images.stage(p,nextObservation,async()=>media(replacement.bytes),AbortSignal.timeout(5000)),/rejected after rollback/);
  pass('same bytes do not rotate/extend the image backup; manual restore also restores attribution and rejects the reverted hash');

  // Returning to a different provider with the same valid bytes updates attribution
  // without manufacturing a distinct image or replacing the stable reference.
  const originalBytes=await store.read(first.selection.value.relativePath,first.selection.value.contentHash);
  const b=observed('image-b',cover),bStage=await images.stage(p,b,async()=>media(originalBytes),AbortSignal.timeout(5000));
  await record(p,'image-b',b);assert.equal(await images.publish(p,key,bStage,['image-b','image-a']),'published');
  const bRead=await images.read(p);assert.equal(bRead.selection.provenance.provider,'image-b');assert.equal(bRead.selection.remoteId,internalId);
  assert.equal(bRead.selection.value.contentHash,first.selection.value.contentHash);
  pass('provider replacement can change provenance while retaining identical original bytes and image URL identity');

  // Allow the earlier real variant again only in this controlled test, then damage
  // its disposable copy. Automatic recovery must restore the matching attribution.
  await db.query("UPDATE cache_entries SET rejected_image_until=clock_timestamp()-interval '1 second' WHERE cache_key=$1",[cacheKey]);
  observation=observed('image-a',cover);const recoveryStage=await images.stage(p,observation,async()=>media(replacement.bytes),AbortSignal.timeout(5000));
  await record(p,'image-a',observation);assert.equal(await images.publish(p,key,recoveryStage,['image-a']),'published');
  await writeFile(join(root,(await cache.get('image',cacheKey)).relativePath),new Uint8Array([1,2,3]));
  const recovered=await new ArtistImageRepository(db,store).read(p);
  assert.equal(recovered.selection.value.contentHash,bRead.selection.value.contentHash);assert.equal(recovered.selection.provenance.provider,'image-b');
  assert.equal((await cache.get('image',cacheKey)).contentHash,recovered.selection.value.contentHash);
  assert.equal((await db.query("SELECT publication_paused FROM metadata_enrichment_selections WHERE capability='image'")).rows[0].publication_paused,false);
  await store.put(replacement.bytes);
  pass('corrupt current bytes recover after restart with the previous image and its own provenance, without a network call');

  const protectedHash=(await cache.get('image',cacheKey)).contentHash;
  await db.query("UPDATE cache_entries SET previous_image_expires_at=clock_timestamp()-interval '1 second' WHERE cache_key=$1 AND previous_image IS NOT NULL",[cacheKey]);
  assert.ok(!(await cache.evictionCandidates(20000)).some(e=>e.key===cacheKey));
  assert.equal(await cache.withMaintenance(c=>c.removeEntry('image',cacheKey,protectedHash)),false);
  assert.equal(await cache.withMaintenance(c=>c.orphanEligible(protectedHash,0)),false);
  pass('quota eviction and orphan collection both protect the canonical image of an active artist');

  const late=observed('image-a',cover),lateStage=await images.stage(p,late,async()=>media(replacement.bytes),AbortSignal.timeout(5000));
  await record(p,'image-a',late);
  const album=(await db.query('SELECT remote_album_id,genres FROM catalog_albums WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) LIMIT 1',[source,united.memberIds])).rows[0];
  await db.query("UPDATE catalog_albums SET genres=genres||'\"Rock\"'::jsonb WHERE source_id=$1 AND remote_album_id=$2",[source,album.remote_album_id]);
  await assert.rejects(images.publish(p,key,lateStage,['image-a']),CatalogContextChanged);
  await db.query('UPDATE catalog_albums SET genres=$3 WHERE source_id=$1 AND remote_album_id=$2',[source,album.remote_album_id,JSON.stringify(album.genres)]);p=await prepared(united);
  pass('a late image response cannot publish after catalog changes, including changes in another confirmed member');

  const beforeFailure=await snapshot(['metadata_enrichment_selections','cache_entries']);
  const failObs=observed('image-a',cover),failStage=await images.stage(p,failObs,async()=>media(replacement.bytes),AbortSignal.timeout(5000));
  await record(p,'image-a',failObs);
  const broken={...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{const r=await tx.query(sql,args);
    if(sql.includes('INSERT INTO metadata_enrichment_selections'))throw Error('injected-image-selection');return r;}}))};
  await assert.rejects(new ArtistImageRepository(broken,store).publish(p,key,failStage,['image-a']),/injected/);
  assert.deepEqual(await snapshot(['metadata_enrichment_selections','cache_entries']),beforeFailure);
  pass('failure after the image cache pointer changed rolls back both the cache row and selection');

  await configure('image-job');const events=[];let responseBytes=replacement.bytes;
  const coordinator=new EnrichmentCoordinator(db,async()=>({id:'image-job',capabilities:['image'],observe:async()=>[observed('image-job',cover)]}),
    {revision:policy,providerOrder:[],imageProviderOrder:['image-job']},e=>events.push(e),{store,load:async()=>media(responseBytes)});
  await coordinator.enqueue(source,p.artistId,'image-job');assert.equal(await coordinator.runNext('images-test'),true);
  assert.equal(events.at(-1).image,'published');assert.equal(events.at(-1).outcome,'completed');
  const complete=await images.read(p);
  responseBytes=new Uint8Array(await readFile(new URL('../apps/api/test/fixtures/images/navidrome-artist-placeholder.webp',import.meta.url)));
  await db.query("UPDATE metadata_enrichment_evidence SET next_attempt_at=clock_timestamp() WHERE provider='image-job'");
  await coordinator.enqueue(source,p.artistId,'image-job');await coordinator.runNext('images-placeholder');
  assert.equal((await db.query("SELECT last_reason FROM metadata_enrichment_evidence WHERE provider='image-job'")).rows[0].last_reason,'invalid_response');
  assert.deepEqual((await images.read(p)).selection,complete.selection);
  pass('coordinator commits validated bytes with the job, and a successful placeholder response preserves the prior photo');

  await configure('image-broken');const failures=[];
  const brokenCoordinator=new EnrichmentCoordinator(broken,async()=>({id:'image-broken',capabilities:['image'],observe:async()=>[observed('image-broken',cover)]}),
    {revision:policy,providerOrder:[],imageProviderOrder:['image-broken']},e=>failures.push(e),{store,load:async()=>media(originalBytes)});
  const saved=await snapshot(['metadata_enrichment_selections','cache_entries']);
  await brokenCoordinator.enqueue(source,p.artistId,'image-broken');await brokenCoordinator.runNext('images-broken');
  assert.equal(failures.at(-1).outcome,'enrichment_failed');assert.deepEqual(await snapshot(['metadata_enrichment_selections','cache_entries']),saved);
  assert.equal((await db.query("SELECT positive FROM metadata_enrichment_evidence WHERE provider='image-broken'")).rows[0].positive,null);
  pass('coordinator failure rolls back new evidence and bytes references together, leaving a recoverable job');

  const entered=gate(),release=gate(),cancel=new AbortController();
  const pending=images.stage(p,observed('image-a',cover),async()=>{entered.resolve();return release.promise;},cancel.signal);
  try{await bounded(entered.promise,'image loader entry');cancel.abort();await bounded(assert.rejects(pending),'image cancellation');}
  finally{cancel.abort();release.resolve(media(originalBytes));}
  pass('cancelled image preparation settles without waiting for an uncooperative loader');
  const latest=await images.read(p);const oldName=(await db.query('SELECT name FROM catalog_artists WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId])).rows[0].name;
  await db.query('UPDATE catalog_artists SET name=name||$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId,' ']);p=await prepared(united);
  assert.equal((await images.read(p))===null,true,'changed identity must not read the old image');
  assert.equal(await images.restore(p,latest.revision),false);assert.equal(await images.adoptLegacy(p),false);
  await db.query('UPDATE catalog_artists SET name=$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId,oldName]);p=await prepared(united);
  assert.equal((await images.read(p))===null,true,'reverting identity must not reactivate the old image');
  assert.deepEqual(await snapshot(protectedTables),before);assert.equal(await referenceRows(),originalEntries);
  pass('corrected identity cannot inherit the old photo through a legacy fallback or rollback');
  console.log(JSON.stringify({checks,maxRssKiB:process.resourceUsage().maxRSS,activeArtists:artists.length,legacyRead,realSameArtistVariants:real.length,networkCalls:0,
    originalObjectsReadOnly:true,originalCacheRowsUnchanged:true}));
}finally{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
