// Explicit operator recovery only. Does not submit, change or replay listens.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../apps/api/dist/db/database.js';
const args=process.argv.slice(2),url=new URL(process.env.DATABASE_URL??'');
assert.match(url.pathname,/^\/hirmos[a-z0-9_]*$/i,'Use a dedicated Hirmos database');
const db=createDatabase(url.href);
try{
 if(args.length===1&&args[0]==='--inspect'){
  console.log(JSON.stringify((await db.query("SELECT provider,owner,lease_until,next_at,dispatch_started FROM metadata_http_gate WHERE provider='listenbrainz'")).rows));
 }else{
  assert.deepEqual(args.filter(x=>x.startsWith('--')),['--owner','--cooldown-seconds','--confirm-unknown-response']);
  const owner=args[1],seconds=Number(args[3]);
  assert.match(owner??'',/^[0-9a-f-]{36}$/i);assert(Number.isInteger(seconds)&&seconds>=60&&seconds<=86400);
  await db.transaction(async tx=>{
   await tx.query("SET LOCAL lock_timeout='2s'");await tx.query("SET LOCAL statement_timeout='5s'");
   const row=(await tx.query(`SELECT owner,dispatch_started,lease_until<=clock_timestamp() expired
     FROM metadata_http_gate WHERE provider='listenbrainz' FOR UPDATE`)).rows[0];
   assert(row?.owner===owner&&row.expired&&row.dispatch_started,'Only the inspected expired, dispatched permit can be recovered');
   await tx.query(`INSERT INTO metadata_http_gate_recoveries(id,provider,previous_owner) VALUES($1,'listenbrainz',$2)`,[randomUUID(),owner]);
   await tx.query(`UPDATE metadata_http_gate SET owner=NULL,lease_until=NULL,dispatch_started=false,
     next_at=GREATEST(next_at,clock_timestamp()+$1*interval '1 second') WHERE provider='listenbrainz'`,[seconds]);
  });console.log(JSON.stringify({recovered:true,cooldownSeconds:seconds,listensReplayed:0}));
 }
}finally{await db.close();}
