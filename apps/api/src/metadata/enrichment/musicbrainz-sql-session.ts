import pg,{type PoolClient,type QueryResultRow,type QueryConfig} from 'pg';
import {randomUUID} from 'node:crypto';

export const musicBrainzSqlProfile='mb-sql-v1';
export class MusicBrainzSqlError extends Error {
 constructor(public readonly code:'unavailable'|'not-ready'|'maintenance'|'identity-review'|'budget'|'limit'|'busy'|'invalid-data'|'generation-changed'){super(`MusicBrainz SQL ${code}`);this.name='MusicBrainzSqlError';}
}
export interface MusicBrainzSnapshot {profile:string;generation:string;schema:number;sequence:string}
export interface MusicBrainzSqlSession {
 snapshot:MusicBrainzSnapshot;
 query<R extends QueryResultRow=QueryResultRow>(text:string,values?:readonly unknown[]):Promise<R[]>;
}
export interface MusicBrainzSqlReader {
 read<T>(deadlineAt:number,signal:AbortSignal|undefined,run:(session:MusicBrainzSqlSession)=>Promise<T>,onProgress?:()=>void):Promise<T>;
 close():Promise<void>;
}
export const snapshotKey=(s:MusicBrainzSnapshot)=>`${s.profile}:${s.generation}:${s.schema}:${s.sequence}`;
// pg accepts a per-query timeout; @types/pg currently exposes it only on ClientConfig.
const timedQuery=(text:string,timeout:number,values?:readonly unknown[]):QueryConfig&{query_timeout:number}=>({text,values:values as unknown[]|undefined,query_timeout:Math.max(1,timeout)});

const readiness=`SELECT p.revision,p.generation::text,p.schema_sequence,p.replication_sequence::text,p.ready,
 p.ready AND p.schema_sequence=r.current_schema_sequence AND p.replication_sequence=r.current_replication_sequence
 AND p.collation_version IS NOT DISTINCT FROM pg_database_collation_actual_version(d.oid)
 AND (SELECT count(*)=4 AND bool_and(i.indisvalid AND i.indisready AND
   p.index_hashes->>c.relname=md5(pg_get_indexdef(c.oid)))
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_index i ON i.indexrelid=c.oid
   WHERE n.nspname='musicbrainz' AND c.relname IN ('hirmos_artist_name_v1','hirmos_artist_alias_v1','hirmos_artist_credit_v1','hirmos_release_name_v1'))
 AND (SELECT count(*)=3 AND bool_and(COALESCE(h.value=md5(pg_get_functiondef(to_regprocedure(h.key))),false))
   FROM jsonb_each_text(p.function_hashes) h) AS valid
 FROM hirmos_mb_search.profile p CROSS JOIN musicbrainz.replication_control r
 CROSS JOIN pg_database d WHERE p.singleton AND d.datname=current_database()`;

/** Dedicated reader: one active SQL evaluation per process and advisory lock
 * across processes. Cancellation targets this connection only, never other apps. */
export class PostgresMusicBrainzReader implements MusicBrainzSqlReader {
 private readonly pool:pg.Pool;
 private readonly cancelPool:pg.Pool;
 constructor(connectionString:string,private readonly observe:(event:object)=>void=()=>{}){
  const base={connectionString,max:1,connectionTimeoutMillis:5000,idleTimeoutMillis:15000};
  this.pool=new pg.Pool({...base,application_name:'hirmos-musicbrainz-reader'});
  this.cancelPool=new pg.Pool({...base,application_name:'hirmos-musicbrainz-cancel',statement_timeout:2000,query_timeout:2000});
  for(const pool of [this.pool,this.cancelPool])pool.on('error',()=>this.emit({outcome:'idle_connection_error'}));
 }
 async read<T>(deadlineAt:number,signal:AbortSignal|undefined,run:(session:MusicBrainzSqlSession)=>Promise<T>,onProgress?:()=>void):Promise<T>{
  signal?.throwIfAborted();
  if(Number.isNaN(deadlineAt)||deadlineAt<=Date.now())throw new MusicBrainzSqlError('budget');
  const started=Date.now(),name=`hirmos-mb-${randomUUID()}`;
  let rowsRead=0,queries=0,generation:string|undefined;
  let client:PoolClient|undefined,pid:number|undefined,cancelling:Promise<unknown>|undefined,destroy=false,connectionFailure:Error|undefined;
  // Pool error handlers cover idle clients only. A checked-out client also emits
  // errors when the server disconnects between queries (e.g. idle transaction).
  const connectionError=(error:Error)=>{connectionFailure=error;destroy=true;};
  const abort=()=>{destroy=true;if(pid)cancelling=this.cancelPool.query(
    'SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid=$1 AND application_name=$2 AND usename=current_user',
    [pid,name]).catch(()=>{});};
  // Whole-artist evaluation has no elapsed-time cutoff. Each SQL statement and
  // connection still has its own bounded stall/cancellation protection.
  const budget=()=>Math.max(1,Math.min(30000,deadlineAt-Date.now()));
  const timer=Number.isFinite(deadlineAt)?setTimeout(abort,Math.max(1,deadlineAt-Date.now())):undefined;timer?.unref();
  signal?.addEventListener('abort',abort,{once:true});
  try{
   client=await this.pool.connect();
   client.on('error',connectionError);
   const query=async<R extends QueryResultRow>(text:string,values?:readonly unknown[]):Promise<R[]>=>{
    signal?.throwIfAborted();if(connectionFailure)throw connectionFailure;if(destroy||Date.now()>=deadlineAt)throw new MusicBrainzSqlError('budget');
    await client!.query(timedQuery("SELECT set_config('statement_timeout',$1,true)",budget(),[`${budget()}ms`]));
    const result=await client!.query<R>(timedQuery(text,budget(),values));
    queries++;rowsRead+=result.rows.length;
    signal?.throwIfAborted();if(destroy||Date.now()>=deadlineAt)throw new MusicBrainzSqlError('budget');onProgress?.();return result.rows;
   };
   await client.query(timedQuery('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',budget()));
   const row=(await query<{pid:number}>("SELECT pg_backend_pid() pid,set_config('application_name',$1,true),set_config('lock_timeout','2s',true),set_config('idle_in_transaction_session_timeout','10s',true),set_config('work_mem','8MB',true),set_config('max_parallel_workers_per_gather','0',true),set_config('search_path','pg_catalog',true)",[name]))[0]!;
   pid=row.pid;
   const lock=(await query<{acquired:boolean}>("SELECT pg_try_advisory_xact_lock(hashtextextended('hirmos-mb-sql-reader',0)) acquired"))[0]!;
   if(!lock.acquired)throw new MusicBrainzSqlError('busy');
   const profiles=await query<{revision:string;generation:string;schema_sequence:number;replication_sequence:string;ready:boolean;valid:boolean}>(readiness);
   if(profiles.length===1&&profiles[0]?.revision===musicBrainzSqlProfile&&profiles[0].ready===false)throw new MusicBrainzSqlError('maintenance');
   const p=profiles[0];if(profiles.length!==1||!p?.valid||p.revision!==musicBrainzSqlProfile)throw new MusicBrainzSqlError('not-ready');
   const snapshot={profile:p.revision,generation:p.generation,schema:p.schema_sequence,sequence:p.replication_sequence};generation=snapshotKey(snapshot);
   const value=await run({query,snapshot});
   await query('COMMIT');this.emit({outcome:'success',elapsedMs:Date.now()-started,queries,rowsRead,generation});return value;
  }catch(error){
   this.emit({outcome:'failed',elapsedMs:Date.now()-started,queries,rowsRead,generation,reason:error instanceof MusicBrainzSqlError?error.code:'query',
    sqlState:typeof (error as {code?:unknown}).code==='string'?(error as {code:string}).code:undefined});
   if((error as Error).message==='Query read timeout'){abort();destroy=true;}
   await cancelling;
   if(client)await client.query(timedQuery('ROLLBACK',2000)).catch(()=>{destroy=true;});
   signal?.throwIfAborted();
   if(error instanceof MusicBrainzSqlError)throw error;
   const code=(error as {code?:string}).code;
   if(connectionFailure)throw new MusicBrainzSqlError('unavailable');
   if(destroy||code==='57014')throw new MusicBrainzSqlError('budget');
   if(['42P01','42883','42501','42703'].includes(code??''))throw new MusicBrainzSqlError('not-ready');
   throw new MusicBrainzSqlError('unavailable');
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);await cancelling;
   if(client){
    if(destroy)client.once('end',()=>client!.off('error',connectionError));
    else client.off('error',connectionError);
    client.release(destroy);
   }
  }
 }
 async close(){await Promise.all([this.pool.end(),this.cancelPool.end()]);}
 private emit(event:object){try{this.observe({provider:'musicbrainz-sql',...event});}catch{/* optional telemetry */}}
}
