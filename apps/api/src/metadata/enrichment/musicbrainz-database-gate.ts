import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {Database} from '../../db/database.js';
import {parseRetryAfter} from '../../integrations/third-party-request.js';
import {musicBrainzIntervalMs,type MusicBrainzRequestGate} from './musicbrainz-provider.js';

const leaseMs=30000,requestMs=10000;
/** Shared only by MusicBrainz HTTP, never by internal jobs or other providers.
 * Conservative spacing after headers/failure also guarantees spacing of starts.
 * A missing gate/SQL failure is fail-closed. No network inside a DB transaction.
 */
export class MusicBrainzDatabaseGate implements MusicBrainzRequestGate {
  public constructor(private readonly db:Database,private readonly observe:(event:object)=>void=()=>{}){}
  public async fetch(implementation:typeof fetch,input:RequestInfo|URL,init?:RequestInit):Promise<Response>{
    const url=new URL(input instanceof Request?input.url:String(input));
    if(url.protocol!=='https:'||url.hostname!=='musicbrainz.org')throw Error('Invalid MusicBrainz gate destination');
    const signal=init?.signal??undefined,owner=randomUUID();
    if(!this.db.transaction)throw Error('MusicBrainz gate requires PostgreSQL transactions');
    let acquired=false,retryAfter:number|null=null;
    try{
      while(!acquired){
        signal?.throwIfAborted();const began=performance.now();
        const result=await this.db.transaction(async tx=>{
          await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='2s'");
          // Clamp the initial -infinity sentinel before PostgreSQL 16 arithmetic.
          const row=(await tx.query<{claimed:boolean;wait_ms:number}>(`WITH claimed AS (
            UPDATE metadata_http_gate SET owner=$1,lease_until=clock_timestamp()+$2*interval '1 millisecond'
            WHERE provider='musicbrainz' AND next_at<=clock_timestamp()
              AND (owner IS NULL OR lease_until+$3*interval '1 millisecond'<=clock_timestamp()) RETURNING 1
          ) SELECT EXISTS(SELECT 1 FROM claimed) claimed,
            GREATEST(0,EXTRACT(EPOCH FROM (GREATEST(next_at,
              COALESCE(lease_until+$3*interval '1 millisecond','-infinity'),clock_timestamp())-clock_timestamp()))*1000)::float8 wait_ms
            FROM metadata_http_gate WHERE provider='musicbrainz'`,[owner,leaseMs,musicBrainzIntervalMs])).rows[0];
          if(!row)throw Error('MusicBrainz gate is not initialized');return row;
        });
        acquired=result.claimed;
        if(acquired){
          // A process suspended while awaiting SQL must not use an expired permit.
          if(performance.now()-began>=leaseMs-requestMs)throw Error('MusicBrainz permit expired before dispatch');
        }else await delay(Math.max(25,Math.min(500,result.wait_ms)),undefined,{signal});
      }
      signal?.throwIfAborted();
      const bounded=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(requestMs)]);
      this.emit({outcome:'request_started',provider:'musicbrainz',at:new Date().toISOString()});
      const response=await implementation(input,{...init,signal:bounded});
      retryAfter=parseRetryAfter(response.headers.get('retry-after'));
      this.emit({outcome:'response',provider:'musicbrainz',status:response.status,
        rateLimitScope:response.headers.get('x-ratelimit-who')?.slice(0,80)??null,retryAfterMs:retryAfter});
      return response;
    }finally{
      if(acquired)await this.db.transaction(async tx=>{
        await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='2s'");
        await tx.query(`UPDATE metadata_http_gate SET owner=NULL,lease_until=NULL,
        next_at=GREATEST(next_at,clock_timestamp()+$2*interval '1 millisecond')
        WHERE provider='musicbrainz' AND owner=$1`,[owner,Math.max(musicBrainzIntervalMs,retryAfter??0)]);
      });
    }
  }
  private emit(event:object):void {try{this.observe(event);}catch{/* logging cannot alter pacing */}}
}
