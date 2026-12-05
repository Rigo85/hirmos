// Disposable schema and object directory; never changes the library schema.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {CatalogRepository} from '../apps/api/dist/activity/catalog-repository.js';
import {CacheRepository} from '../apps/api/dist/cache/cache-repository.js';
import {ImageCacheService} from '../apps/api/dist/cache/image-cache-service.js';
import {ObjectStore} from '../apps/api/dist/cache/object-store.js';
import {ArtistImageRepository} from '../apps/api/dist/metadata/enrichment/artist-image-repository.js';
import {PublishedArtistReader} from '../apps/api/dist/metadata/enrichment/published-artist-reader.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';

const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['localhost','127.0.0.1'].includes(url.hostname));assert.equal(url.pathname,'/hirmos_metadata_test');
const admin=createDatabase(url.href),schema='isolated_images_'+randomUUID().replaceAll('-','');
await admin.query('CREATE SCHEMA '+schema);url.searchParams.set('options','-c search_path='+schema+',public');
const db=createDatabase(url.href),dir=mkdtempSync(join(tmpdir(),'hirmos-image-isolation-'));
const store=new ObjectStore(dir);await store.initialize();
const source=randomUUID(),policy='isolated-image-test',catalog=new CatalogRepository(db);
const images=new ArtistImageRepository(db,store),reader=new PublishedArtistReader(db,store,policy);
const bytes=await sharp({create:{width:64,height:64,channels:3,background:'#d9a74b'}}).png().toBuffer();
const media=()=>({status:200,body:new ReadableStream({start(c){c.enqueue(bytes);c.close();}}),contentType:'image/png',contentLength:String(bytes.length),contentRange:null,acceptRanges:null,etag:null});
let checks=0;const pass=name=>console.log('PASS '+ ++checks+' '+name);
try{
  for(const f of readdirSync(new URL('../database/migrations/',import.meta.url)).filter(f=>/^\d.*\.sql$/.test(f)).sort())
    await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/'+f,import.meta.url),'utf8')));
  await db.query("INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled) VALUES($1,'Isolated','opensubsonic','https://example.invalid',$2,1,true)",[source,Buffer.alloc(0)]);
  await catalog.observeArtists(source,[{id:'artist',name:'Artist',albumCount:1,coverArtId:'source-artist-photo',musicBrainzId:null,favorite:false}]);
  let p=await prepareArtist(db,source,'artist',policy);
  assert.equal(await images.read(p),null);
  // Reproduce a source sync plus a cache fill after an initially clean state.
  const cache=new ImageCacheService(new CacheRepository(db),store);
  const filled=await cache.get({sourceId:source,remoteId:'source-artist-photo',size:320,load:async()=>media()});await filled.body.cancel();
  assert.equal(await images.read(p),null);assert.equal(await images.adoptLegacy(p),false);
  assert.equal((await reader.imageReferences(source,['artist'])).size,0);
  assert.equal((await reader.detail(source,'artist')).hasImage,false);assert.equal(await reader.image(source,'artist'),null);
  pass('source sync and old cached photo cannot repopulate independent artist readers');
  assert.equal(await catalog.isLibraryCover(source,'source-artist-photo'),false);
  assert.equal(await catalog.isLibraryCover(source,'unknown'),false);
  await catalog.observeAlbums(source,[{id:'album',name:'Album',artist:'Artist',artistId:'artist',coverArtId:'album-cover',songCount:1,durationMs:1000,year:null,genres:[],favorite:false}]);
  assert.equal(await catalog.isLibraryCover(source,'album-cover'),true);
  assert.equal(await catalog.isLibraryCover(randomUUID(),'album-cover'),false);
  await db.query("UPDATE catalog_albums SET cover_art_id='source-artist-photo' WHERE source_id=$1",[source]);
  assert.equal(await catalog.isLibraryCover(source,'source-artist-photo'),true);
  assert.equal((await reader.imageReferences(source,['artist'])).size,0);
  await db.query('UPDATE catalog_albums SET missing_since=clock_timestamp() WHERE source_id=$1',[source]);
  assert.equal(await catalog.isLibraryCover(source,'source-artist-photo'),false);
  pass('catalog allows live album references, scopes sources and rejects missing/unknown covers');
  const er=new EnrichmentRepository(db),key=enrichmentContextKey(['en'],'US');
  await er.configureProvider({sourceId:source,provider:'fixture',configurationRevision:'v1',capabilities:['image'],fetchEnabled:true,allowedOrigins:['fixture']},null);
  p=await prepareArtist(db,source,'artist',policy);
  const observation={capability:'image',result:{status:'found',value:{locator:{kind:'remote-image',url:'https://example.invalid/image.png'}},provenance:{provider:'fixture',observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['fixture'],evidence:['isolated']},attribution:[{name:'Fixture',url:null,license:null}],persistence:'allowed'}}};
  const attempt=await er.begin(p,'fixture','image',key,p.revision,60000,true);assert.equal(attempt.status,'started');await er.complete(attempt.ticket,observation,720);
  const staged=await images.stage(p,observation,async()=>media(),AbortSignal.timeout(5000));
  assert.equal(await images.publish(p,key,staged,['fixture']),'published');
  const current=await images.read(p);assert.ok(current);assert.equal(current.kind,'selected');await current.media.body.cancel();
  assert.ok((await reader.imageReferences(source,['artist'])).has('artist'));assert.equal((await reader.detail(source,'artist')).hasImage,true);
  const failure=await er.begin(p,'fixture','image',key,p.revision,60000,true);assert.equal(failure.status,'started');
  await er.complete(failure.ticket,{capability:'image',result:{status:'failed',reason:'temporary',retryAt:null}},720);
  const retained=await images.read(p);assert.equal(retained.selection.value.contentHash,current.selection.value.contentHash);await retained.media.body.cancel();
  pass('new provider selection is readable and a temporary provider failure preserves it');
  console.log(JSON.stringify({checks,externalRequests:0}));
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();rmSync(dir,{recursive:true,force:true});}
