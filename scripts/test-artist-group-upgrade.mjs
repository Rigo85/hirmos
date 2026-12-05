import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
const url=new URL('postgresql://postgres@127.0.0.1:55447/hirmos_crossreview');const admin=createDatabase(url.href);
assert.equal((await admin.query('SELECT current_database() db')).rows[0].db,'hirmos_crossreview');
const schema='upgrade_'+randomUUID().replaceAll('-','');await admin.query('CREATE SCHEMA '+schema);url.searchParams.set('options','-c search_path='+schema+',public');const db=createDatabase(url.href);
const source=randomUUID(),canonical=randomUUID();
try{
 for(const f of readdirSync(new URL('../database/migrations/',import.meta.url)).filter(f=>/^\d.*\.sql$/.test(f)&&f<'0047').sort())await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/'+f,import.meta.url),'utf8')));
 await db.query(`INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled) VALUES($1,'Upgrade fixture','opensubsonic','https://example.invalid',$2,1,true)`,[source,Buffer.alloc(0)]);
 await db.query("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'origin',' LEGACY '),($1,'preferred','Legacy'),($1,'revoked','Revoked'),($1,'invalid','Invalid')",[source]);
 await db.query("INSERT INTO canonical_artists(id,display_name) VALUES($1,'Legacy')",[canonical]);
 await db.query("INSERT INTO canonical_artist_members(canonical_artist_id,source_id,remote_artist_id,linked_by,preferred_for_navigation) VALUES($1,$2,'origin','normalized-name',true),($1,$2,'preferred','normalized-name',false)",[canonical,source]);
 const receipt=randomUUID();
 for(const [id,state,review] of [['origin','confirmed',receipt],['revoked','revoked',randomUUID()],['invalid','needs_review',randomUUID()]]){
  const mbid=randomUUID();await db.query(`INSERT INTO metadata_artist_identity_reviews(request_id,request_hash,source_id,remote_artist_id,namespace,external_id,revision,action,local_identity_revision,catalog_revision,reviewer,reason,evidence)
   VALUES($1,$2,$3,$4,'musicbrainz',$5,1,$6,$2,1,'operator:test','Existing decision','[{}]')`,[review,'a'.repeat(64),source,id,mbid,state==='revoked'?'revoke':'confirm']);
  await db.query(`INSERT INTO metadata_artist_identity_links(source_id,remote_artist_id,namespace,external_id,revision,local_identity_revision,state,review_id)
   VALUES($1,$2,'musicbrainz',$3,1,$4,$5,$6)`,[source,id,mbid,'a'.repeat(64),state,review]);
 }
 await db.query(`INSERT INTO background_jobs(kind,dedupe_key,payload,status,available_at,last_error_code) VALUES('metadata_enrichment','paused',$1,'failed','infinity','operator_paused')`,[JSON.stringify({sourceId:source,remoteId:'origin',provider:'fixture'})]);
 const hash=async()=>createHash('sha256').update(JSON.stringify((await db.query('SELECT * FROM metadata_artist_identity_reviews ORDER BY request_id')).rows)).digest('hex');const before=await hash();
 const sql=readFileSync(new URL('../database/migrations/0047_artist_group_continuity.sql',import.meta.url),'utf8');
 await assert.rejects(db.transaction(async tx=>{await tx.query(sql);throw Error('rollback fixture');}),/rollback fixture/);
 assert.equal((await db.query("SELECT to_regclass('metadata_manual_identity_grants') v")).rows[0].v,null);assert.equal(await hash(),before);
 await db.transaction(tx=>tx.query(sql));assert.equal(await hash(),before);
 assert.equal((await db.query('SELECT count(*)::int n FROM metadata_manual_identity_grants')).rows[0].n,1);
 const p=await prepareArtist(db,source,'origin','upgrade-test');assert.equal(p.artistId,'preferred');assert.equal(p.context.confirmedIdentities[0].evidenceIds[0],'review:'+receipt);
 assert.equal((await db.query("SELECT hirmos_metadata_paused($1,'preferred','fixture') v",[source])).rows[0].v,true);
 for(const [id,state] of [['invalid','needs_review'],['revoked','revoked']])assert.equal((await db.query('SELECT state FROM metadata_artist_identity_links WHERE remote_artist_id=$1',[id])).rows[0].state,state);
 console.log(JSON.stringify({checks:1,upgradeAndRollback:true,originalReviewsUnchanged:true,pausedGroup:true,invalidAndRevokedNotResurrected:true}));
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();}
