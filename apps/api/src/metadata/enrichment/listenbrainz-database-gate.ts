import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {Database} from '../../db/database.js';
import {parseRetryAfter} from '../../integrations/third-party-request.js';
import {LocalWorkError,databaseFailure} from '../../integrations/local-work-error.js';

export const listenBrainzIntervalMs=1500;
const leaseMs=30000,requestMs=10000;

/** Honor both the owner's floor and the API's dynamic budget, including HTTP 200. */
export function listenBrainzCooldown(headers:Headers,now=Date.now()):number{
  const numeric=(name:string)=>{const raw=headers.get(name);if(raw===null||!/^\d+(?:\.\d+)?$/.test(raw.trim()))return null;
    const n=Number(raw);return Number.isFinite(n)&&n>=0&&n<=Number.MAX_SAFE_INTEGER?n:null;};
  const remaining=numeric('x-ratelimit-remaining'),seconds=numeric('x-ratelimit-reset-in'),epoch=numeric('x-ratelimit-reset');
  const reset=seconds===null?(epoch===null?null:Math.max(0,epoch*1000-now)):seconds*1000;
  const pacing=remaining!==null&&reset!==null?Math.ceil(reset/Math.max(1,remaining)):0;
  return Math.max(listenBrainzIntervalMs,parseRetryAfter(headers.get('retry-after'),now)??0,pacing);
}

/** Shared across sources, workers and processes using the same Hirmos database.
 * Only outbound ListenBrainz HTTP waits here; SQL identity and other services do not.
 * No network request or sleep holds an SQL transaction. */
export class ListenBrainzDatabaseGate {
  private static readonly repairs=new WeakMap<Database,Map<string,number>>();
  private readonly repairs:Map<string,number>;
  public constructor(private readonly db:Database,private readonly observe:(event:object)=>void=()=>{}){
    let repairs=ListenBrainzDatabaseGate.repairs.get(db);
    if(!repairs){repairs=new Map();ListenBrainzDatabaseGate.repairs.set(db,repairs);}this.repairs=repairs;
  }
  public async repairPending():Promise<void>{
    for(const [old,until] of this.repairs){await this.release(old,until);this.repairs.delete(old);}
  }
  public fetch(implementation:typeof fetch,input:RequestInfo|URL,init?:RequestInit):Promise<Response>{
    const url=new URL(input instanceof Request?input.url:String(input));
    if(url.protocol!=='https:'||!['api.listenbrainz.org','labs.api.listenbrainz.org'].includes(url.hostname)||(url.port&&url.port!=='443')||url.username||url.password)throw new LocalWorkError('invalid_gate_destination');
    return this.run(dispatch=>dispatch(input,init),init?.signal??undefined,undefined,implementation);
  }
  /** The callback includes response validation. Cleanup cannot erase an acknowledgement. */
  public async run<T>(operation:(dispatch:typeof fetch)=>Promise<T>,outer?:AbortSignal,
    beforeDispatch?:()=>Promise<void>,implementation:typeof fetch=fetch):Promise<T>{
    if(!this.db.transaction)throw new LocalWorkError('gate_not_initialized');
    const owner=randomUUID(),waiting=AbortSignal.any([AbortSignal.timeout(6000),...(outer?[outer]:[])]);
    let acquired=false,dispatched=false,cooldown=listenBrainzIntervalMs;
    try{
      await this.repairPending();
      while(!acquired){
        waiting.throwIfAborted();
        const row=await this.db.transaction(async tx=>{
          await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='2s'");
          const result=(await tx.query<{claimed:boolean;wait_ms:number;cooldown_ms:number;orphaned:boolean}>(`WITH claimed AS (
            UPDATE metadata_http_gate SET owner=$1,lease_until=clock_timestamp()+$2*interval '1 millisecond',dispatch_started=false
            WHERE provider='listenbrainz' AND next_at<=clock_timestamp()
              AND (owner IS NULL OR NOT dispatch_started AND lease_until+$3*interval '1 millisecond'<=clock_timestamp()) RETURNING 1
          ) SELECT EXISTS(SELECT 1 FROM claimed) claimed,
            owner IS NOT NULL AND dispatch_started AND lease_until<=clock_timestamp() orphaned,
            GREATEST(0,EXTRACT(EPOCH FROM (GREATEST(next_at,
              COALESCE(lease_until+$3*interval '1 millisecond','-infinity'),clock_timestamp())-clock_timestamp()))*1000)::float8 wait_ms,
            GREATEST(0,EXTRACT(EPOCH FROM (GREATEST(next_at,clock_timestamp())-clock_timestamp()))*1000)::float8 cooldown_ms
            FROM metadata_http_gate WHERE provider='listenbrainz'`,[owner,leaseMs,listenBrainzIntervalMs])).rows[0];
          if(!result)throw new LocalWorkError('gate_not_initialized');return result;
        });
        acquired=row.claimed;
        if(!acquired){
          if(row.orphaned)throw new LocalWorkError('gate_recovery_required');
          if(row.cooldown_ms>2000)throw new LocalWorkError('gate_cooldown',Date.now()+Math.ceil(row.cooldown_ms));
          await delay(Math.max(25,Math.min(500,row.wait_ms)),undefined,{signal:waiting});
        }
      }
      const dispatch:typeof fetch=async(input,init)=>{
        const url=new URL(input instanceof Request?input.url:String(input));
        if(url.protocol!=='https:'||!['api.listenbrainz.org','labs.api.listenbrainz.org'].includes(url.hostname)
          ||(url.port&&url.port!=='443')||url.username||url.password)throw new LocalWorkError('invalid_gate_destination');
        if(dispatched)throw new LocalWorkError('multiple_gate_dispatch');
        outer?.throwIfAborted();
        await this.db.transaction!(async tx=>{
          await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='2s'");
          const marked=await tx.query(`UPDATE metadata_http_gate SET dispatch_started=true
            WHERE provider='listenbrainz' AND owner=$1 AND lease_until>clock_timestamp() RETURNING 1`,[owner]);
          if(!marked.rowCount)throw new LocalWorkError('gate_lease_expired');
        });
        await beforeDispatch?.();outer?.throwIfAborted();
        dispatched=true;
        this.emit({provider:'listenbrainz',outcome:'request_started',at:new Date().toISOString(),host:url.hostname});
        const response=await implementation(input,{...init,signal:AbortSignal.any([
          ...(init?.signal?[init.signal]:[]),...(outer?[outer]:[]),AbortSignal.timeout(requestMs)])});
        cooldown=listenBrainzCooldown(response.headers);
        this.emit({provider:'listenbrainz',outcome:'response',status:response.status,cooldownMs:cooldown});
        return response;
      };
      return await operation(dispatch);
    }catch(error){
      // Network exceptions only belong to the provider after actual dispatch.
      if(outer?.aborted)throw outer.reason;
      if(error instanceof LocalWorkError)throw error;
      if(!dispatched){const sql=databaseFailure(error);throw new LocalWorkError(sql?.reason??'gate_wait',null,sql?.sqlState??null);}
      throw error;
    }finally{
      if(acquired){
        const until=Date.now()+cooldown;
        try{await this.release(owner,until);}catch(error){
          // Durable dispatch_started prevents another process from stealing this permit.
          // Retry local cleanup on the next call, without repeating successful HTTP.
          this.repairs.set(owner,until);
          this.emit({provider:'listenbrainz',outcome:'gate_cleanup_pending',sqlState:databaseFailure(error)?.sqlState??null});
        }
      }
    }
  }
  private async release(owner:string,until:number):Promise<void>{
    await this.db.transaction!(async tx=>{
      await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='2s'");
      await tx.query(`UPDATE metadata_http_gate SET owner=NULL,lease_until=NULL,dispatch_started=false,
        next_at=GREATEST(next_at,$2::timestamptz,clock_timestamp()+$3*interval '1 millisecond')
        WHERE provider='listenbrainz' AND owner=$1`,[owner,new Date(until),listenBrainzIntervalMs]);
    });
  }
  private emit(event:object):void{try{this.observe(event);}catch{/* telemetry is optional */}}
}
