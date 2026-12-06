// Exclusive disposable schema. No external requests or user/catalog mutations.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist,transactionDatabase,CatalogContextChanged} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {RelatedRepository} from '../apps/api/dist/metadata/enrichment/related-repository.js';
import {RelatedClosingPass} from '../apps/api/dist/metadata/enrichment/related-closing-pass.js';
import {ImageWarmRepository} from '../apps/api/dist/cache/image-warm-repository.js';
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');assert.ok(['127.0.0.1','localhost'].includes(url.hostname));assert.equal(url.pathname,'/hirmos_metadata_test');
const admin=createDatabase(url.href),schema='local_closing_'+randomUUID().replaceAll('-','');await admin.query('CREATE SCHEMA '+schema);
url.searchParams.set('options','-c search_path='+schema+',public');const db=createDatabase(url.href);
const source=randomUUID(),mbidB=randomUUID(),mbidC=randomUUID(),policy='closing-test',key=enrichmentContextKey(['en'],'US'),provider='test-related';
const repo=new RelatedRepository(db),er=new EnrichmentRepository(db),identities=new ArtistIdentityRepository(db);
const prep=id=>prepareArtist(db,source,id,policy);let checks=0;const pass=name=>console.log('PASS '+ ++checks+' '+name);
const snapshot=async(tx,table)=>(await tx.query(`SELECT md5(COALESCE(string_agg(md5(to_jsonb(t)::text),'' ORDER BY to_jsonb(t)::text),'')) hash FROM ${table} t`)).rows[0].hash;
async function confirm(id,mbid){const p=await prep(id),reference={namespace:'musicbrainz',kind:'artist',id:mbid};await identities.review({requestId:randomUUID(),sourceId:source,requestedId:id,selectionRevision:policy,expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,reference,action:'confirm',reviewer:'operator:test',reason:'Isolated reviewed artist',evidence:[{reference,sha256:'a'.repeat(64),localTrackIds:[]}]});}
async function rollback(op){const undo=Symbol();try{await db.transaction(async tx=>{await op(transactionDatabase(tx));throw undo;});}catch(e){if(e!==undo)throw e;}}
try{
 for(const f of readdirSync(new URL('../database/migrations/',import.meta.url)).filter(f=>/^\d.*\.sql$/.test(f)).sort())await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/'+f,import.meta.url),'utf8')));
 await db.query("INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled) VALUES($1,'Isolated','opensubsonic','https://example.invalid',$2,1,true)",[source,Buffer.alloc(0)]);
 for(const id of ['a','b','c'])await db.query('INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,$2,$2)',[source,id]);
 await confirm('b',mbidB);await er.configureProvider({sourceId:source,provider,configurationRevision:'v1',capabilities:['related'],fetchEnabled:true,allowedOrigins:[provider]},null);
 let p=await prep('a');const attempt=await er.begin(p,provider,'related',key,p.revision,60000,true);assert.equal(attempt.status,'started');
 await er.complete(attempt.ticket,{capability:'related',result:{status:'found',value:[mbidB,mbidC].map(id=>({name:'external',reference:{namespace:'musicbrainz',kind:'artist',id}})),provenance:{provider,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:[provider],evidence:['test']},attribution:[],persistence:'allowed'}}},720);
 assert.equal(await repo.publish(p,key,[provider]),'published');assert.equal((await repo.read(p)).selection.value.entries.length,1);
 await confirm('c',mbidC);p=await prep('a');const before=await snapshot(db,'metadata_enrichment_evidence');
 assert.equal(await repo.publish(p,key,[provider]),'retained');assert.equal(await repo.revalidate(p,key,[provider]),'published');assert.equal((await repo.read(p)).selection.value.entries.length,2);
 assert.equal(await snapshot(db,'metadata_enrichment_evidence'),before);assert.equal(await repo.revalidate(p,key,[provider]),'retained');pass('closing adds newly confirmed peers without HTTP or rewriting evidence; strict late-publication fence remains');
 for(const [name,sql] of [
  ['expired',"UPDATE metadata_enrichment_evidence SET positive_expires_at=clock_timestamp()-interval '1 second'"],
  ['disabled',"UPDATE metadata_enrichment_providers SET fetch_enabled=false"],
  ['provider-changed',"UPDATE metadata_enrichment_providers SET revision=revision+1"],
  ['different-identity',"UPDATE metadata_enrichment_evidence SET positive_identity_hash=repeat('b',64)"],
  ['origin-denied',"UPDATE metadata_enrichment_providers SET allowed_origins=ARRAY['other']"],
  ['paused',"INSERT INTO metadata_artist_pauses(source_id,remote_artist_id,provider,reviewer) SELECT source_id,remote_artist_id,provider,'operator:test' FROM metadata_enrichment_evidence"],
 ])await rollback(async tx=>{await tx.query(sql);await tx.query("DELETE FROM metadata_enrichment_selections WHERE capability='related'");assert.equal(await new RelatedRepository(tx).revalidate(p,key,[provider]),'retained');});
 pass('expiry, provider enablement/revision, identity, origin and operator pauses guard cached revalidation');
 await rollback(async tx=>{await tx.query("UPDATE metadata_enrichment_selections SET publication_paused=true WHERE capability='related'");assert.equal(await new RelatedRepository(tx).revalidate(p,key,[provider]),'paused');});
 await rollback(async tx=>{await tx.query('UPDATE metadata_enrichment_targets SET revision=revision+1');await assert.rejects(new RelatedRepository(tx).revalidate(p,key,[provider]),CatalogContextChanged);});
 pass('manual publication pause and concurrent target changes remain protected');
 await rollback(async tx=>{await tx.query("UPDATE metadata_artist_identity_links SET state='revoked',effective_active=false WHERE external_id=$1",[mbidC]);const now=await prepareArtist(tx,source,'a',policy);assert.equal(await new RelatedRepository(tx).revalidate(now,key,[provider]),'published');assert.equal((await new RelatedRepository(tx).read(now)).selection.value.entries.length,1);});pass('revoked peer is not republished from cached evidence');
 const events=[],closing=()=>new RelatedClosingPass(db,policy,key,[provider],undefined,e=>events.push(e));
 const closer=closing();await db.query("INSERT INTO background_jobs(kind,dedupe_key,payload) VALUES('metadata_enrichment','test-job',jsonb_build_object('sourceId',$1::text,'remoteId','a','provider',$2::text))",[source,provider]);
 await closer.run();assert.equal(events.length,0);
 await db.query("UPDATE background_jobs SET status='completed',updated_at=clock_timestamp() WHERE dedupe_key='test-job'");await closer.run();assert.equal(events.length,1);await closer.run();assert.equal(events.length,1);
 await closing().run();assert.equal(events.length,2);assert.equal(events[1].changed,0);pass('waits for runnable work, runs once per drain and safely repeats after process restart');
 await db.query("UPDATE background_jobs SET status='failed',available_at=clock_timestamp()+interval '1 hour',updated_at=clock_timestamp() WHERE dedupe_key='test-job'");await closer.run();assert.equal(events.length,3);
 await rollback(async tx=>{await tx.query("UPDATE background_jobs SET status='running',lease_expires_at=clock_timestamp()-interval '1 second' WHERE dedupe_key='test-job'");await tx.query("UPDATE metadata_enrichment_providers SET blocked_reason='authorization',retry_at=NULL");const seen=[];await new RelatedClosingPass(tx,policy,key,[provider],undefined,e=>seen.push(e)).run();assert.equal(seen.length,1);});
 const controller=new AbortController();controller.abort();await assert.rejects(closing().run(controller.signal));pass('future backoff does not strand closing; shutdown aborts the pass');
 await db.query("UPDATE catalog_artists SET cover_art_id='artist-photo' WHERE remote_artist_id='a'");
 await db.query("INSERT INTO catalog_albums(source_id,remote_album_id,name,artist_name,cover_art_id) VALUES($1,'album','Album','Artist','album-cover')",[source]);
 await db.query("INSERT INTO catalog_tracks(source_id,remote_track_id,title,artist_name,album_name,cover_art_id) VALUES($1,'track','Track','Artist','Album','track-cover')",[source]);
 await new ImageWarmRepository(db,true).enqueueCatalogImages();const warm=new ImageWarmRepository(db,false);
 const jobs=await Promise.all([warm.claim('one'),warm.claim('two')]);assert.ok(jobs.every(Boolean));assert.equal(new Set(jobs.map(j=>j.id)).size,2);assert.deepEqual(jobs.map(j=>j.remoteId).sort(),['album-cover','track-cover']);assert.equal(await warm.claim('three'),null);
 await db.query("UPDATE background_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE kind='image_warm' AND status='running'");assert.ok(await warm.claim('recovery'));pass('image claim preserves concurrent leases, recovery and artist-image isolation');
 console.log(JSON.stringify({checks,externalRequests:0}));
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();}
