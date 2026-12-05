import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {Database} from '../../db/database.js';
import {parseRetryAfter} from '../../integrations/third-party-request.js';
import {MetadataRequestError} from './metadata-http.js';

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
  public constructor(private readonly db:Database,private readonly observe:(event:object)=>void=()=>{}){}
  public async fetch(implementation:typeof fetch,input:RequestInfo|URL,init?:RequestInit):Promise<Response>{
    const url=new URL(input instanceof Request?input.url:String(input));
    if(url.protocol!=='https:'||!['api.listenbrainz.org','labs.api.listenbrainz.org'].includes(url.hostname)
      ||(url.port&&url.port!=='443')||url.username||url.password)throw Error('Invalid ListenBrainz gate destination');
    if(!this.db.transaction)throw Error('ListenBrainz gate requires PostgreSQL transactions');
    const signal=init?.signal??undefined,owner=randomUUID();let acquired=false,cooldown=listenBrainzIntervalMs;
    try{
      while(!acquired){
        signal?.throwIfAborted();const began=performance.now();
        const row=await this.db.transaction(async tx=>{
          await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='2s'");
          // PostgreSQL 16 cannot subtract an infinite timestamp. Clamp the
          // initial -infinity sentinel before arithmetic, without changing pacing.
          const result=(await tx.query<{claimed:boolean;wait_ms:number;cooldown_ms:number}>(`WITH claimed AS (
            UPDATE metadata_http_gate SET owner=$1,lease_until=clock_timestamp()+$2*interval '1 millisecond'
            WHERE provider='listenbrainz' AND next_at<=clock_timestamp()
              AND (owner IS NULL OR lease_until+$3*interval '1 millisecond'<=clock_timestamp()) RETURNING 1
          ) SELECT EXISTS(SELECT 1 FROM claimed) claimed,
            GREATEST(0,EXTRACT(EPOCH FROM (GREATEST(next_at,
              COALESCE(lease_until+$3*interval '1 millisecond','-infinity'),clock_timestamp())-clock_timestamp()))*1000)::float8 wait_ms,
            GREATEST(0,EXTRACT(EPOCH FROM (GREATEST(next_at,clock_timestamp())-clock_timestamp()))*1000)::float8 cooldown_ms
            FROM metadata_http_gate WHERE provider='listenbrainz'`,[owner,leaseMs,listenBrainzIntervalMs])).rows[0];
          if(!result)throw Error('ListenBrainz gate is not initialized');return result;
        });
        acquired=row.claimed;
        if(acquired){if(performance.now()-began>=leaseMs-requestMs)throw Error('ListenBrainz permit expired before dispatch');}
        else if(row.cooldown_ms>2000)throw new MetadataRequestError('rate_limited',Date.now()+Math.ceil(row.cooldown_ms));
        else await delay(Math.max(25,Math.min(500,row.wait_ms)),undefined,{signal});
      }
      signal?.throwIfAborted();
      this.emit({provider:'listenbrainz',outcome:'request_started',at:new Date().toISOString(),host:url.hostname});
      const response=await implementation(input,{...init,signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(requestMs)])});
      cooldown=listenBrainzCooldown(response.headers);
      this.emit({provider:'listenbrainz',outcome:'response',status:response.status,cooldownMs:cooldown});
      return response;
    }finally{
      if(acquired)await this.db.transaction(async tx=>{
        await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='2s'");
        await tx.query(`UPDATE metadata_http_gate SET owner=NULL,lease_until=NULL,
          next_at=GREATEST(next_at,clock_timestamp()+$2*interval '1 millisecond')
          WHERE provider='listenbrainz' AND owner=$1`,[owner,cooldown]);
      });
    }
  }
  private emit(event:object):void{try{this.observe(event);}catch{/* Observation must not alter the shared budget. */}}
}
