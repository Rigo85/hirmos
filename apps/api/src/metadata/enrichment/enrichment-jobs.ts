import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import type { Database } from '../../db/database.js';

type Tx = Pick<Database,'query'>;
export interface EnrichmentJob {
  id: string; sourceId: string; artistId: string; provider: string;
  owner: string; attempts: number; deadlineAt: number; refreshRequest: string | null;
  failures:number; localFailures?:number; reselectRequest?:string|null;
}
export class EnrichmentLeaseLost extends Error {
  constructor() { super('Metadata work ownership expired'); this.name='EnrichmentLeaseLost'; }
}

/** Uses the existing durable jobs table; older metadata workers cannot claim this kind. */
export interface EnrichmentScope { sourceId:string; artistIds:readonly string[] }
export class EnrichmentJobs {
  public constructor(private readonly db: Database, private readonly scope?:EnrichmentScope) {}

  private query<Row extends QueryResultRow = QueryResultRow>(text:string,values?:readonly unknown[]) {
    if (!this.db.transaction) throw new Error('Metadata jobs require transactions');
    return this.db.transaction(async tx=>{
      await tx.query("SET LOCAL lock_timeout='2s'");
      await tx.query("SET LOCAL statement_timeout='5s'");
      return tx.query<Row>(text,values);
    });
  }

  /** Explicit administrative reevaluation. Does not override an operator pause. */
  public async requestIdentity(sourceId:string,artistId:string):Promise<number>{
    if(this.scope&&(this.scope.sourceId!==sourceId||!this.scope.artistIds.includes(artistId)))return 0;
    const request=randomUUID();
    return (await this.query(`INSERT INTO background_jobs(kind,dedupe_key,payload,priority)
      SELECT 'metadata_enrichment',$1::text||':'||p.provider||':'||$2::text,
        jsonb_build_object('sourceId',$1::text,'remoteId',$2::text,'provider',p.provider,'refreshRequest',$3::text),6
      FROM metadata_enrichment_providers p JOIN music_sources s ON s.id=p.source_id AND s.enabled
       JOIN catalog_artists a ON a.source_id=s.id AND a.remote_artist_id=$2 AND a.missing_since IS NULL
      WHERE p.source_id=$1::uuid AND p.fetch_enabled AND 'identity'=ANY(p.capabilities) AND NOT hirmos_metadata_paused($1::uuid,$2::text,p.provider)
      ON CONFLICT(kind,dedupe_key) DO UPDATE SET payload=background_jobs.payload||jsonb_build_object('refreshRequest',$3::text),
       status=CASE WHEN background_jobs.status='running' THEN 'running' ELSE 'pending' END,
       available_at=clock_timestamp(),metadata_failures=0,local_failures=0,last_error_code=NULL
      WHERE background_jobs.last_error_code IS DISTINCT FROM 'operator_paused' RETURNING id`,[sourceId,artistId,request])).rowCount??0;
  }

  public async enqueue(sourceId: string, artistId: string, provider: string): Promise<void> {
    if(this.scope&&(this.scope.sourceId!==sourceId||!this.scope.artistIds.includes(artistId)))return;
    await this.query(`INSERT INTO background_jobs (kind,dedupe_key,payload,priority)
      SELECT 'metadata_enrichment',$1,jsonb_build_object('sourceId',$2::text,'remoteId',$3::text,'provider',$4::text),CASE WHEN 'identity'=ANY(p.capabilities) THEN 6 ELSE 5 END
        FROM metadata_enrichment_providers p JOIN music_sources s ON s.id=p.source_id
        WHERE p.source_id=$2::uuid AND p.provider=$4 AND p.fetch_enabled AND s.enabled AND NOT hirmos_metadata_paused($2::uuid,$3::text,p.provider)
      ON CONFLICT (kind,dedupe_key) DO UPDATE SET status='pending',available_at=clock_timestamp(),
        attempts=0,metadata_failures=0,local_failures=0,lease_owner=NULL,lease_expires_at=NULL,last_error_code=NULL,updated_at=clock_timestamp()
      WHERE background_jobs.status='completed'`,[`${sourceId}:${provider}:${artistId}`,sourceId,artistId,provider]);
  }

  /** Durable local reselection, including requests arriving while a job owns a
   * lease. Unlike refreshRequest, this never forces a provider HTTP request. */
  public async requestReselection(sourceId:string,artistId:string,provider:string):Promise<void>{
    if(this.scope&&(this.scope.sourceId!==sourceId||!this.scope.artistIds.includes(artistId)))return;
    await this.query(`INSERT INTO background_jobs(kind,dedupe_key,payload,priority)
      SELECT 'metadata_enrichment',$1,jsonb_build_object('sourceId',$2::text,'remoteId',$3::text,
        'provider',$4::text,'reselectRequest',$5::text),5
      FROM metadata_enrichment_providers p JOIN music_sources s ON s.id=p.source_id
      WHERE p.source_id=$2::uuid AND p.provider=$4 AND p.fetch_enabled AND s.enabled
        AND 'popular'=ANY(p.capabilities) AND NOT hirmos_metadata_paused($2::uuid,$3::text,p.provider)
      ON CONFLICT(kind,dedupe_key) DO UPDATE SET
        payload=background_jobs.payload||jsonb_build_object('reselectRequest',$5::text),
        status=CASE WHEN background_jobs.status='completed' THEN 'pending' ELSE background_jobs.status END,
        available_at=CASE WHEN background_jobs.status='completed' THEN clock_timestamp() ELSE background_jobs.available_at END,
        local_failures=CASE WHEN background_jobs.status='completed' THEN 0 ELSE background_jobs.local_failures END,
        updated_at=clock_timestamp()`,[`${sourceId}:${provider}:${artistId}`,sourceId,artistId,provider,randomUUID()]);
  }

  public async enqueueDue(selectionRevision: string, contextKey: string,providers?:readonly string[]): Promise<number> {
    if (!selectionRevision || selectionRevision.length>200 || !/^[0-9a-f]{64}$/.test(contextKey)) throw new Error('Invalid metadata policy revision');
    const result=await this.query(`WITH identities AS MATERIALIZED (
      SELECT DISTINCT n.source_id,n.preferred_id artist_id FROM hirmos_artist_navigation n
       JOIN music_sources s ON s.id=n.source_id AND s.enabled WHERE n.preferred_id IS NOT NULL
    ), candidates AS (
      SELECT i.source_id,i.artist_id,p.provider,CASE WHEN 'identity'=ANY(p.capabilities) THEN 6 ELSE 5 END AS priority FROM identities i
      JOIN catalog_artists a ON a.source_id=i.source_id AND a.remote_artist_id=i.artist_id AND a.missing_since IS NULL
      JOIN metadata_enrichment_providers p ON p.source_id=i.source_id AND p.fetch_enabled
      JOIN metadata_enrichment_revisions r ON r.source_id=i.source_id
      LEFT JOIN metadata_enrichment_targets t ON t.source_id=i.source_id AND t.remote_artist_id=i.artist_id
      CROSS JOIN LATERAL (SELECT md5(COALESCE(jsonb_agg(jsonb_build_array(id,COALESCE(ar.revision,0)) ORDER BY id),'[]'::jsonb)::text) revision
        FROM unnest(COALESCE((SELECT array_agg(peer.remote_artist_id) FROM canonical_artist_members member JOIN canonical_artist_members peer
          ON peer.source_id=member.source_id AND peer.canonical_artist_id=member.canonical_artist_id
          WHERE member.source_id=i.source_id AND member.remote_artist_id=i.artist_id),ARRAY[i.artist_id])) ids(id)
        LEFT JOIN metadata_artist_input_revisions ar ON ar.source_id=i.source_id AND ar.remote_artist_id=id) inputs
      WHERE ($3::jsonb IS NULL OR i.source_id::text=$3->>'sourceId' AND ($3->'artistIds') ? i.artist_id)
        AND ($4::text[] IS NULL OR p.provider=ANY($4::text[]))
        AND NOT hirmos_metadata_paused(i.source_id,i.artist_id,p.provider)
        AND (p.blocked_reason IS NULL OR p.retry_at<=clock_timestamp()) AND (t.source_id IS NULL
        OR t.context->>'inputRevision' IS DISTINCT FROM inputs.revision
        OR t.context->>'selectionRevision' IS DISTINCT FROM $1
        OR EXISTS(SELECT 1 FROM unnest(p.capabilities) AS c(capability)
          LEFT JOIN metadata_enrichment_evidence e ON e.source_id=i.source_id AND e.remote_artist_id=i.artist_id
            AND e.provider=p.provider AND e.capability=c.capability AND e.context_key=$2
          WHERE e.source_id IS NULL OR e.next_attempt_at<=clock_timestamp()
            OR e.artist_input_revision IS DISTINCT FROM inputs.revision
            OR e.attempt_provider_revision IS DISTINCT FROM p.revision
            OR (e.attempt_id IS NOT NULL AND e.attempt_deadline<=clock_timestamp())))
    ) INSERT INTO background_jobs (kind,dedupe_key,payload,priority)
      SELECT 'metadata_enrichment',source_id::text||':'||provider||':'||artist_id,
        jsonb_build_object('sourceId',source_id::text,'remoteId',artist_id,'provider',provider),priority FROM candidates
      ON CONFLICT(kind,dedupe_key) DO UPDATE SET status='pending',available_at=clock_timestamp(),attempts=0,metadata_failures=0,local_failures=0,
        lease_owner=NULL,lease_expires_at=NULL,last_error_code=NULL,updated_at=clock_timestamp()
      WHERE background_jobs.status='completed' AND background_jobs.last_error_code IS DISTINCT FROM 'local_retry_exhausted' RETURNING id`,[selectionRevision,contextKey,this.scope?JSON.stringify(this.scope):null,providers??null]);
    await this.query(`UPDATE background_jobs j SET status='completed',lease_owner=NULL,lease_expires_at=NULL,
      last_error_code=NULL,updated_at=clock_timestamp() WHERE kind='metadata_enrichment'
      AND ($1::jsonb IS NULL OR j.payload->>'sourceId'=$1->>'sourceId' AND ($1->'artistIds') ? (j.payload->>'remoteId'))
      AND (status IN ('pending','failed') OR status='running' AND lease_expires_at<=clock_timestamp())
      AND j.last_error_code IS DISTINCT FROM 'operator_paused'
      AND (EXISTS(SELECT 1 FROM hirmos_artist_navigation n
        WHERE n.source_id=(j.payload->>'sourceId')::uuid AND n.remote_artist_id=j.payload->>'remoteId'
        AND n.preferred_id<>n.remote_artist_id)
      OR NOT EXISTS(SELECT 1 FROM catalog_artists a JOIN music_sources s ON s.id=a.source_id AND s.enabled
        JOIN metadata_enrichment_providers p ON p.source_id=s.id AND p.provider=j.payload->>'provider' AND p.fetch_enabled
        WHERE a.source_id=(j.payload->>'sourceId')::uuid AND a.remote_artist_id=j.payload->>'remoteId' AND a.missing_since IS NULL))`,[this.scope?JSON.stringify(this.scope):null]);
    return result.rowCount??0;
  }


  /** Manual Popular refresh. Keep running leases and provider/backoff state; a
   * request arriving during HTTP is durable and runs after that observation. */
  public async requestPopular(sourceId:string):Promise<number>{
    const request=randomUUID();
    const result=await this.query(`WITH artists AS (
      SELECT DISTINCT n.source_id,n.preferred_id artist_id FROM hirmos_artist_navigation n
       JOIN music_sources s ON s.id=n.source_id AND s.enabled
       WHERE n.source_id=$1 AND n.preferred_id IS NOT NULL
    ) INSERT INTO background_jobs(kind,dedupe_key,payload,priority)
      SELECT 'metadata_enrichment',a.source_id::text||':'||p.provider||':'||a.artist_id,
        jsonb_build_object('sourceId',a.source_id::text,'remoteId',a.artist_id,'provider',p.provider,'refreshRequest',$2::text),5
      FROM artists a JOIN metadata_enrichment_providers p ON p.source_id=a.source_id AND p.fetch_enabled
        AND 'popular'=ANY(p.capabilities) AND NOT hirmos_metadata_paused(a.source_id,a.artist_id,p.provider)
      WHERE ($3::jsonb IS NULL OR a.source_id::text=$3->>'sourceId' AND ($3->'artistIds') ? a.artist_id)
      ON CONFLICT(kind,dedupe_key) DO UPDATE SET payload=background_jobs.payload||jsonb_build_object('refreshRequest',$2::text),
        status=CASE WHEN background_jobs.status='completed' THEN 'pending' ELSE background_jobs.status END,
        available_at=CASE WHEN background_jobs.status='completed' THEN clock_timestamp() ELSE background_jobs.available_at END,
        attempts=CASE WHEN background_jobs.status='completed' THEN 0 ELSE background_jobs.attempts END,
        local_failures=CASE WHEN background_jobs.status='completed' THEN 0 ELSE background_jobs.local_failures END,updated_at=clock_timestamp()
      RETURNING id`,[sourceId,request,this.scope?JSON.stringify(this.scope):null]);
    return result.rowCount??0;
  }

  public async claim(worker: string, leaseMs=60000,providers?:readonly string[]): Promise<EnrichmentJob|null> {
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(worker) || !Number.isSafeInteger(leaseMs) || leaseMs<1000 || leaseMs>120000) throw new Error('Invalid enrichment worker');
    const owner=`${worker}:${randomUUID()}`;
    const row=(await this.query<{id:string;payload:{sourceId:string;remoteId:string;provider:string;refreshRequest?:string;reselectRequest?:string};attempts:number;metadata_failures:number;local_failures:number;lease_expires_at:Date}>(
      `WITH candidate AS (SELECT j.id FROM background_jobs j
        JOIN music_sources s ON s.id=(j.payload->>'sourceId')::uuid AND s.enabled
        JOIN metadata_enrichment_providers p ON p.source_id=s.id AND p.provider=j.payload->>'provider' AND p.fetch_enabled
        JOIN catalog_artists a ON a.source_id=s.id AND a.remote_artist_id=j.payload->>'remoteId' AND a.missing_since IS NULL
        WHERE j.kind='metadata_enrichment'
          AND NOT hirmos_metadata_paused(s.id,a.remote_artist_id,p.provider)
          AND ($4::text[] IS NULL OR p.provider=ANY($4::text[]))
          AND ($3::jsonb IS NULL OR j.payload->>'sourceId'=$3->>'sourceId' AND ($3->'artistIds') ? (j.payload->>'remoteId'))
          AND (p.blocked_reason IS NULL OR p.retry_at<=clock_timestamp())
          AND ('identity'=ANY(p.capabilities) OR NOT EXISTS(
            SELECT 1 FROM background_jobs dependency JOIN metadata_enrichment_providers ip
              ON ip.source_id=s.id AND ip.provider=dependency.payload->>'provider' AND ip.fetch_enabled AND 'identity'=ANY(ip.capabilities)
            WHERE dependency.kind='metadata_enrichment' AND dependency.payload->>'sourceId'=j.payload->>'sourceId'
              AND dependency.payload->>'remoteId'=j.payload->>'remoteId' AND dependency.status IN ('pending','running','failed')
              AND NOT hirmos_metadata_paused(s.id,a.remote_artist_id,ip.provider)))
          AND ((j.status IN ('pending','failed') AND j.available_at<=clock_timestamp())
            OR (j.status='running' AND j.lease_expires_at<=clock_timestamp()))
        ORDER BY j.available_at,j.priority DESC,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1)
      UPDATE background_jobs j SET status='running',attempts=attempts+1,lease_owner=$1,
        lease_expires_at=clock_timestamp()+$2*interval '1 millisecond',updated_at=clock_timestamp()
        FROM candidate WHERE j.id=candidate.id RETURNING j.id::text,j.payload,j.attempts,j.metadata_failures,j.local_failures,j.lease_expires_at`,[owner,leaseMs,this.scope?JSON.stringify(this.scope):null,providers??null])).rows[0];
    return row?{id:row.id,sourceId:row.payload.sourceId,artistId:row.payload.remoteId,provider:row.payload.provider,
      owner,attempts:row.attempts,failures:row.metadata_failures,localFailures:row.local_failures,deadlineAt:row.lease_expires_at.getTime(),refreshRequest:row.payload.refreshRequest??null,reselectRequest:row.payload.reselectRequest??null}:null;
  }

  public async renew(job:EnrichmentJob):Promise<void>{
    const row=(await this.query<{deadline:Date}>(`UPDATE background_jobs SET lease_expires_at=clock_timestamp()+interval '60 seconds',
      updated_at=clock_timestamp() WHERE id=$1 AND kind='metadata_enrichment' AND status='running' AND lease_owner=$2
      AND lease_expires_at>clock_timestamp() AND attempts=$3
      AND NOT hirmos_metadata_paused((payload->>'sourceId')::uuid,payload->>'remoteId',payload->>'provider') RETURNING lease_expires_at deadline`,[job.id,job.owner,job.attempts])).rows[0];
    if(!row)throw new EnrichmentLeaseLost();job.deadlineAt=row.deadline.getTime();
  }

  public async finish(job: EnrichmentJob, retryAt: number|null, code: string|null): Promise<void> {
    if (code!==null && !/^[a-z_]{1,60}$/.test(code)) throw new Error('Invalid enrichment job outcome');
    if (retryAt!==null && (!Number.isFinite(retryAt) || retryAt<0)) throw new Error('Invalid metadata retry time');
    const result=await this.query(`UPDATE background_jobs SET
      status=CASE WHEN (payload->>'refreshRequest' IS DISTINCT FROM $6::text OR payload->>'reselectRequest' IS DISTINCT FROM $7::text) THEN 'pending' ELSE $3 END,
      available_at=CASE WHEN (payload->>'refreshRequest' IS DISTINCT FROM $6::text OR payload->>'reselectRequest' IS DISTINCT FROM $7::text) THEN COALESCE($4::timestamptz,clock_timestamp()) ELSE COALESCE($4::timestamptz,available_at) END,
      payload=(CASE WHEN payload->>'refreshRequest' IS NOT DISTINCT FROM $6::text AND $3='completed'
        THEN payload-'refreshRequest' ELSE payload END)
        - CASE WHEN payload->>'reselectRequest' IS NOT DISTINCT FROM $7::text AND $3='completed'
          THEN ARRAY['reselectRequest'] ELSE ARRAY[]::text[] END,
      lease_owner=NULL,lease_expires_at=NULL,last_error_code=$5,updated_at=clock_timestamp()
      ,local_failures=CASE WHEN $5 LIKE 'local_%' THEN local_failures+1 ELSE 0 END
      ,metadata_failures=CASE WHEN $5 LIKE 'local_%' THEN metadata_failures WHEN $5 IN ('provider_temporarily_unavailable','provider_retry_exhausted','enrichment_failed') THEN metadata_failures+1 ELSE 0 END
      WHERE id=$1 AND kind='metadata_enrichment' AND status='running' AND lease_owner=$2
        AND lease_expires_at>clock_timestamp()
        AND NOT hirmos_metadata_paused((payload->>'sourceId')::uuid,payload->>'remoteId',payload->>'provider') RETURNING id`,
    [job.id,job.owner,retryAt===null?'completed':'failed',retryAt===null?null:new Date(retryAt),code,job.refreshRequest,job.reselectRequest??null]);
    if (!result.rowCount) throw new EnrichmentLeaseLost();
  }
}

export async function assertEnrichmentLease(tx: Tx, job: EnrichmentJob): Promise<void> {
  const owned=(await tx.query(`SELECT 1 FROM background_jobs WHERE id=$1 AND kind='metadata_enrichment'
    AND lease_owner=$2 AND status='running' AND lease_expires_at>clock_timestamp()
    AND payload->>'sourceId'=$3 AND payload->>'provider'=$4 AND payload->>'remoteId'=$5
    AND NOT hirmos_metadata_paused($3::uuid,$5,$4) FOR UPDATE`,
  [job.id,job.owner,job.sourceId,job.provider,job.artistId])).rowCount;
  if (!owned) throw new EnrichmentLeaseLost();
}
