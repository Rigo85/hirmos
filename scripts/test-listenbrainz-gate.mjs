// No external HTTP: real PostgreSQL, two OS processes and controlled responses.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {ListenBrainzDatabaseGate} from '../apps/api/dist/metadata/enrichment/listenbrainz-database-gate.js';
import {metadataJson} from '../apps/api/dist/metadata/enrichment/metadata-http.js';
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_correspondence_test');
const endpoint=new URL('https://api.listenbrainz.org/1/test');
if(process.argv.includes('--child')){
 const db=createDatabase(url.href),gate=new ListenBrainzDatabaseGate(db);let calls=0;
 try{
  await metadataJson((input,init)=>gate.fetch(async()=>{
   process.send({kind:'start',at:Date.now()});calls++;
   return calls===1&&process.env.TEST_RETRY==='1'
    ?new Response(null,{status:503,headers:{'retry-after':'1'}}):Response.json({ok:true});
  },input,init),endpoint,{}, {provider:'listenbrainz',operation:'test',deadlineAt:Date.now()+20000,attemptTimeoutMs:10000});
  assert.equal(calls,process.env.TEST_RETRY==='1'?2:1);
 }finally{await db.close();}process.disconnect();
}else{
 const admin=new pg.Client({connectionString:url.href});await admin.connect();
 const schema=`hirmos_lb_gate_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
 url.searchParams.set('options',`-c search_path=${schema} -c statement_timeout=15000 -c lock_timeout=5000`);
 const db=createDatabase(url.href),gate=new ListenBrainzDatabaseGate(db),starts=[];let checks=0;
 const pass=text=>{checks++;console.log(`PASS ${text}`);};
 const reset=()=>db.query("UPDATE metadata_http_gate SET owner=NULL,lease_until=NULL,next_at='-infinity',dispatch_started=false");
 try{
  await db.query(readFileSync(new URL('../database/migrations/0039_metadata_http_gate.sql',import.meta.url),'utf8'));
  await db.query(readFileSync(new URL('../database/migrations/0052_listenbrainz_http_gate.sql',import.meta.url),'utf8'));
  await db.query("ALTER TABLE metadata_http_gate ADD COLUMN dispatch_started boolean NOT NULL DEFAULT false");
  await db.query("DELETE FROM metadata_http_gate WHERE provider='musicbrainz'");
  assert.equal((await db.query("SELECT next_at='-infinity'::timestamptz cold FROM metadata_http_gate")).rows[0].cold,true);
  let firstDispatch=0;await gate.fetch(async()=>{firstDispatch++;return Response.json({});},endpoint);
  assert.equal(firstDispatch,1);await reset();
  pass('fresh migration dispatches from the -infinity sentinel on PostgreSQL 16 and later');
  function child(retry){return new Promise((resolve,reject)=>{
   const p=fork(fileURLToPath(import.meta.url),['--child'],{execArgv:[],env:{PATH:process.env.PATH,HIRMOS_TEST_DATABASE_URL:url.href,TEST_RETRY:retry?'1':'0'},stdio:['ignore','ignore','pipe','ipc']});
   let error='';p.stderr.on('data',b=>{error+=b;});p.on('message',m=>{if(m.kind==='start')starts.push(m.at);});
   p.once('error',reject);p.once('exit',code=>code===0?resolve():reject(Error(error||`Child exited ${code}`)));
  });}
  await Promise.all([child(true),child(false)]);starts.sort((a,b)=>a-b);assert.equal(starts.length,3);
  const gaps=starts.slice(1).map((v,i)=>v-starts[i]);assert.ok(gaps.every(v=>v>=1500),JSON.stringify(gaps));
  pass('two processes and a 503 retry share at least 1500 ms between actual HTTP starts');
  await reset();let cancelledCalls=0;
  await gate.fetch(async()=>new Response(null,{status:429,headers:{'retry-after':'1','x-ratelimit-remaining':'0','x-ratelimit-reset-in':'3'}}),endpoint);
  const remaining=Number((await db.query("SELECT extract(epoch FROM next_at-clock_timestamp())*1000 ms FROM metadata_http_gate")).rows[0].ms);
  assert.ok(remaining>=2900);
  const cancel=new AbortController(),queued=gate.fetch(async()=>{cancelledCalls++;return Response.json({});},endpoint,{signal:cancel.signal});
  await assert.rejects(queued,{reason:'gate_cooldown'});assert.equal(cancelledCalls,0);
  assert.ok(Number((await db.query("SELECT extract(epoch FROM next_at-clock_timestamp())*1000 ms FROM metadata_http_gate")).rows[0].ms)>2700);
  pass('HTTP quota headers persist across clients and defer without HTTP or clearing the shared cooldown');
  await reset();let unlock,entered;const held=new Promise(r=>{unlock=r;}),inside=new Promise(r=>{entered=r;});
  const running=gate.fetch(async()=>{entered();await held;return Response.json({});},endpoint);await inside;
  try{await db.transaction(async tx=>{await tx.query("SET LOCAL lock_timeout='200ms'");await tx.query('SELECT * FROM metadata_http_gate FOR UPDATE');});}
  finally{unlock();await running;}
  pass('network wait holds no SQL transaction or row lock');
  await reset();await gate.fetch(async()=>Response.json({}),endpoint);
  const stopped=new AbortController();let cancelledDispatch=0;
  const waiting=gate.fetch(async()=>{cancelledDispatch++;return Response.json({});},endpoint,{signal:stopped.signal});
  setTimeout(()=>stopped.abort(),60);await assert.rejects(waiting,{name:'AbortError'});assert.equal(cancelledDispatch,0);
  const at=(await db.query('SELECT next_at FROM metadata_http_gate')).rows[0].next_at;
  assert.ok(new Date(at).getTime()>Date.now());
  let labStart;await new ListenBrainzDatabaseGate(db).fetch(async()=>{labStart=Date.now();return Response.json({});},new URL('https://labs.api.listenbrainz.org/similar-artists/json'));
  assert.ok(labStart>=new Date(at).getTime());
  pass('cancellation preserves the shared budget; API and Labs share the same 1500 ms gate');
  const old=randomUUID();await db.query("UPDATE metadata_http_gate SET owner=$1,lease_until=clock_timestamp()-interval '2 seconds',next_at='-infinity'",[old]);
  let recovered=0;await gate.fetch(async()=>{recovered++;return Response.json({});},endpoint);assert.equal(recovered,1);
  assert.equal((await db.query('SELECT owner FROM metadata_http_gate')).rows[0].owner,null);
  pass('expired permit recovers after its safety margin');
  await reset();let replacement;
  await gate.fetch(async()=>{replacement=randomUUID();await db.query("UPDATE metadata_http_gate SET owner=$1,lease_until=clock_timestamp()+interval '30 seconds'",[replacement]);return Response.json({});},endpoint);
  assert.equal((await db.query('SELECT owner FROM metadata_http_gate')).rows[0].owner,replacement);
  pass('late completion cannot release a replacement owner');
  await reset();let attempts=0;await assert.rejects(gate.fetch(async()=>{attempts++;throw Error('controlled transport failure');},endpoint));
  assert.equal(attempts,1);assert.equal((await db.query('SELECT owner IS NULL released,next_at>clock_timestamp() cooling FROM metadata_http_gate')).rows[0].cooling,true);
  await db.query('DELETE FROM metadata_http_gate');let unsafeCalls=0;
  await assert.rejects(gate.fetch(async()=>{unsafeCalls++;return Response.json({});},endpoint),/gate_not_initialized/);assert.equal(unsafeCalls,0);
  await assert.rejects(async()=>gate.fetch(async()=>{unsafeCalls++;return Response.json({});},new URL('https://example.invalid')),/destination/);assert.equal(unsafeCalls,0);
  pass('network failure retains cooldown; missing guard and wrong host fail before HTTP');
  console.log(JSON.stringify({checks,processes:2,actualStartGapsMs:gaps,externalRequests:0}));
 }finally{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
}
