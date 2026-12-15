import {resolveListenRecordingMetadata} from './recording-metadata.js';
import {recordingCatalogColumns,recordingFingerprint,type RecordingCatalogRow} from '../metadata/enrichment/recording-catalog.js';
import {LocalWorkError,databaseFailure} from '../integrations/local-work-error.js';
import { randomUUID } from 'node:crypto';
import type { Database } from '../db/database.js';
import type { ListenBrainzStatus } from '@hirmos/contracts';

/** Activity and the delivery intent commit together; no optional metadata lookup. */
export async function captureListen(db: Pick<Database,'query'>, input: {
  userId:string; origin:'online'|'offline'; executionId:string; sourceId:string;
  trackId:string; startedAt:Date; heardMs:number;
}):Promise<void> {
  if (!Number.isFinite(input.startedAt.getTime()) || input.heardMs<=0) return;
  const connection=(await db.query<{id:string}>(`SELECT c.id FROM listenbrainz_connections c
    JOIN users u ON u.id=c.user_id WHERE c.user_id=$1 AND c.disconnected_at IS NULL
    AND u.disabled_at IS NULL AND c.enabled_at<=$2 FOR SHARE OF c`,[input.userId,input.startedAt])).rows[0];
  if (!connection) return;
  const keys=[connection.id,input.origin,input.executionId];
  const existing=await db.query('SELECT 1 FROM listenbrainz_listens WHERE connection_id=$1 AND origin=$2 AND execution_id=$3',keys);
  if(existing.rowCount){
    await db.query(`UPDATE listenbrainz_listens SET heard_ms=LEAST(86400000,heard_ms+$4)
      WHERE connection_id=$1 AND origin=$2 AND execution_id=$3 AND state='collecting'`,[...keys,Math.round(input.heardMs)]);
  }else{
    const t=(await db.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks
      WHERE source_id=$1 AND remote_track_id=$2 AND duration_ms>0 AND length(btrim(title))>0
      AND length(btrim(artist_name))>0 AND EXISTS(SELECT 1 FROM music_sources s WHERE s.id=source_id AND s.enabled)`,
      [input.sourceId,input.trackId])).rows[0];
    if(!t)return;
    const payload={listen_type:input.origin==='offline'?'import':'single',payload:[{
      listened_at:Math.floor(input.startedAt.getTime()/1000),track_metadata:{artist_name:t.artist_name,track_name:t.title,
        release_name:t.album_name,additional_info:{duration_ms:t.duration_ms,submission_client:'Hirmos'}}}]};
    await db.query(`INSERT INTO listenbrainz_listens(connection_id,origin,execution_id,started_at,heard_ms,threshold_ms,payload,
      source_id,remote_track_id,track_fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT(connection_id,origin,execution_id) DO UPDATE
      SET heard_ms=LEAST(86400000,listenbrainz_listens.heard_ms+EXCLUDED.heard_ms) WHERE listenbrainz_listens.state='collecting'`,
      [...keys,input.startedAt,Math.round(input.heardMs),Math.min(Math.ceil(t.duration_ms/2),240000),JSON.stringify(payload),
       input.sourceId,input.trackId,recordingFingerprint(t)]);
  }
  await db.query(`UPDATE listenbrainz_listens SET state='pending',eligible_at=clock_timestamp()
    WHERE connection_id=$1 AND origin=$2 AND execution_id=$3 AND state='collecting' AND heard_ms>=threshold_ms`,keys);
}

export interface Delivery {
  connection_id:string;origin:string;execution_id:string;payload:unknown;attempts:number;
  lease_owner:string;token_ciphertext:Buffer;key_version:number;username:string;
  source_id:string|null;remote_track_id:string|null;track_fingerprint:string|null;
  payload_frozen_at:Date|null;eligible_at:Date;local_failures:number;uncertain:boolean;
}
export class ListenBrainzRepository {
  constructor(private readonly db:Database) {}
  async status(userId:string):Promise<ListenBrainzStatus> {
    const row=(await this.db.query<{username:string;enabled_at:Date;suspended:boolean;pending:number;sent:number;held:number;last_error:string|null;oldest_pending_at:Date|null;uncertain:number}>(`
      SELECT c.username,c.enabled_at,c.suspended,
      count(*) FILTER(WHERE l.state IN ('pending','sending'))::int pending,
      count(*) FILTER(WHERE l.state='sent')::int sent,count(*) FILTER(WHERE l.state='held')::int held,
      min(l.eligible_at) FILTER(WHERE l.state IN ('pending','sending','held')) oldest_pending_at,
      count(*) FILTER(WHERE l.uncertain AND l.state<>'sent' AND l.state<>'cancelled')::int uncertain,
      (array_agg(l.last_error ORDER BY l.next_at DESC) FILTER(WHERE l.last_error IS NOT NULL))[1] last_error
      FROM listenbrainz_connections c LEFT JOIN listenbrainz_listens l ON l.connection_id=c.id
      WHERE c.user_id=$1 AND c.disconnected_at IS NULL GROUP BY c.id`,[userId])).rows[0];
    return row?{connected:true,username:row.username,enabledAt:row.enabled_at.toISOString(),suspended:row.suspended,
      pending:row.pending,sent:row.sent,held:row.held,lastError:row.last_error,oldestPendingAt:row.oldest_pending_at?.toISOString()??null,uncertain:row.uncertain}:{connected:false,username:null,enabledAt:null,suspended:false,pending:0,sent:0,held:0,lastError:null};
  }
  async connect(userId:string,username:string,ciphertext:Buffer,keyVersion:number):Promise<void> {
    await this.transaction(async tx=>{
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('hirmos-lb-account'),hashtext($1))",[userId]);
      // Duplicate connect clicks are no-ops; changing account requires explicit opt-out.
      const existing=await tx.query('SELECT id FROM listenbrainz_connections WHERE user_id=$1 AND disconnected_at IS NULL',[userId]);
      if(existing.rowCount)throw Error('ALREADY_CONNECTED');
      await tx.query('INSERT INTO listenbrainz_connections(user_id,username,token_ciphertext,key_version) VALUES($1,$2,$3,$4)',[userId,username,ciphertext,keyVersion]);
    });
  }
  async disconnect(userId:string):Promise<void> {
    await this.transaction(async tx=>{
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('hirmos-lb-account'),hashtext($1))",[userId]);
      const rows=await tx.query<{id:string}>(`UPDATE listenbrainz_connections SET disconnected_at=clock_timestamp(),token_ciphertext=NULL
        WHERE user_id=$1 AND disconnected_at IS NULL RETURNING id`,[userId]);
      for(const row of rows.rows)await tx.query(`UPDATE listenbrainz_listens SET state='cancelled',lease_owner=NULL,lease_until=NULL
        WHERE connection_id=$1 AND state<>'sent'`,[row.id]);
    });
  }
  async claim():Promise<Delivery|null> {
    return this.transaction(async tx=>{
      await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='3s'");
      // Expired budget is terminal, including a crashed final attempt.
      await tx.query(`UPDATE listenbrainz_listens SET state='held',last_error=CASE WHEN uncertain OR state='sending' THEN 'delivery_uncertain' ELSE 'retry_exhausted' END,uncertain=uncertain OR state='sending',lease_owner=NULL,lease_until=NULL
        WHERE state IN ('pending','sending') AND (lease_until IS NULL OR lease_until<=clock_timestamp())
        AND (attempts>=8 OR first_dispatch_at<clock_timestamp()-interval '24 hours')`);
      const owner=randomUUID();
      const rows=await tx.query<Delivery>(`WITH candidate AS (
        SELECT l.connection_id,l.origin,l.execution_id FROM listenbrainz_listens l
        JOIN listenbrainz_connections c ON c.id=l.connection_id JOIN users u ON u.id=c.user_id
        WHERE c.disconnected_at IS NULL AND NOT c.suspended AND u.disabled_at IS NULL
          AND l.state IN ('pending','sending') AND l.next_at<=clock_timestamp()
          AND (l.lease_until IS NULL OR l.lease_until<=clock_timestamp())
        ORDER BY l.next_at LIMIT 1 FOR UPDATE OF l SKIP LOCKED
      ), claimed AS (
        UPDATE listenbrainz_listens l SET uncertain=uncertain OR (state='sending' AND attempts>0),state='sending',lease_owner=$1,lease_until=clock_timestamp()+interval '45 seconds'
        FROM candidate p WHERE (l.connection_id,l.origin,l.execution_id)=(p.connection_id,p.origin,p.execution_id) RETURNING l.*
      ) SELECT q.*,c.token_ciphertext,c.key_version,c.username FROM claimed q JOIN listenbrainz_connections c ON c.id=q.connection_id`,[owner]);
      return rows.rows[0]??null;
    });
  }
  async stillActive(row:Delivery):Promise<boolean>{return !!(await this.db.query(`SELECT 1 FROM listenbrainz_connections c JOIN listenbrainz_listens l ON l.connection_id=c.id
    JOIN users u ON u.id=c.user_id WHERE c.id=$1 AND c.disconnected_at IS NULL AND NOT c.suspended AND u.disabled_at IS NULL
    AND l.origin=$2 AND l.execution_id=$3 AND l.lease_owner=$4 AND l.state='sending' AND l.lease_until>clock_timestamp()`,[row.connection_id,row.origin,row.execution_id,row.lease_owner])).rowCount;}
  async prepare(row:Delivery):Promise<void>{
    if(row.payload_frozen_at)return;
    const expired=Date.now()-row.eligible_at.getTime()>=120000;
    const freeze=async(tx:Pick<Database,'query'>,metadata:object,outcome:string)=>{
      const updated=(await tx.query<{payload:unknown;payload_frozen_at:Date}>(`UPDATE listenbrainz_listens
        SET payload=jsonb_set(payload,'{payload,0,track_metadata,additional_info}',
          (payload#>'{payload,0,track_metadata,additional_info}')||$5::jsonb),payload_frozen_at=clock_timestamp(),metadata_outcome=$6
        WHERE connection_id=$1 AND origin=$2 AND execution_id=$3 AND lease_owner=$4 AND state='sending'
          AND lease_until>clock_timestamp() AND payload_frozen_at IS NULL RETURNING payload,payload_frozen_at`,
        [row.connection_id,row.origin,row.execution_id,row.lease_owner,JSON.stringify(metadata),outcome])).rows[0];
      if(!updated)throw new LocalWorkError('delivery_lease_lost');Object.assign(row,updated);
    };
    try{await this.transaction(async tx=>{
      await tx.query("SET LOCAL lock_timeout='300ms'");await tx.query("SET LOCAL statement_timeout='2s'");
      const result=row.source_id&&row.remote_track_id&&row.track_fingerprint?
        await resolveListenRecordingMetadata(tx,row.source_id,row.remote_track_id,row.track_fingerprint):
        {metadata:{},outcome:'reference_unavailable',temporary:false};
      if(result.temporary&&!expired)throw new LocalWorkError('metadata_wait',Date.now()+10000);
      await freeze(tx,result.metadata,result.temporary?'metadata_wait_expired':result.outcome);
    });}catch(error){
      const sql=databaseFailure(error);
      if(expired&&sql)await this.transaction(tx=>freeze(tx,{},'metadata_database_'+sql.sqlState));
      else if(sql)throw new LocalWorkError('metadata_wait',Date.now()+10000,sql.sqlState);
      else throw error;
    }
  }
  /** Only called after an outbound permit, immediately before actual HTTP. */
  async beginDispatch(row:Delivery):Promise<void>{
    await this.transaction(async tx=>{
      await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='2s'");
      const active=await tx.query(`SELECT c.id FROM listenbrainz_connections c JOIN users u ON u.id=c.user_id
        WHERE c.id=$1 AND c.disconnected_at IS NULL AND NOT c.suspended AND u.disabled_at IS NULL FOR SHARE OF c`,[row.connection_id]);
      if(!active.rowCount)throw new LocalWorkError('connection_inactive');
      const result=(await tx.query<{attempts:number}>(`UPDATE listenbrainz_listens SET attempts=attempts+1,
        first_dispatch_at=COALESCE(first_dispatch_at,clock_timestamp()),uncertain=true,local_failures=0,
        lease_until=clock_timestamp()+interval '45 seconds'
        WHERE connection_id=$1 AND origin=$2 AND execution_id=$3 AND lease_owner=$4 AND state='sending'
          AND payload_frozen_at IS NOT NULL AND lease_until>clock_timestamp() AND attempts<8 RETURNING attempts`,
        [row.connection_id,row.origin,row.execution_id,row.lease_owner])).rows[0];
      if(!result)throw new LocalWorkError('delivery_lease_lost');row.attempts=result.attempts;
    });
  }
  async deferLocal(row:Delivery,reason:string,retryAt?:number|null):Promise<void>{
    await this.transaction(tx=>tx.query(`UPDATE listenbrainz_listens SET state=CASE WHEN local_failures>=19 THEN 'held' ELSE 'pending' END,
      local_failures=local_failures+1,last_error=$5,next_at=GREATEST(clock_timestamp()+
        CASE WHEN $5='metadata_wait' THEN 10 ELSE LEAST(900,10*power(2,LEAST(local_failures,7))) END*interval '1 second',COALESCE($6::timestamptz,clock_timestamp())),
      lease_owner=NULL,lease_until=NULL WHERE connection_id=$1 AND origin=$2 AND execution_id=$3 AND lease_owner=$4 AND state='sending'`,
      [row.connection_id,row.origin,row.execution_id,row.lease_owner,reason,retryAt?new Date(retryAt):null]));
  }
  async renewCredential(userId:string,username:string,ciphertext:Buffer,keyVersion:number,requestId:string):Promise<void>{
    await this.transaction(async tx=>{
      const c=(await tx.query<{id:string;username:string}>(`SELECT c.id,c.username FROM listenbrainz_connections c JOIN users u ON u.id=c.user_id
        WHERE c.user_id=$1 AND c.disconnected_at IS NULL AND u.disabled_at IS NULL FOR UPDATE OF c`,[userId])).rows[0];
      if(!c)throw Error('NOT_CONNECTED');if(c.username!==username)throw Error('ACCOUNT_MISMATCH');
      const receipt=await tx.query(`SELECT 1 FROM listenbrainz_recovery_receipts WHERE user_id=$1 AND request_id=$2 AND connection_id=$3 AND action='credential'`,[userId,requestId,c.id]);
      if(receipt.rowCount)return;
      await tx.query(`UPDATE listenbrainz_connections SET token_ciphertext=$2,key_version=$3,suspended=false WHERE id=$1`,[c.id,ciphertext,keyVersion]);
      await tx.query(`INSERT INTO listenbrainz_recovery_receipts(user_id,request_id,connection_id,action,affected) VALUES($1,$2,$3,'credential',1)`,[userId,requestId,c.id]);
    });
  }
  async retryHeld(userId:string,requestId:string):Promise<number>{
    return this.transaction(async tx=>{
      const c=(await tx.query<{id:string}>(`SELECT c.id FROM listenbrainz_connections c JOIN users u ON u.id=c.user_id
        WHERE c.user_id=$1 AND c.disconnected_at IS NULL AND NOT c.suspended AND u.disabled_at IS NULL FOR UPDATE OF c`,[userId])).rows[0];
      if(!c)throw Error('CONNECTION_INACTIVE');
      const old=(await tx.query<{affected:number}>(`SELECT affected FROM listenbrainz_recovery_receipts WHERE user_id=$1 AND request_id=$2 AND connection_id=$3 AND action='retry'`,[userId,requestId,c.id])).rows[0];
      if(old)return old.affected;
      const result=await tx.query(`WITH chosen AS (SELECT connection_id,origin,execution_id FROM listenbrainz_listens
        WHERE connection_id=$1 AND state='held' ORDER BY started_at LIMIT 500 FOR UPDATE)
        UPDATE listenbrainz_listens l SET state='pending',attempts=0,first_dispatch_at=NULL,local_failures=0,last_error=NULL,
        next_at=clock_timestamp(),lease_owner=NULL,lease_until=NULL FROM chosen c
        WHERE (l.connection_id,l.origin,l.execution_id)=(c.connection_id,c.origin,c.execution_id)`,[c.id]);
      const affected=result.rowCount??0;
      await tx.query(`INSERT INTO listenbrainz_recovery_receipts(user_id,request_id,connection_id,action,affected) VALUES($1,$2,$3,'retry',$4)`,[userId,requestId,c.id,affected]);
      return affected;
    });
  }
  async finish(row:Delivery,outcome:{error?:string;retryAt?:Date;authorization?:boolean;uncertain?:boolean}):Promise<void>{
    await this.transaction(async tx=>{
      // Connection -> listen lock order matches disconnect/capture.
      await tx.query('SELECT id FROM listenbrainz_connections WHERE id=$1 FOR UPDATE',[row.connection_id]);
      if(outcome.authorization)await tx.query('UPDATE listenbrainz_connections SET suspended=true WHERE id=$1 AND disconnected_at IS NULL AND token_ciphertext=$2',[row.connection_id,row.token_ciphertext]);
      const state=!outcome.error?'sent':outcome.retryAt&&row.attempts<8?'pending':'held';
      await tx.query(`UPDATE listenbrainz_listens SET state=$5,last_error=$6,next_at=COALESCE($7,clock_timestamp()),
        sent_at=CASE WHEN $5='sent' THEN clock_timestamp() ELSE NULL END,uncertain=$8,lease_owner=NULL,lease_until=NULL
        WHERE connection_id=$1 AND origin=$2 AND execution_id=$3 AND lease_owner=$4 AND state='sending'`,
      [row.connection_id,row.origin,row.execution_id,row.lease_owner,state,outcome.error??null,outcome.retryAt??null,outcome.uncertain??false]);
    });
  }
  private transaction<T>(fn:(tx:Pick<Database,'query'>)=>Promise<T>):Promise<T>{if(!this.db.transaction)throw Error('Scrobbling requires transactions');return this.db.transaction(async tx=>{await tx.query("SET LOCAL lock_timeout='1s'");await tx.query("SET LOCAL statement_timeout='3s'");return fn(tx);});}
}
