import {listenRecordingMetadata} from './recording-metadata.js';
import { randomUUID } from 'node:crypto';
import type { Database } from '../db/database.js';
import type { ListenBrainzStatus } from '@hirmos/contracts';

/** Called inside the already-idempotent activity projection/import transaction. */
export async function captureListen(db: Pick<Database,'query'>, input: {
  userId:string; origin:'online'|'offline'; executionId:string; sourceId:string;
  trackId:string; startedAt:Date; heardMs:number;
}):Promise<void> {
  if (!Number.isFinite(input.startedAt.getTime()) || input.heardMs<=0) return;
  // A short row lock serializes opt-out with capture, never with provider HTTP.
  const connection=(await db.query<{id:string}>(`SELECT c.id FROM listenbrainz_connections c
    JOIN users u ON u.id=c.user_id WHERE c.user_id=$1 AND c.disconnected_at IS NULL
    AND NOT c.suspended AND u.disabled_at IS NULL AND c.enabled_at<=$2 FOR SHARE OF c`,[input.userId,input.startedAt])).rows[0];
  if (!connection) return;
  const existing=(await db.query(`SELECT 1 FROM listenbrainz_listens WHERE connection_id=$1 AND origin=$2 AND execution_id=$3`,
    [connection.id,input.origin,input.executionId])).rowCount;
  const recording=existing?{}:await listenRecordingMetadata(db,input.sourceId,input.trackId);
  await db.query(`INSERT INTO listenbrainz_listens(connection_id,origin,execution_id,started_at,heard_ms,threshold_ms,payload)
    SELECT $1,$2,$3,$4,$5,LEAST(ceil(t.duration_ms/2.0)::int,240000),
      jsonb_build_object('listen_type',CASE WHEN $2='offline' THEN 'import' ELSE 'single' END,'payload',jsonb_build_array(jsonb_build_object(
        'listened_at',floor(extract(epoch FROM $4::timestamptz))::bigint,
        'track_metadata',jsonb_build_object('artist_name',t.artist_name,'track_name',t.title,
          'release_name',t.album_name,'additional_info',jsonb_build_object('duration_ms',t.duration_ms,'submission_client','Hirmos') || $8::jsonb))))
    FROM catalog_tracks t JOIN music_sources s ON s.id=t.source_id
    WHERE t.source_id=$6 AND t.remote_track_id=$7 AND s.enabled AND t.duration_ms>0
      AND length(btrim(t.title))>0 AND length(btrim(t.artist_name))>0
    ON CONFLICT(connection_id,origin,execution_id) DO UPDATE
      SET heard_ms=LEAST(86400000,listenbrainz_listens.heard_ms+EXCLUDED.heard_ms)
      WHERE listenbrainz_listens.state='collecting'`,
    [connection.id,input.origin,input.executionId,input.startedAt,Math.round(input.heardMs),input.sourceId,input.trackId,JSON.stringify(recording)]);
  await db.query(`UPDATE listenbrainz_listens SET state='pending',eligible_at=clock_timestamp()
    WHERE connection_id=$1 AND origin=$2 AND execution_id=$3 AND state='collecting' AND heard_ms>=threshold_ms`,
    [connection.id,input.origin,input.executionId]);
}

export interface Delivery {
  connection_id:string;origin:string;execution_id:string;payload:unknown;attempts:number;
  lease_owner:string;token_ciphertext:Buffer;key_version:number;username:string;
}
export class ListenBrainzRepository {
  constructor(private readonly db:Database) {}
  async status(userId:string):Promise<ListenBrainzStatus> {
    const row=(await this.db.query<{username:string;enabled_at:Date;suspended:boolean;pending:number;sent:number;held:number;last_error:string|null}>(`
      SELECT c.username,c.enabled_at,c.suspended,
      count(*) FILTER(WHERE l.state IN ('pending','sending'))::int pending,
      count(*) FILTER(WHERE l.state='sent')::int sent,count(*) FILTER(WHERE l.state='held')::int held,
      (array_agg(l.last_error ORDER BY l.next_at DESC) FILTER(WHERE l.last_error IS NOT NULL))[1] last_error
      FROM listenbrainz_connections c LEFT JOIN listenbrainz_listens l ON l.connection_id=c.id
      WHERE c.user_id=$1 AND c.disconnected_at IS NULL GROUP BY c.id`,[userId])).rows[0];
    return row?{connected:true,username:row.username,enabledAt:row.enabled_at.toISOString(),suspended:row.suspended,
      pending:row.pending,sent:row.sent,held:row.held,lastError:row.last_error}:{connected:false,username:null,enabledAt:null,suspended:false,pending:0,sent:0,held:0,lastError:null};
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
      await tx.query(`UPDATE listenbrainz_listens SET state='held',last_error='retry_exhausted',lease_owner=NULL,lease_until=NULL
        WHERE state IN ('pending','sending') AND (lease_until IS NULL OR lease_until<=clock_timestamp())
        AND (attempts>=8 OR eligible_at<clock_timestamp()-interval '24 hours')`);
      const owner=randomUUID();
      const rows=await tx.query<Delivery>(`WITH candidate AS (
        SELECT l.connection_id,l.origin,l.execution_id FROM listenbrainz_listens l
        JOIN listenbrainz_connections c ON c.id=l.connection_id JOIN users u ON u.id=c.user_id
        WHERE c.disconnected_at IS NULL AND NOT c.suspended AND u.disabled_at IS NULL
          AND l.state IN ('pending','sending') AND l.next_at<=clock_timestamp()
          AND (l.lease_until IS NULL OR l.lease_until<=clock_timestamp())
        ORDER BY l.next_at LIMIT 1 FOR UPDATE OF l SKIP LOCKED
      ), claimed AS (
        UPDATE listenbrainz_listens l SET state='sending',attempts=attempts+1,lease_owner=$1,lease_until=clock_timestamp()+interval '45 seconds'
        FROM candidate p WHERE (l.connection_id,l.origin,l.execution_id)=(p.connection_id,p.origin,p.execution_id) RETURNING l.*
      ) SELECT q.*,c.token_ciphertext,c.key_version,c.username FROM claimed q JOIN listenbrainz_connections c ON c.id=q.connection_id`,[owner]);
      return rows.rows[0]??null;
    });
  }
  async stillActive(row:Delivery):Promise<boolean>{return !!(await this.db.query(`SELECT 1 FROM listenbrainz_connections c JOIN listenbrainz_listens l ON l.connection_id=c.id
    JOIN users u ON u.id=c.user_id WHERE c.id=$1 AND c.disconnected_at IS NULL AND NOT c.suspended AND u.disabled_at IS NULL
    AND l.origin=$2 AND l.execution_id=$3 AND l.lease_owner=$4 AND l.state='sending'`,[row.connection_id,row.origin,row.execution_id,row.lease_owner])).rowCount;}
  async finish(row:Delivery,outcome:{error?:string;retryAt?:Date;authorization?:boolean}):Promise<void>{
    await this.transaction(async tx=>{
      // Connection -> listen lock order matches disconnect/capture.
      await tx.query('SELECT id FROM listenbrainz_connections WHERE id=$1 FOR UPDATE',[row.connection_id]);
      if(outcome.authorization)await tx.query('UPDATE listenbrainz_connections SET suspended=true WHERE id=$1 AND disconnected_at IS NULL',[row.connection_id]);
      const state=!outcome.error?'sent':outcome.retryAt&&row.attempts<8?'pending':'held';
      await tx.query(`UPDATE listenbrainz_listens SET state=$5,last_error=$6,next_at=COALESCE($7,clock_timestamp()),
        sent_at=CASE WHEN $5='sent' THEN clock_timestamp() ELSE NULL END,lease_owner=NULL,lease_until=NULL
        WHERE connection_id=$1 AND origin=$2 AND execution_id=$3 AND lease_owner=$4 AND state='sending'`,
      [row.connection_id,row.origin,row.execution_id,row.lease_owner,state,outcome.error??null,outcome.retryAt??null]);
    });
  }
  private transaction<T>(fn:(tx:Pick<Database,'query'>)=>Promise<T>):Promise<T>{if(!this.db.transaction)throw Error('Scrobbling requires transactions');return this.db.transaction(fn);}
}
