// Regression for statement-scoped activity and bulk catalog writes. Disposable DB only.
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readdirSync,readFileSync} from 'node:fs';
import {createDatabase} from '../apps/api/dist/db/database.js';
const url=new URL(process.env.HIRMOS_WRITE_TEST_URL??'postgresql://postgres@127.0.0.1:55447/hirmos_crossreview');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname));
assert.ok(['/hirmos_crossreview','/hirmos_writecost_test'].includes(url.pathname));
assert.ok(['55447','55448'].includes(url.port));
const admin=createDatabase(url.href);
assert.equal((await admin.query('SELECT current_database() db')).rows[0].db,url.pathname.slice(1));
const schema='writecost_'+randomUUID().replaceAll('-','');await admin.query('CREATE SCHEMA '+schema);
url.searchParams.set('options','-c search_path='+schema+',public -c statement_timeout=15000');
const db=createDatabase(url.href),source=randomUUID(),otherSource=randomUUID(),times=[];
let checks=0;const pass=name=>console.log('PASS '+ ++checks+' '+name);
const q=(sql,args)=>db.query(sql,args);
const fingerprint=async()=>createHash('sha256').update(JSON.stringify((await q(`
 SELECT jsonb_agg(to_jsonb(l) ORDER BY l.source_id,l.remote_artist_id,l.namespace) links,
 (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.review_id) FROM metadata_manual_identity_grants g) grants
 FROM metadata_artist_identity_links l`)).rows)).digest('hex');
async function rollbackMeasure(name,sql,args){
 let elapsed;
 await db.transaction(async tx=>{
  await tx.query('SAVEPOINT measure');const started=performance.now();await tx.query(sql,args);elapsed=performance.now()-started;
  await tx.query('ROLLBACK TO SAVEPOINT measure');
 });
 times.push({name,ms:Math.round(elapsed)});assert.ok(elapsed<15000,name+' exceeded bulk-write budget');
}
async function receipt(s,id,external=randomUUID(),active=true){
 const review=randomUUID(),hash='a'.repeat(64);
 await q(`INSERT INTO metadata_artist_identity_reviews(request_id,request_hash,source_id,remote_artist_id,namespace,
 external_id,revision,action,local_identity_revision,catalog_revision,reviewer,reason,evidence)
 VALUES($1,$2,$3,$4,'musicbrainz',$5,1,'confirm',$2,1,'operator:fixture','Isolated receipt','[{}]')`,[review,hash,s,id,external]);
 await q(`INSERT INTO metadata_artist_identity_links(source_id,remote_artist_id,namespace,external_id,revision,
 local_identity_revision,state,review_id,effective_active) VALUES($1,$2,'musicbrainz',$3,1,$4,'confirmed',$5,$6)`,[s,id,external,hash,review,active]);
 await q(`INSERT INTO metadata_manual_identity_grants(review_id,source_id,origin_id,namespace,external_id,base_members)
 VALUES($1,$2,$3,'musicbrainz',$4,ARRAY[$3])`,[review,s,id,external]);return {review,external};
}
const active=async id=>(await q('SELECT effective_active v FROM metadata_artist_identity_links WHERE source_id=$1 AND remote_artist_id=$2',[source,id])).rows[0]?.v;
const gone=(ids,value)=>q('UPDATE catalog_artists SET missing_since=CASE WHEN $3 THEN now() ELSE NULL END WHERE source_id=$1 AND remote_artist_id=ANY($2::text[])',[source,ids,value]);
async function compareActivity(){
 assert.equal((await q(`SELECT count(*)::int n FROM hirmos_artist_navigation n
 WHERE (n.preferred_id IS NOT NULL) IS DISTINCT FROM hirmos_artist_is_active(n.source_id,n.remote_artist_id)`)).rows[0].n,0);
}
try{
 for(const f of readdirSync(new URL('../database/migrations/',import.meta.url)).filter(f=>/^\d.*\.sql$/.test(f)).sort())
  await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/'+f,import.meta.url),'utf8')));
 for(const s of [source,otherSource])await q(`INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled)
 VALUES($1,'Write fixture','opensubsonic','https://example.invalid',$2,1,$3)`,[s,Buffer.alloc(0),s===source]);
 await q("INSERT INTO catalog_artists(source_id,remote_artist_id,name) SELECT $1,'base-'||g,'Base '||g FROM generate_series(1,500) g",[source]);
 const bulk="INSERT INTO catalog_artists(source_id,remote_artist_id,name) SELECT $1,'bulk-'||g,'Bulk '||g FROM generate_series(1,$2::int) g";
 for(const n of [500,2000])await rollbackMeasure('insert-'+n+'-without-receipts',bulk,[source,n]);
 pass('bulk additions without manual decisions stay bounded');
 const groups=[];
 for(let i=0;i<25;i++){
  const c=randomUUID();groups.push(c);
  await q("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,$2,'Variant'),($1,$3,'VARIANT')",[source,'a'+i,'b'+i]);
  await q("INSERT INTO canonical_artists(id,display_name) VALUES($1,'Fixture')",[c]);
  await q(`INSERT INTO canonical_artist_members(source_id,remote_artist_id,canonical_artist_id,linked_by)
   VALUES($1,$2,$4,'normalized-name'),($1,$3,$4,'normalized-name')`,[source,'a'+i,'b'+i,c]);
  await receipt(source,'a'+i);
 }
 await q("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'a0','Other source')",[otherSource]);await receipt(otherSource,'a0');
 const before=await fingerprint();
 for(const n of [500,2000])await rollbackMeasure('insert-'+n+'-with-25-receipts',bulk,[source,n]);
 await rollbackMeasure('remove-100-unrelated',"UPDATE catalog_artists SET missing_since=now() WHERE source_id=$1 AND remote_artist_id IN (SELECT remote_artist_id FROM catalog_artists WHERE remote_artist_id LIKE 'base-%' ORDER BY remote_artist_id LIMIT 100)",[source]);
 await rollbackMeasure('no-op-500',"UPDATE catalog_artists SET name=name WHERE source_id=$1 AND remote_artist_id LIKE 'base-%'",[source]);
 await rollbackMeasure('timestamp-only-500',"UPDATE catalog_artists SET last_seen_at=clock_timestamp() WHERE source_id=$1 AND remote_artist_id LIKE 'base-%'",[source]);
 await rollbackMeasure('empty-update',"UPDATE catalog_artists SET missing_since=now() WHERE false",[]);
 assert.equal(await fingerprint(),before);pass('unrelated, no-op and empty statements preserve all receipts and sources');
 await gone(['a0','b0','a1','b1'],true);assert.equal(await active('a0'),false);assert.equal(await active('a1'),false);
 await compareActivity();
 await gone(['b0','b1'],false);assert.equal(await active('a0'),true);assert.equal(await active('a1'),true);
 await compareActivity();pass('bulk retirement and return reactivate missing original anchors');
 // Moving the only live peer must refresh both the old group and the new group.
 await gone(['a2','b2'],true);
 await db.transaction(async tx=>{
  await tx.query("SET LOCAL hirmos.union_change='automatic'");
  await tx.query("UPDATE canonical_artist_members SET canonical_artist_id=$2 WHERE source_id=$1 AND remote_artist_id='b0'",[source,groups[2]]);
 });
 assert.equal(await active('a0'),false);assert.equal(await active('a2'),true);await compareActivity();
 pass('membership move includes the old and new groups');
 await db.transaction(async tx=>{
  await tx.query("SET LOCAL hirmos.union_change='automatic'");
  await tx.query("DELETE FROM canonical_artist_members WHERE source_id=$1 AND remote_artist_id='b0'",[source]);
 });
 assert.equal(await active('a2'),false);await compareActivity();
 await db.transaction(async tx=>{
  await tx.query("SET LOCAL hirmos.union_change='automatic'");
  await tx.query("INSERT INTO canonical_artist_members(source_id,remote_artist_id,canonical_artist_id,linked_by) VALUES($1,'b0',$2,'normalized-name')",[source,groups[0]]);
 });
 assert.equal(await active('a0'),true);await compareActivity();pass('membership deletion and insertion refresh peers');
 // No-op ON CONFLICT fires statement-level INSERT/UPDATE with empty transition sets.
 const stable=await fingerprint();await q(`INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'b0','VARIANT')
 ON CONFLICT(source_id,remote_artist_id) DO UPDATE SET last_seen_at=EXCLUDED.last_seen_at`,[source]);
 assert.equal(await fingerprint(),stable);pass('upsert does not rewrite receipts on a no-op identity change');
 // Manual groups without a preferred member keep per-artist navigation/activity.
 await q("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'loose-a','Loose'),($1,'loose-b','Loose peer')",[source]);
 const loose=randomUUID();await q("INSERT INTO canonical_artists(id,display_name) VALUES($1,'Loose')",[loose]);
 await q(`INSERT INTO canonical_artist_members(source_id,remote_artist_id,canonical_artist_id,linked_by)
 VALUES($1,'loose-a',$2,'manual'),($1,'loose-b',$2,'manual')`,[source,loose]);
 await gone(['loose-a'],true);await compareActivity();pass('activity matches navigation for all group forms and missing members');
 // Two dormant receipts for the same external identity become eligible together.
 await gone(['a3','b3'],true);const external=(await q("SELECT external_id FROM metadata_artist_identity_links WHERE source_id=$1 AND remote_artist_id='a3'",[source])).rows[0].external_id;
 await q("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'rival','RIVAL'),($1,'rival-peer','Rival')",[source]);
 const rivalGroup=randomUUID();await q("INSERT INTO canonical_artists(id,display_name) VALUES($1,'Rival')",[rivalGroup]);
 await q(`INSERT INTO canonical_artist_members(source_id,remote_artist_id,canonical_artist_id,linked_by)
 VALUES($1,'rival',$2,'normalized-name'),($1,'rival-peer',$2,'normalized-name')`,[source,rivalGroup]);
 await gone(['rival','rival-peer'],true);await receipt(source,'rival',external,false);
 await gone(['b3','rival-peer'],false);
 const states=(await q('SELECT state,effective_active FROM metadata_artist_identity_links WHERE source_id=$1 AND external_id=$2',[source,external])).rows;
 assert.equal(states.filter(s=>s.state==='confirmed'&&s.effective_active).length,1);
 assert.equal(states.filter(s=>s.state==='needs_review').length,1);pass('simultaneous return retains uniqueness and sends the conflicting receipt to review');
 await q(`INSERT INTO background_jobs(kind,dedupe_key,payload,status,last_error_code,available_at)
 SELECT 'metadata_enrichment','pause-'||g,jsonb_build_object('sourceId',$1::text,'remoteId','a'||g,'provider','fixture'),
 'failed','operator_paused','infinity'::timestamptz FROM generate_series(4,24) g`,[source]);
 assert.equal((await q("SELECT count(*)::int n FROM metadata_artist_pauses WHERE source_id=$1 AND active AND provider='fixture'",[source])).rows[0].n,42);
 pass('bulk job pauses propagate to every peer using indexed membership');
 console.log(JSON.stringify({checks,server:(await q('SELECT version() v')).rows[0].v,times,status:'passed'}));
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();}
