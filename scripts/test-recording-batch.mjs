// Disposable local SQL end-to-end test; no provider HTTP.
import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {readFile,readdir} from 'node:fs/promises';import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {PostgresMusicBrainzReader} from '../apps/api/dist/metadata/enrichment/musicbrainz-sql-session.js';
import {prepareArtist,catalogTransaction} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {RecordingIdentityRepository,recordingFingerprint} from '../apps/api/dist/metadata/enrichment/recording-identity-repository.js';
import {RecordingCorrespondenceService} from '../apps/api/dist/metadata/enrichment/recording-correspondence-service.js';
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');assert.equal(url.hostname,'127.0.0.1');assert.equal(url.pathname,'/hirmos_core_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();const suffix=randomUUID().replaceAll('-',''),schema='hirmos_batch_'+suffix,mbName='hirmos_mb_test_batch_'+suffix;
await admin.query('CREATE SCHEMA '+schema);await admin.query('CREATE DATABASE '+mbName);
const mbUrl=new URL('/'+mbName,url);url.searchParams.set('options','-c search_path='+schema);
const db=createDatabase(url.href),mb=new pg.Client({connectionString:mbUrl.href}),reader=new PostgresMusicBrainzReader(mbUrl.href);await mb.connect();
const policy='batch-regression',artist=randomUUID(),ids=[randomUUID(),randomUUID(),randomUUID()];
try{
 await mb.query(`CREATE SCHEMA musicbrainz;
 CREATE FUNCTION musicbrainz.musicbrainz_unaccent(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT $1';
 SET search_path=musicbrainz,public;
 CREATE TABLE replication_control(current_schema_sequence int,current_replication_sequence bigint);
 INSERT INTO replication_control VALUES(31,190935);
 CREATE TABLE artist(id int PRIMARY KEY,gid uuid UNIQUE,name text);
 CREATE TABLE artist_alias(name text); CREATE TABLE artist_credit_name(artist_credit int,artist int,name text);
 CREATE TABLE artist_gid_redirect(gid uuid PRIMARY KEY,new_id int);
 CREATE TABLE recording(id int PRIMARY KEY,gid uuid UNIQUE,name text,length int,comment text,artist_credit int);
 CREATE TABLE recording_gid_redirect(gid uuid PRIMARY KEY,new_id int);
 CREATE TABLE release(id int PRIMARY KEY,gid uuid,name text);
 CREATE TABLE medium(id int PRIMARY KEY,release int,name text,position int);
 CREATE TABLE track(id int PRIMARY KEY,gid uuid,name text,length int,recording int,artist_credit int,medium int,position int);
 CREATE TABLE isrc(recording int,isrc text); CREATE TABLE l_recording_work(entity0 int,entity1 int,link int);
 CREATE TABLE link(id int,link_type int); CREATE TABLE link_type(id int,name text);
 CREATE TABLE work(id int,gid uuid,name text); CREATE TABLE link_attribute(link int,attribute_type int); CREATE TABLE link_attribute_type(id int,name text);
 RESET search_path`);

 await mb.query("INSERT INTO musicbrainz.artist VALUES(1,$1,'Artist')",[artist]);await mb.query("INSERT INTO musicbrainz.artist_credit_name VALUES(1,1,'Artist')");
 for(let i=0;i<3;i++)await mb.query("INSERT INTO musicbrainz.recording VALUES($1,$2,$3,100000,'',1)",[i+1,ids[i],['First song','Second song','Manual song'][i]]);
 await mb.query(await readFile(new URL('../tools/musicbrainz-sql/profile.sql',import.meta.url),'utf8'));
 for(const f of (await readdir(new URL('../database/migrations/',import.meta.url))).filter(f=>f.endsWith('.sql')).sort())await db.query(await readFile(new URL('../database/migrations/'+f,import.meta.url),'utf8'));
 const source=(await db.query("INSERT INTO music_sources(name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled) VALUES('Test','navidrome','https://music.example.test',decode('00','hex'),1,true) RETURNING id")).rows[0].id;
 await db.query("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'artist','Artist')",[source]);
 for(let i=0;i<3;i++)await db.query("INSERT INTO catalog_tracks(source_id,remote_track_id,remote_artist_id,title,artist_name,album_name,duration_ms) VALUES($1,$2,'artist',$3,'Artist','Album',100000)",[source,['a','b','manual'][i],['First song','Second song','Manual song'][i]]);
 const context=()=>prepareArtist(db,source,'artist',policy);let p=await context();
 await new ArtistIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:'artist',selectionRevision:policy,expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,reference:{namespace:'musicbrainz',kind:'artist',id:artist},action:'confirm',reviewer:'operator:test',reason:'Controlled fixture',evidence:[{sha256:'a'.repeat(64),reference:{namespace:'musicbrainz',kind:'artist',id:artist},localTrackIds:[]}]});
 p=await context();const track=(await db.query("SELECT * FROM catalog_tracks WHERE remote_track_id='manual'")).rows[0];
 await new RecordingIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:'artist',selectionRevision:policy,expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,trackId:'manual',expectedTrackFingerprint:recordingFingerprint(track),reference:{namespace:'musicbrainz',kind:'recording',id:ids[2]},action:'confirm',reviewer:'operator:test',reason:'Keep this manual decision',evidence:[{sha256:'b'.repeat(64),reference:{namespace:'musicbrainz',kind:'recording',id:ids[2]}}]});
 const links=async()=>(await db.query('SELECT remote_track_id,state,revision::text,review_id FROM metadata_recording_identity_links ORDER BY remote_track_id')).rows;
 const manual=(await links())[0],service=new RecordingCorrespondenceService(db,reader);
 async function stage(){const p=await context();return{p,staged:await service.prepare(p,new AbortController().signal,()=>{})};}
 let next=await stage();await catalogTransaction(db,source,next.p.epoch,tx=>next.staged.apply(tx),true);
 const before=await links();assert.deepEqual(before.map(r=>r.state),['confirmed','confirmed','confirmed']);assert.deepEqual(before[2],manual);
 await mb.query('DELETE FROM musicbrainz.recording WHERE id=1');await mb.query('UPDATE hirmos_mb_search.profile SET generation=gen_random_uuid()');
 next=await stage();await assert.rejects(catalogTransaction(db,source,next.p.epoch,async tx=>{await next.staged.apply(tx);throw Error('rollback test');},true),/rollback test/);assert.deepEqual(await links(),before);
 await catalogTransaction(db,source,next.p.epoch,tx=>next.staged.apply(tx),true);
 const after=await links();assert.deepEqual(after.map(r=>r.state),['needs_review','confirmed','confirmed']);assert.notEqual(after[1].review_id,before[1].review_id);assert.deepEqual(after[2],manual);
 console.log('PASS mixed invalidation and confirmation share one atomic publication; manual decision preserved');
 // A staged proof must still reject an unrelated catalog edit.
 next=await stage();await db.query("UPDATE catalog_tracks SET title=title||' changed' WHERE remote_track_id='b'");
 await assert.rejects(catalogTransaction(db,source,next.p.epoch,tx=>next.staged.apply(tx),true),/context changed/);
 console.log('PASS unrelated catalog mutation rejects stale batch');
}finally{await reader.close();await mb.end();await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.query('DROP DATABASE '+mbName);await admin.end();}
