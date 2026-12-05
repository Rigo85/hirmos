// Real elapsed-time/lease regression in a disposable local database only.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {EnrichmentRepository} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
import {EnrichmentJobs} from '../apps/api/dist/metadata/enrichment/enrichment-jobs.js';
import {prepareArtist,transactionDatabase} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
const url=new URL('postgresql://postgres@127.0.0.1:55447/hirmos_crossreview'),admin=createDatabase(url.href);
assert.equal((await admin.query('SELECT current_database() db')).rows[0].db,'hirmos_crossreview');
const schema='renewal_'+randomUUID().replaceAll('-','');await admin.query('CREATE SCHEMA '+schema);
url.searchParams.set('options','-c search_path='+schema+',public');const db=createDatabase(url.href);
const source=randomUUID(),repo=new EnrichmentRepository(db),jobs=new EnrichmentJobs(db),events=[];
try{
 for(const file of readdirSync(new URL('../database/migrations/',import.meta.url)).filter(f=>/^\d.*\.sql$/.test(f)).sort())
  await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/'+file,import.meta.url),'utf8')));
 await db.query(`INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled)
  VALUES($1,'Renewal test','opensubsonic','https://example.invalid',$2,1,true)`,[source,Buffer.alloc(0)]);
 await db.query("INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,'a','Long SQL artist')",[source]);
 await repo.configureProvider({sourceId:source,provider:'sql-test',configurationRevision:'1',capabilities:['identity'],fetchEnabled:true,allowedOrigins:['test']},null);
 const provider={id:'sql-test',execution:'local-sql',capabilities:['identity'],identitySchedule:'on-change',observe:async request=>{
  assert.equal(request.deadlineAt,Infinity);
  for(let i=0;i<7;i++){request.signal.throwIfAborted();await db.query('SELECT pg_sleep(8)');request.onProgress();}
  return [{capability:'identity',result:{status:'empty',provenance:{provider:'sql-test',observedAt:new Date().toISOString(),persistence:'allowed',attribution:[],origin:{certainty:'declared',providers:['test'],evidence:['controlled-long-query-pages']}}}}];
 }};
 const co=new EnrichmentCoordinator(db,async()=>provider,{revision:'renewal-test',providerOrder:[],identityProviders:['sql-test']},event=>events.push(event));
 await co.enqueueDue();const started=Date.now(),work=co.runNext('long-sql');
 await new Promise(r=>setTimeout(r,47000));
 const ownership=(await db.query(`SELECT j.lease_expires_at,j.lease_owner,e.attempt_deadline FROM background_jobs j
  CROSS JOIN metadata_enrichment_evidence e WHERE j.status='running'`)).rows[0];
 assert.ok(ownership.lease_expires_at.getTime()>started+80000);
 assert.ok(ownership.attempt_deadline.getTime()>started+80000);
 assert.equal(await jobs.claim('competing-worker'),null);
 assert.equal(await work,true);assert.ok(Date.now()-started>55000);
 assert.equal(events.at(-1).outcome,'completed');
 assert.equal((await db.query('SELECT status FROM background_jobs')).rows[0].status,'completed');
 console.log(JSON.stringify({test:'whole artist exceeds 45s with renewed lease/ticket and no competing claim',elapsedMs:Date.now()-started,events}));
 // An expired owner cannot resurrect its job or renew its observation.
 await jobs.requestIdentity(source,'a');const old=await jobs.claim('old-owner');assert.ok(old);
 await db.query("UPDATE background_jobs SET lease_expires_at=clock_timestamp()-interval '1 second'");
 await assert.rejects(jobs.renew(old),{name:'EnrichmentLeaseLost'});
 const current=await jobs.claim('new-owner');assert.ok(current);assert.notEqual(current.owner,old.owner);
 await assert.rejects(jobs.renew(old),{name:'EnrichmentLeaseLost'});await jobs.renew(current);await jobs.finish(current,null,null);
 console.log('PASS expired/replaced owners cannot renew or finish');
 // Ticket renewal must check current target/provider and its own live deadline.
 const p=await prepareArtist(db,source,'a','renewal-test'),key='a'.repeat(64);
 let attempt=await repo.begin(p,'sql-test','identity',key,p.revision,55000,true);assert.equal(attempt.status,'started');assert.equal(await repo.renew(attempt.ticket),true);
 await db.query("UPDATE metadata_enrichment_evidence SET attempt_deadline=clock_timestamp()-interval '1 second' WHERE context_key=$1",[key]);
 assert.equal(await repo.renew(attempt.ticket),false);
 attempt=await repo.begin(p,'sql-test','identity',key,p.revision,55000,true);assert.equal(attempt.status,'started');
 await repo.configureProvider({sourceId:source,provider:'sql-test',configurationRevision:'2',capabilities:['identity'],fetchEnabled:true,allowedOrigins:['test']},'1');
 assert.equal(await repo.renew(attempt.ticket),false);await repo.abandon(attempt.ticket);
 console.log('PASS expired attempts and reconfigured providers cannot renew old tickets');
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();}
