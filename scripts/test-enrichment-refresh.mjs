import assert from 'node:assert/strict';
import {EnrichmentJobs} from '../apps/api/dist/metadata/enrichment/enrichment-jobs.js';
import {EnrichmentRefreshControl} from '../apps/api/dist/metadata/enrichment/enrichment-refresh-control.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
import {EnrichmentRepository} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {ImageWarmRepository} from '../apps/api/dist/cache/image-warm-repository.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
export async function testEnrichmentRefresh({db,fixture,policy,key,pass}){
 const d=fixture.decisions.find(d=>d.memberIds.length>1),source=d.sourceId,id=d.preferredId;
 // This function is called only in the disposable real-catalog test schema.
 await db.query("DELETE FROM background_jobs WHERE kind='metadata_enrichment'");
 await db.query('UPDATE metadata_enrichment_providers SET fetch_enabled=false');
 const repo=new EnrichmentRepository(db),provider='refresh-test',scope={sourceId:source,artistIds:[id]};
 await repo.configureProvider({sourceId:source,provider,configurationRevision:'test-refresh-v1',capabilities:['popular','biography'],fetchEnabled:true,allowedOrigins:['lab-local']},null);
 const t=(await db.query('SELECT * FROM catalog_tracks WHERE source_id=$1 AND remote_artist_id=$2 AND missing_since IS NULL LIMIT 1',[source,id])).rows[0];
 const ranking={context:{metric:'source-order',unit:null,population:'local',period:null,region:null,limit:null,hasMore:false},entries:[{position:1,value:null,issues:[],recording:{
  reference:{kind:'local',value:{sourceId:source,kind:'track',id:t.remote_track_id}},title:t.title,durationMs:t.duration_ms,album:t.album_name,
  credits:[{name:null,reference:{sourceId:source,kind:'artist',id}}],version:{status:'unverified',description:null}}}]};
 const calls=[],events=[],control=new EnrichmentRefreshControl(db,scope),jobs=new EnrichmentJobs(db,scope);
 let during=async()=>{};
 const coordinator=new EnrichmentCoordinator(db,async()=>({id:provider,capabilities:['popular','biography'],observe:async request=>{
   calls.push([...request.capabilities]);await during();
   return request.capabilities.map(capability=>({capability,result:capability==='biography'?{status:'empty',provenance:provenance()}:
    {status:'found',value:ranking,provenance:provenance()}}));
 }}),{revision:policy,providerOrder:[],popularProviderOrder:[provider]},e=>events.push(e),undefined,scope);
 function provenance(){return {provider,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['lab-local'],evidence:['isolated-test']},attribution:[],persistence:'allowed'};}
 assert.equal(await coordinator.enqueueDue(),1);
 assert.equal(await coordinator.runNext('refresh-worker'),true);
 assert.deepEqual(calls,[['popular','biography']]);
 assert.equal(await coordinator.enqueueDue(),0);assert.equal(await coordinator.runNext('refresh-worker'),false);
 assert.equal(await control.enqueueAll(source),1);assert.equal((await control.stats(source)).pending,1);
 await coordinator.runNext('refresh-worker');assert.deepEqual(calls.at(-1),['popular']);
 assert.equal((await control.stats(source)).completed,1);
 const before=(await db.query("SELECT positive,last_success_at FROM metadata_enrichment_evidence WHERE provider=$1 AND capability='biography'",[provider])).rows;
 pass('hourly due sweep is scoped/canonical, fresh evidence causes no HTTP, and the existing manual control forces only Popular');
 // Another click during the first request must survive completion and restart.
 await control.enqueueAll(source);during=async()=>{await control.enqueueAll(source);during=async()=>{};};
 await coordinator.runNext('refresh-worker');assert.equal((await control.stats(source)).pending,1);
 const restarted=new EnrichmentCoordinator(db,async()=>({id:provider,capabilities:['popular'],observe:async request=>{
  calls.push([...request.capabilities]);return [{capability:'popular',result:{status:'found',value:ranking,provenance:provenance()}}];
 }}),{revision:policy,providerOrder:[],popularProviderOrder:[provider]},()=>{},undefined,scope);
 await restarted.runNext('restarted-worker');assert.deepEqual(calls.at(-1),['popular']);assert.equal((await control.stats(source)).pending,0);
 assert.deepEqual((await db.query("SELECT positive,last_success_at FROM metadata_enrichment_evidence WHERE provider=$1 AND capability='biography'",[provider])).rows,before);
 pass('a manual request during HTTP survives completion and a new coordinator; fresh biography is untouched');
 await control.enqueueAll(source);const lease=await jobs.claim('lease-test');assert.ok(lease);
 const retryAt=Date.now()+180000;await control.enqueueAll(source);await jobs.finish(lease,retryAt,'provider_temporarily_unavailable');
 await control.enqueueAll(source);assert.equal(await jobs.claim('cannot-bypass-backoff'),null);
 const state=(await db.query('SELECT available_at FROM background_jobs WHERE id=$1',[lease.id])).rows[0];assert.equal(state.available_at.getTime(),retryAt);
 await db.query("UPDATE background_jobs SET available_at=clock_timestamp() WHERE id=$1",[lease.id]);
 const reclaimed=await jobs.claim('lease-test');assert.ok(reclaimed);
 await db.query("UPDATE background_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[lease.id]);
 const afterCrash=await jobs.claim('after-crash');assert.equal(afterCrash.id,lease.id);assert.notEqual(afterCrash.owner,reclaimed.owner);
 await assert.rejects(jobs.finish(reclaimed,null,null),/ownership expired/);await jobs.finish(afterCrash,null,null);
 pass('manual refresh preserves retry backoff and expired running jobs recover once; old owners cannot finish');
 // Existing sync writes are the invalidation source; timestamps alone are not.
 await db.query('UPDATE catalog_tracks SET last_seen_at=clock_timestamp() WHERE source_id=$1',[source]);
 assert.equal(await coordinator.enqueueDue(),0);
 await db.query('UPDATE catalog_tracks SET duration_ms=duration_ms+1 WHERE source_id=$1 AND remote_track_id=$2',[source,t.remote_track_id]);
 await prepareArtist(db,source,id,policy); // A foreground reader must not hide the invalidation.
 assert.equal(await coordinator.enqueueDue(),1);await coordinator.runNext('catalog-change');
 assert.ok(calls.at(-1).includes('biography'));
 assert.equal(await new EnrichmentJobs(db,{sourceId:source,artistIds:[]}).requestPopular(source),0);
 assert.equal(await new EnrichmentJobs(db,{sourceId:source,artistIds:[]}).claim('out-of-scope'),null);
 pass('catalog changes enqueue renewal, ordinary sync timestamps do not; an empty pilot scope cannot claim or enqueue other artists');
 await db.query('CREATE TABLE cache_entries (LIKE public.cache_entries INCLUDING ALL)');
 // Empty cache in this disposable schema makes all actual catalog covers due.
 const covers=new ImageWarmRepository(db,false);await covers.enqueueCatalogImages();
 const artistOnly=(await db.query(`SELECT a.cover_art_id FROM catalog_artists a WHERE a.source_id=$1
   AND a.missing_since IS NULL AND a.cover_art_id IS NOT NULL
   AND NOT EXISTS(SELECT 1 FROM catalog_albums b WHERE b.source_id=a.source_id AND b.cover_art_id=a.cover_art_id)
   AND NOT EXISTS(SELECT 1 FROM catalog_tracks t WHERE t.source_id=a.source_id AND t.cover_art_id=a.cover_art_id) LIMIT 1`,[source])).rows[0];
 assert.ok(artistOnly);
 assert.equal((await db.query("SELECT count(*)::int n FROM background_jobs WHERE kind='image_warm' AND payload->>'remoteId'=$1",[artistOnly.cover_art_id])).rows[0].n,0);
 assert.ok((await db.query("SELECT count(*)::int n FROM background_jobs WHERE kind='image_warm'")).rows[0].n>0);
 await db.query("UPDATE background_jobs SET status='completed' WHERE kind='image_warm'");
 await db.query(`INSERT INTO background_jobs(kind,dedupe_key,payload) VALUES('image_warm','legacy-artist',
   jsonb_build_object('sourceId',$1::text,'remoteId',$2::text,'size',320))`,[source,artistOnly.cover_art_id]);
 assert.equal(await covers.claim('cover-worker'),null);
 await covers.enqueueCatalogImages();
 assert.equal((await db.query("SELECT status FROM background_jobs WHERE dedupe_key='legacy-artist'")).rows[0].status,'completed');
 pass('independent mode keeps warming real album/track covers but cannot enqueue or claim the legacy artist image writer');

}
