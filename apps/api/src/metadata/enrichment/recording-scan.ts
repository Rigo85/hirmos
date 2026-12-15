import {LocalWorkError,databaseFailure} from '../../integrations/local-work-error.js';
import {randomUUID} from 'node:crypto';
import type {Database} from '../../db/database.js';
import {catalogTransaction,prepareArtist,transactionDatabase,CatalogContextChanged} from './catalog-context.js';
import {RecordingCorrespondenceService,type RecordingCorrespondences} from './recording-correspondence-service.js';
import {recordingCorrespondencePolicy} from './recording-correspondence-policy.js';
import {snapshotKey,MusicBrainzSqlError,type MusicBrainzSqlReader} from './musicbrainz-sql-session.js';
import {RenewableWork} from './renewable-work.js';
import {EnrichmentJobs,type EnrichmentScope} from './enrichment-jobs.js';

type Tx=Pick<Database,'query'>;
interface Scan {source_id:string;remote_artist_id:string;wanted_key:string;generation:string;lease_owner:string}
const available=`NOT hirmos_metadata_paused(i.source_id,i.remote_artist_id,'musicbrainz-recordings')
 AND NOT hirmos_metadata_paused(i.source_id,i.remote_artist_id,'musicbrainz-identity')
 AND NOT EXISTS(SELECT 1 FROM background_jobs dependency JOIN metadata_enrichment_providers ip
   ON ip.source_id=i.source_id AND ip.provider=dependency.payload->>'provider' AND ip.fetch_enabled AND 'identity'=ANY(ip.capabilities)
   WHERE dependency.kind='metadata_enrichment' AND dependency.payload->>'sourceId'=i.source_id::text
   AND dependency.payload->>'remoteId'=i.remote_artist_id AND dependency.status IN ('pending','running','failed'))`;

/** Runs after catalog changes, identity confirmation and MB generation changes.
 * Only input changes unlock completed semantic decisions; transient failures have
 * a bounded attempt budget. A later hourly sync does not reset that budget. */
export class RecordingScan {
 private readonly service:RecordingCorrespondences;
 constructor(private readonly db:Database,private readonly reader:MusicBrainzSqlReader|null,
  private readonly selectionRevision:string,private readonly scope?:EnrichmentScope,
  private readonly observe:(event:object)=>void=()=>{},service?:RecordingCorrespondences){
  this.service=service??new RecordingCorrespondenceService(db,reader);
 }
 async enqueueDue():Promise<number>{
  if(!this.reader)return 0;
  const generation=await this.reader.read(Date.now()+15000,undefined,async s=>snapshotKey(s.snapshot));
  const r=await this.db.query(`INSERT INTO metadata_recording_scans(source_id,remote_artist_id,wanted_key,generation)
   SELECT i.source_id,i.remote_artist_id,i.input_key||':'||$1,$2 FROM hirmos_recording_scan_inputs i
   WHERE ${available} AND ($3::uuid IS NULL OR i.source_id=$3 AND i.remote_artist_id=ANY($4::text[]))
   ON CONFLICT(source_id,remote_artist_id) DO UPDATE SET wanted_key=EXCLUDED.wanted_key,generation=EXCLUDED.generation,
    completed_key=CASE WHEN metadata_recording_scans.last_error='identity_unavailable' THEN NULL ELSE metadata_recording_scans.completed_key END,
    next_attempt_at=clock_timestamp(),attempts=0,local_failures=0,last_error=NULL
   WHERE metadata_recording_scans.wanted_key<>EXCLUDED.wanted_key OR metadata_recording_scans.last_error='identity_unavailable' RETURNING 1`,
   [this.suffix(generation),generation,this.scope?.sourceId??null,this.scope?.artistIds??null]);
  // Retired/missing identities or disabled sources must not leave unclaimable
  // pending jobs forever. A returning identity reopens even an identical key.
  await this.db.query(`UPDATE metadata_recording_scans q SET completed_key=wanted_key,last_error='identity_unavailable',
    lease_owner=NULL,lease_until=NULL WHERE (lease_until IS NULL OR lease_until<=clock_timestamp())
    AND ($1::uuid IS NULL OR q.source_id=$1 AND q.remote_artist_id=ANY($2::text[]))
    AND q.last_error IS DISTINCT FROM 'identity_unavailable'
    AND NOT EXISTS(SELECT 1 FROM hirmos_recording_scan_inputs i WHERE i.source_id=q.source_id AND i.remote_artist_id=q.remote_artist_id)`,
   [this.scope?.sourceId??null,this.scope?.artistIds??null]);
  return r.rowCount??0;
 }
 private suffix(generation:string){return `${recordingCorrespondencePolicy}:listen-work-gid-v1:${this.selectionRevision}:${generation}`;}
 async runNext(_worker:string,signal?:AbortSignal):Promise<boolean>{
  signal?.throwIfAborted();
  const owner=randomUUID();
  const job=(await this.db.query<Scan>(`WITH candidate AS (
   SELECT q.source_id,q.remote_artist_id FROM metadata_recording_scans q JOIN hirmos_recording_scan_inputs i USING(source_id,remote_artist_id)
   WHERE q.completed_key IS DISTINCT FROM q.wanted_key AND q.next_attempt_at<=clock_timestamp()
    AND q.attempts<6 AND q.local_failures<20 AND (q.lease_until IS NULL OR q.lease_until<=clock_timestamp()) AND ${available}
    AND ($2::uuid IS NULL OR q.source_id=$2 AND q.remote_artist_id=ANY($3::text[]))
   ORDER BY q.next_attempt_at,q.source_id,q.remote_artist_id FOR UPDATE OF q SKIP LOCKED LIMIT 1
  ) UPDATE metadata_recording_scans q SET lease_owner=$1,lease_until=clock_timestamp()+interval '60 seconds',attempts=q.attempts+1
    FROM candidate c WHERE q.source_id=c.source_id AND q.remote_artist_id=c.remote_artist_id RETURNING q.*`,
   [owner,this.scope?.sourceId??null,this.scope?.artistIds??null])).rows[0];
  if(!job)return false;
  let work:RenewableWork|undefined;
  const started=Date.now();
  try{
   const p=await prepareArtist(this.db,job.source_id,job.remote_artist_id,this.selectionRevision);
   if(p.artistId!==job.remote_artist_id)throw new CatalogContextChanged();
   work=new RenewableWork(()=>this.renew(job),signal);
   const staged=await this.service.prepare(p,work.signal,work.progress);
   await work.finish();work=undefined;
   if(staged?.generation&&staged.generation!==job.generation)throw new MusicBrainzSqlError('generation-changed');
   await catalogTransaction(this.db,job.source_id,p.epoch,async tx=>{
    await this.assertCurrent(tx,job);
    await staged?.apply(tx,()=>this.renew(job,tx));
    await tx.query(`UPDATE metadata_recording_scans SET completed_key=$3,completed_at=clock_timestamp(),last_error=NULL,local_failures=0,
      listen_gid_exceptions=$4::jsonb,lease_owner=NULL,lease_until=NULL WHERE source_id=$1 AND remote_artist_id=$2`,
     [job.source_id,job.remote_artist_id,job.wanted_key,JSON.stringify(staged?.listenGidExceptions??{})]);
    // Reselect using normal caches when enabled. Discovery itself never needs LB.
    if(staged)await new EnrichmentJobs(transactionDatabase(tx)).requestReselection(job.source_id,job.remote_artist_id,'listenbrainz');
   },true);
   this.observe({provider:'musicbrainz-recordings',outcome:staged?'completed':'identity_pending',elapsedMs:Date.now()-started});
  }catch(error){
   await work?.stop();
   const changed=error instanceof CatalogContextChanged;
   const local=error instanceof LocalWorkError?{reason:error.reason,sqlState:error.sqlState}:databaseFailure(error);
   const reason=changed?'catalog_changed':local?'local_deferred':error instanceof MusicBrainzSqlError?error.code:signal?.aborted?'cancelled':'scan_failed';
   await this.db.query(`UPDATE metadata_recording_scans SET lease_owner=NULL,lease_until=NULL,
     last_error=$5,completed_key=CASE WHEN $5='identity-review' THEN wanted_key ELSE completed_key END,
     next_attempt_at=clock_timestamp()+least(3600,60*power(2,least(attempts,6))) * interval '1 second',
     local_failures=CASE WHEN $7 THEN local_failures+1 ELSE local_failures END,
     attempts=CASE WHEN $6 THEN greatest(0,attempts-1) ELSE attempts END
     WHERE source_id=$1 AND remote_artist_id=$2 AND lease_owner=$3 AND wanted_key=$4`,
    [job.source_id,job.remote_artist_id,owner,job.wanted_key,reason,changed||!!signal?.aborted||reason==='busy'||reason==='maintenance'||reason==='generation-changed'||!!local,!!local]);
   // If enqueue replaced the key during work, release only our obsolete lease.
   await this.db.query(`UPDATE metadata_recording_scans SET lease_owner=NULL,lease_until=NULL WHERE source_id=$1
    AND remote_artist_id=$2 AND lease_owner=$3 AND wanted_key<>$4`,[job.source_id,job.remote_artist_id,owner,job.wanted_key]);
   this.observe({provider:'musicbrainz-recordings',outcome:reason,...(local?{sqlState:local.sqlState}:{}),elapsedMs:Date.now()-started});
  }
  return true;
 }
 private async assertCurrent(tx:Tx,job:Scan){
  const r=await tx.query(`SELECT 1 FROM metadata_recording_scans q JOIN hirmos_recording_scan_inputs i USING(source_id,remote_artist_id)
   WHERE q.source_id=$1 AND q.remote_artist_id=$2 AND q.lease_owner=$3 AND q.lease_until>clock_timestamp()
    AND q.wanted_key=$4 AND i.input_key||':'||$5=$4 AND ${available} FOR UPDATE OF q`,
   [job.source_id,job.remote_artist_id,job.lease_owner,job.wanted_key,this.suffix(job.generation)]);
  if(!r.rowCount)throw new CatalogContextChanged();
 }
 private async renew(job:Scan,tx:Tx=this.db){
  const r=await tx.query(`UPDATE metadata_recording_scans SET lease_until=clock_timestamp()+interval '60 seconds'
   WHERE source_id=$1 AND remote_artist_id=$2 AND lease_owner=$3 AND wanted_key=$4 AND lease_until>clock_timestamp() RETURNING 1`,
   [job.source_id,job.remote_artist_id,job.lease_owner,job.wanted_key]);
  if(!r.rowCount)throw new CatalogContextChanged();
 }
}
