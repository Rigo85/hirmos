// Real catalog in an isolated random schema. No network/provider writes.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {PublishedArtistReader} from '../apps/api/dist/metadata/enrichment/published-artist-reader.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {ObjectStore} from '../apps/api/dist/cache/object-store.js';
import {MusicSourceService} from '../apps/api/dist/music-source/music-source-service.js';
import {MusicSourceRepository} from '../apps/api/dist/music-source/music-source-repository.js';
import {CatalogRepository} from '../apps/api/dist/activity/catalog-repository.js';
import {encodeTrackReference} from '../apps/api/dist/music-source/track-reference.js';
import {buildApp} from '../apps/api/dist/app.js';
import {loadConfig} from '../apps/api/dist/config.js';

const fixture=JSON.parse(readFileSync(process.env.HIRMOS_RELATED_FIXTURE,'utf8'));
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema=`hirmos_reader_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href),repo=new EnrichmentRepository(db),policy='reader-v1';
const reader=new PublishedArtistReader(db,new ObjectStore(process.env.HIRMOS_IMAGE_BASE),policy);
let app,checks=0;const pass=m=>{checks++;console.log(`PASS ${m}`);};
const snapshot=async tables=>{
  const result={};for(const t of tables)result[t]=createHash('sha256').update(JSON.stringify(
    (await db.query(`SELECT row_to_json(t) v FROM ${t} t ORDER BY to_jsonb(t)::text`)).rows)).digest('hex');return result;
};
try {
  const tables=['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members',
    'catalog_sync_runs','background_jobs','cache_entries','cache_object_gc','artist_top_songs_state','artist_top_songs_items',
    'metadata_tag_aliases','metadata_tag_evidence','metadata_provider_cache','resolved_entity_tags'];
  for(const t of tables){await db.query(`CREATE TABLE ${schema}.${t} (LIKE public.${t} INCLUDING ALL)`);
    await db.query(`INSERT INTO ${schema}.${t} OVERRIDING SYSTEM VALUE SELECT * FROM public.${t}`);}
  for(const m of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql',
    '0030_metadata_popular_publication.sql','0031_metadata_artist_images.sql','0032_metadata_recording_identities.sql','0033_metadata_song_selection.sql','0034_metadata_edition_duration.sql'])
    await db.transaction(tx=>tx.query(readFileSync(new URL(`../database/migrations/${m}`,import.meta.url),'utf8')));
  const before=await snapshot(tables),artists=(await db.query(`SELECT source_id,remote_artist_id,biography FROM catalog_artists
    WHERE missing_since IS NULL ORDER BY remote_artist_id`)).rows;
  const counts={artists:artists.length,biographies:0,images:0,popular:0,related:0,genres:0};
  const existingImages=new Set();
  for(const a of artists){const r=await reader.detail(a.source_id,a.remote_artist_id);
    assert.equal(r.biography,null,'untagged historical biography must not be relabeled English');
    if(r.biography)counts.biographies++;if(r.hasImage){counts.images++;existingImages.add(a.remote_artist_id);}if(r.topTracks.length)counts.popular++;
    if(r.similarArtists.length)counts.related++;if(r.genres.length)counts.genres++;
    assert.ok(r.metadataAttribution.every(c=>c.historical));
    assert.ok(r.topTracks.every(t=>t.id));assert.ok(!r.similarArtists.some(s=>s.id===r.artist.id));
  }
  assert.equal(counts.artists,484);assert.equal(counts.images,424);assert.deepEqual(await snapshot(tables),before);
  assert.deepEqual(await reader.imageReferences(artists[0].source_id,artists.map(a=>a.remote_artist_id)),existingImages);
  assert.equal((await reader.imageReferences(randomUUID(),artists.map(a=>a.remote_artist_id))).size,0);
  console.log(JSON.stringify(counts));pass('complete active real catalog reads all fields without provider access or historical mutations');

  const united=fixture.decisions.find(d=>d.memberIds.length>1),source=united.sourceId;
  const preferred=await reader.detail(source,united.preferredId);
  for(const id of united.memberIds)assert.deepEqual(await reader.detail(source,id),preferred);
  assert.equal(preferred.albums.length,14);assert.equal(preferred.songCount,187);
  pass('both confirmed spellings resolve to the same preferred detail, 14 albums and 187 tracks');

  const factory={create(){throw Error('unexpected source/provider call');}},cipher={decrypt(){throw Error('unexpected credential access');}};
  const service=new MusicSourceService(new MusicSourceRepository(db),cipher,factory,undefined,undefined,[],new CatalogRepository(db),
    undefined,undefined,undefined,undefined,undefined,reader);
  const reference=encodeTrackReference(source,united.preferredId),imageUrl=`/api/library/artists/${reference}/image`;
  app=await buildApp({config:loadConfig({NODE_ENV:'test'}),musicSourceService:service,authService:{authenticate:async token=>
    token==='reader-test'?{id:'session',response:{user:{id:'reader-user',role:'user',email:'reader@example.test',displayName:'Reader'},
      expiresAt:new Date(Date.now()+60000).toISOString()}}:null}});
  const headers={cookie:'hirmos_session=reader-test'};
  assert.equal((await app.inject(imageUrl)).statusCode,401);
  const first=await app.inject({url:imageUrl,headers});assert.equal(first.statusCode,200);assert.ok(first.rawPayload.length>0);
  assert.equal(first.headers['cache-control'],'private, no-cache');assert.equal(first.headers['x-hirmos-account-id'],'reader-user');
  assert.ok(first.headers.etag);
  const cached=await app.inject({url:imageUrl,headers:{...headers,'if-none-match':first.headers.etag}});
  assert.equal(cached.statusCode,304);assert.equal(cached.headers['x-hirmos-account-id'],'reader-user');assert.equal(cached.body,'');
  const detail=await service.artist('reader-user',reference);assert.equal(detail.coverUrl,imageUrl);
  assert.equal(detail.albums.length,14);assert.ok(detail.metadataAttribution.length);
  assert.ok(detail.similarArtists.every(a=>a.coverUrl===null||a.coverUrl.startsWith('/api/library/artists/')));
  const cards=await service.artists(500);
  for(const a of cards.artists){const raw=Buffer.from(a.id,'base64url').toString().split('\0')[1];
    assert.equal(a.coverUrl,existingImages.has(raw)?`/api/library/artists/${a.id}/image`:null);}
  await assert.rejects(service.artist('reader-user',encodeTrackReference(randomUUID(),united.preferredId)),/Unknown track reference/);
  pass('authenticated local image serves original bytes and account-bound ETag; source binding and canonical DTO remain intact');

  let missing;
  for(const a of artists){if(!(await reader.detail(source,a.remote_artist_id)).hasImage){missing=a;break;}}
  assert.ok(missing);const absent=await app.inject({url:`/api/library/artists/${encodeTrackReference(source,missing.remote_artist_id)}/image`,headers});
  assert.equal(absent.statusCode,404);assert.equal(absent.json().code,'ARTIST_IMAGE_NOT_AVAILABLE');
  assert.equal(absent.headers['cache-control'],'private, no-store');
  await assert.rejects(service.warmArtistMetadata(source,united.preferredId),/Legacy.*disabled/);
  await assert.rejects(service.refreshArtistTopSongs(source,united.preferredId),/Legacy.*disabled/);
  pass('missing photos are explicit and old enrichment writers cannot run through a published-reader service');

  const old=(await db.query('SELECT detail_fetched_at FROM catalog_artists WHERE source_id=$1 AND remote_artist_id=$2',[source,united.preferredId])).rows[0];
  await db.query('UPDATE catalog_artists SET detail_fetched_at=NULL WHERE source_id=$1 AND remote_artist_id=$2',[source,united.preferredId]);
  const unfetched=await reader.detail(source,united.preferredId);assert.equal(unfetched.albums.length,14);assert.equal(unfetched.songCount,187);
  await db.query('UPDATE catalog_artists SET detail_fetched_at=$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,united.preferredId,old.detail_fetched_at]);
  pass('album and track visibility does not depend on a previously completed external enrichment');

  const p=await prepareArtist(db,source,united.preferredId,policy),key=enrichmentContextKey(['en'],'US');
  const legacy=await repo.legacyBiography(p);assert.ok(legacy);
  await repo.configureProvider({sourceId:source,provider:'reviewed-local',configurationRevision:'v1',capabilities:['biography'],
    fetchEnabled:true,allowedOrigins:['lab-local']},null);
  const attempt=await repo.begin(p,'reviewed-local','biography',key,p.revision,60000,true);assert.equal(attempt.status,'started');
  await repo.complete(attempt.ticket,{capability:'biography',result:{status:'found',value:{...legacy.value,language:'en'},
    provenance:{provider:'reviewed-local',observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['lab-local'],evidence:['test-only']},
      attribution:[{name:'Archived text test',url:'https://example.test/credit',license:'Test-only'}],persistence:'allowed'}}},720);
  assert.equal(await repo.publishBiography(p,p.revision,key,['reviewed-local']),'published');
  const published=await service.artist('reader-user',reference);assert.equal(published.biography,legacy.value.text);
  assert.deepEqual(published.metadataAttribution.find(c=>c.field==='biography'),{field:'biography',historical:false,
    sources:[{name:'Archived text test',url:'https://example.test/credit',license:'Test-only'}]});
  const name=preferred.artist.name;
  await db.query('UPDATE catalog_artists SET name=name||$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId,' ']);
  const changed=await reader.detail(source,p.artistId);assert.equal(changed.biography,null);
  assert.ok(!changed.metadataAttribution.some(c=>c.field==='biography'));
  await db.query('UPDATE catalog_artists SET name=$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,p.artistId,name]);
  assert.equal((await reader.detail(source,p.artistId)).biography,null);
  pass('published biography carries its own attribution and invalid identity cannot resurrect legacy text, even after reverting');

  // Only the controlled publication above changed the legacy biography projection.
  assert.equal((await db.query('SELECT count(*)::int n FROM background_jobs')).rows[0].n,0);
  assert.deepEqual(await snapshot(tables.filter(t=>t!=='catalog_artists')),Object.fromEntries(Object.entries(before).filter(([t])=>t!=='catalog_artists')));
  pass('reader integration does not enqueue work or alter original cache, rankings, tags, albums or tracks');
  console.log(JSON.stringify({checks,schema,networkCalls:0}));
}finally{await app?.close();await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
