// Isolated schema; verifies manual group authority without HTTP or library writes.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readdirSync,readFileSync} from 'node:fs';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist,catalogTransaction} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {ArtistUnions} from '../apps/api/dist/metadata/enrichment/artist-unions.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {RecordingIdentityRepository,recordingFingerprint,recordingCatalogColumns,reviewedRecordingReferences} from '../apps/api/dist/metadata/enrichment/recording-identity-repository.js';
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');assert.ok(['127.0.0.1','localhost'].includes(url.hostname));assert.equal(url.pathname,'/hirmos_metadata_test');
const admin=createDatabase(url.href),schema='recording_groups_'+randomUUID().replaceAll('-','');await admin.query('CREATE SCHEMA '+schema);
url.searchParams.set('options','-c search_path='+schema+',public');const db=createDatabase(url.href);
const source=randomUUID(),policy='recording-group-test',mbid=randomUUID(),unions=new ArtistUnions(db),artists=new ArtistIdentityRepository(db),recordings=new RecordingIdentityRepository(db);
let checks=0;const pass=name=>console.log('PASS '+ ++checks+' '+name);
const prep=id=>prepareArtist(db,source,id,policy);
const artist=(id,name)=>db.query('INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,$2,$3)',[source,id,name]);
const track=(id,owner)=>db.query("INSERT INTO catalog_tracks(source_id,remote_track_id,title,artist_name,remote_artist_id,album_name,duration_ms) VALUES($1,$2,$2,'Artist',$3,'Album',180000)",[source,id,owner]);
async function reviewArtist(id,action='confirm',reviewer='operator:test'){
 const p=await prep(id),links=await artists.links(source,id,policy),link=links.find(l=>l.namespace==='musicbrainz'),reference={namespace:'musicbrainz',kind:'artist',id:mbid};
 return artists.review({requestId:randomUUID(),sourceId:source,requestedId:id,selectionRevision:policy,expectedTargetRevision:p.revision,
 expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:link?.revision??null,reference,action,reviewer,reason:'Isolated group authority review',evidence:action==='confirm'?[{reference,sha256:'a'.repeat(64),localTrackIds:[]}]:[]});
}
async function reviewTrack(id,requested='a'){
 const p=await prep(requested),t=(await db.query(`SELECT ${recordingCatalogColumns} FROM catalog_tracks WHERE source_id=$1 AND remote_track_id=$2`,[source,id])).rows[0];
 const l=(await db.query("SELECT revision::text FROM metadata_recording_identity_links WHERE source_id=$1 AND remote_track_id=$2 AND namespace='musicbrainz'",[source,id])).rows[0];
 const reference={namespace:'musicbrainz',kind:'recording',id:'recording-'+id};
 return recordings.review({requestId:randomUUID(),sourceId:source,requestedId:requested,selectionRevision:policy,trackId:id,
 expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedTrackFingerprint:recordingFingerprint(t),expectedLinkRevision:l?.revision??null,
 reference,action:'confirm',reviewer:'automatic:recording-consensus:test',reason:'Isolated recording proof',evidence:[{reference,sha256:'b'.repeat(64)}]});
}
async function references(id){const p=await prep(id);return catalogTransaction(db,source,p.epoch,async tx=>reviewedRecordingReferences(tx,p.context,(await tx.query(`SELECT ${recordingCatalogColumns} FROM catalog_tracks WHERE source_id=$1 ORDER BY remote_track_id`,[source])).rows));}
try{
 for(const f of readdirSync(new URL('../database/migrations/',import.meta.url)).filter(f=>/^\d.*\.sql$/.test(f)).sort())await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/'+f,import.meta.url),'utf8')));
 await db.query("INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled) VALUES($1,'Isolated','opensubsonic','https://example.invalid',$2,1,true)",[source,Buffer.alloc(0)]);
 await artist('a','EMILE');await track('ta','a');const initial=await reviewArtist('a');await reviewTrack('ta');assert.equal((await references('a')).length,1);
 await artist('b','Émile');await track('tb','b');await unions.reconcile(source);
 let p=await prep('a');assert.equal(p.artistId,'b');assert.equal(p.context.confirmedIdentities[0].authority,'manual');
 const link=(await db.query('SELECT local_identity_revision,review_id FROM metadata_artist_identity_links WHERE review_id=$1',[initial.reviewId])).rows[0];assert.notEqual(link.local_identity_revision,p.context.identityRevision);
 await reviewTrack('tb','b');assert.deepEqual((await references('b')).map(r=>r.trackId),['ta','tb']);
 pass('group uses the surviving receipt when representative and identity revision differ from its origin');
 await db.query("UPDATE catalog_artists SET missing_since=clock_timestamp() WHERE remote_artist_id='a'");
 assert.deepEqual((await references('b')).map(r=>r.trackId),['ta','tb']);await reviewTrack('tb','b');
 pass('missing confirmation origin retains valid recording authority while another variant survives');
 await db.query("UPDATE catalog_artists SET missing_since=clock_timestamp() WHERE remote_artist_id='b'");await assert.rejects(prep('b'));
 await db.query("UPDATE catalog_artists SET missing_since=NULL WHERE remote_artist_id IN ('a','b')");
 assert.equal((await references('b')).length,2);pass('all variants absent exposes no artist; return restores only the still-valid receipt');
 const audit=(await db.query("SELECT id FROM artist_union_audit WHERE normalized_key='emile' ORDER BY created_at DESC LIMIT 1")).rows[0].id;
 await unions.undo(source,audit,'operator:test');assert.deepEqual((await references('a')).map(r=>r.trackId),['ta']);assert.deepEqual(await references('b'),[]);
 await assert.rejects(reviewTrack('tb','b'),/conflicts/);await assert.rejects(reviewTrack('tb','a'),/conflicts/);
 pass('split removes authority from the other variant and never permits foreign tracks');
 await reviewArtist('a','revoke');assert.deepEqual(await references('a'),[]);await assert.rejects(reviewTrack('ta'),/conflicts/);
 await reviewArtist('a');assert.deepEqual(await references('a'),[]);await reviewTrack('ta');assert.equal((await references('a')).length,1);
 pass('revocation blocks reading/writing; reconfirming the same MBID does not revive old recording proofs');
 await db.query("UPDATE catalog_tracks SET title='Changed' WHERE remote_track_id='ta'");await db.query("UPDATE catalog_tracks SET title='ta' WHERE remote_track_id='ta'");
 assert.deepEqual(await references('a'),[]);await reviewTrack('ta');assert.equal((await references('a')).length,1);
 pass('track A-to-B-to-A still requires a new recording review');
 await artist('c','Unrelated');await track('tc','c');await assert.rejects(reviewTrack('tc','a'),/conflicts/);
 pass('unrelated artists cannot borrow the manual group receipt');
 console.log(JSON.stringify({checks,externalRequests:0}));
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();}
