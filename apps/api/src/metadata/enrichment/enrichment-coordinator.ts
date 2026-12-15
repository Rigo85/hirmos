import {LocalWorkError,databaseFailure} from '../../integrations/local-work-error.js';
import type { Database } from '../../db/database.js';
import type { MetadataObservation, MetadataProvider } from './contracts.js';
import { MetadataProviderRegistry } from './provider-registry.js';
import { EnrichmentRepository, enrichmentContextKey, eligible, type ObservationTicket } from './enrichment-repository.js';
import { prepareArtist, catalogTransaction, transactionDatabase, CatalogContextChanged, type PreparedArtist } from './catalog-context.js';
import { EnrichmentJobs, assertEnrichmentLease, EnrichmentLeaseLost, type EnrichmentJob, type EnrichmentScope } from './enrichment-jobs.js';
import { PopularRepository, type PopularPublication } from './popular-repository.js';
import { RelatedRepository, type RelatedPublication } from './related-repository.js';
import { GenreRepository, type GenrePublication, type GenreRule } from './genre-repository.js';
import {ArtistImageRepository,type ArtistImageLoader,type StagedArtistImage,type ImagePublication} from './artist-image-repository.js';
import type {ObjectStore} from '../../cache/object-store.js';
import {InvalidCachedImageError} from '../../cache/image-validator.js';
import {MetadataRequestError} from './metadata-http.js';
import {MusicSourceHttpError} from '../../music-source/navidrome-adapter.js';
import {biographyLanguages} from './biography-policy.js';
import {identityCatalog,publishArtistIdentity,type IdentityPublication} from './artist-identity-publication.js';
import {identityInputHash,identityInputNotDue,saveIdentityInputFence} from './identity-input-fence.js';
import {identityPlaceholder} from './identity-catalog-policy.js';
import {ReviewReports} from './review-reports.js';
import {RenewableWork} from './renewable-work.js';
import {ArtistUnions} from './artist-unions.js';
import {MetadataEvidenceValidationError} from './evidence-validation.js';
import type {RecordingCorrespondences} from './recording-correspondence-service.js';

interface Policy { normalizedArtistUnions?:boolean; identityRetryHours?:number; revision:string; providerOrder:readonly string[]; identityProviders?:readonly string[]; popularProviderOrder?:readonly string[]; relatedProviderOrder?:readonly string[]; genreRules?:readonly GenreRule[]; imageProviderOrder?:readonly string[] }
interface JobOutcome { sqlState?:string|null; outcome:string; observations?:number; identity?:IdentityPublication; popular?:PopularPublication; related?:RelatedPublication; genres?:GenrePublication; image?:ImagePublication; validation?:{capability:string;fields:readonly string[]} }
interface EnrichmentEvent extends JobOutcome { provider:string; elapsedMs:number; artistId:string; artistName:string|null; jobId:string; attempt:number; sourceId:string }

/** Server-only entry point. Provider factories and policy are injected after source
 * authorization; no client can supply URLs, identity decisions or capabilities.
 * No timer/automatic startup here; host scheduling remains explicitly opt-in.
 */
export class EnrichmentCoordinator {
  private readonly key=enrichmentContextKey(biographyLanguages,'US');
  public constructor(private readonly db: Database,
    private readonly providerFor: (sourceId:string,provider:string)=>Promise<MetadataProvider>,
    private readonly policy: Policy,
    private readonly observe: (event:EnrichmentEvent)=>void = ()=>{},
    private readonly images?:{store:ObjectStore;load:ArtistImageLoader}, private readonly scope?:EnrichmentScope,
    private readonly recordings?:RecordingCorrespondences) {
    if(policy.identityRetryHours!==undefined&&(!Number.isSafeInteger(policy.identityRetryHours)||policy.identityRetryHours<1||policy.identityRetryHours>8760))throw Error('Invalid identity retry cadence');
    if(policy.imageProviderOrder?.length&&!images)throw Error('Image publication requires an object store and bounded loader');
  }

  public async enqueue(sourceId:string, requestedId:string, provider:string): Promise<void> {
    if(this.scope&&(this.scope.sourceId!==sourceId||!this.scope.artistIds.includes(requestedId)))return;
    if(this.policy.normalizedArtistUnions)await new ArtistUnions(this.db).reconcile(sourceId,this.scope?.artistIds);
    const prepared=await prepareArtist(this.db,sourceId,requestedId,this.policy.revision);
    await new EnrichmentJobs(this.db,this.scope).enqueue(sourceId,prepared.artistId,provider);
    await new ReviewReports(this.db).enroll(sourceId);
  }

  public async enqueueDue(providers?:readonly string[]):Promise<number> {
    // One readiness probe per provider, not one per artist. Semantic decisions
    // remain parked until data/input changes; recovery only wakes technical failures.
    const rows=(await this.db.query<{source_id:string;provider:string}>(`SELECT p.source_id,p.provider FROM metadata_enrichment_providers p
      JOIN music_sources s ON s.id=p.source_id AND s.enabled
      WHERE p.fetch_enabled AND ($1::text[] IS NULL OR p.provider=ANY($1::text[]))
      AND ($2::uuid IS NULL OR p.source_id=$2) ORDER BY p.source_id,p.provider`,[providers??null,this.scope?.sourceId??null])).rows;
    const generations=new Map<string,string|null>();
    if(this.policy.normalizedArtistUnions)for(const source of [...new Set(rows.map(r=>r.source_id))])
      await new ArtistUnions(this.db).reconcile(source,this.scope?.artistIds);
    for(const row of rows){const provider=await this.providerFor(row.source_id,row.provider);if(!provider.generation)continue;
      if(!generations.has(provider.id)){try{generations.set(provider.id,await provider.generation());}catch{generations.set(provider.id,null);}}
      await new EnrichmentRepository(this.db).noteDataGeneration(row.source_id,row.provider,generations.get(provider.id)!,provider.implementationRevision);
    }
    const count=await new EnrichmentJobs(this.db,this.scope).enqueueDue(this.policy.revision,this.key,providers);
    await new ReviewReports(this.db).enroll(this.scope?.sourceId);
    await new ReviewReports(this.db).closeReady();
    return count;
  }

  public async popular(sourceId:string, requestedId:string) {
    const prepared=await prepareArtist(this.db,sourceId,requestedId,this.policy.revision);
    return new PopularRepository(this.db).read(prepared);
  }

  public async related(sourceId:string, requestedId:string) {
    return new RelatedRepository(this.db).read(await prepareArtist(this.db,sourceId,requestedId,this.policy.revision));
  }

  public async genres(sourceId:string, requestedId:string) {
    return new GenreRepository(this.db).read(await prepareArtist(this.db,sourceId,requestedId,this.policy.revision));
  }

  public async image(sourceId:string,requestedId:string){
    if(!this.images)return null;
    return new ArtistImageRepository(this.db,this.images.store).read(await prepareArtist(this.db,sourceId,requestedId,this.policy.revision));
  }

  public async biography(sourceId:string, requestedId:string) {
    const prepared=await prepareArtist(this.db,sourceId,requestedId,this.policy.revision);
    return catalogTransaction(this.db,sourceId,prepared.epoch,async tx=>{
      const repo=new EnrichmentRepository(transactionDatabase(tx));
      return repo.biographyView(prepared);
    });
  }

  public async runNext(worker:string, signal?:AbortSignal,providers?:readonly string[]): Promise<boolean> {
    signal?.throwIfAborted();
    const jobs=new EnrichmentJobs(this.db,this.scope), job=await jobs.claim(worker,60000,providers);
    if (!job) {await new ReviewReports(this.db).closeReady();return false;}
    const started=Date.now();
    let artistName:string|null=null,closed=false;
    const report=(result:JobOutcome)=>{
      if(result.outcome!=='started')closed=true;
      this.emit({...result,provider:job.provider,artistId:job.artistId,artistName,sourceId:job.sourceId,
        jobId:job.id,attempt:job.attempts,elapsedMs:Date.now()-started});
    };
    let prepared:PreparedArtist|null=null;
    let tickets:ObservationTicket[]=[];
    let renewable:RenewableWork|undefined;
    try {
      try {
        prepared=await prepareArtist(this.db,job.sourceId,job.artistId,this.policy.revision);
        if(prepared.artistId===job.artistId)artistName=prepared.context.name;
      } finally {report({outcome:'started'});}
      if(prepared.artistId!==job.artistId)throw new CatalogContextChanged();
      const configuration=await new EnrichmentRepository(this.db).providerConfiguration(job.sourceId,job.provider);
      if (!configuration) throw new CatalogContextChanged();
      if(this.recordings&&configuration.capabilities.includes('popular')&&this.policy.popularProviderOrder?.includes(job.provider)){
        renewable=new RenewableWork(()=>this.owned(prepared!,job,async tx=>new EnrichmentJobs(transactionDatabase(tx)).renew(job)),signal);
        const staged=await this.recordings.prepare(prepared,renewable.signal,renewable.progress);
        await renewable.finish();renewable=undefined;
        if(staged){await this.owned(prepared,job,tx=>staged.apply(tx,()=>new EnrichmentJobs(transactionDatabase(tx)).renew(job)),false,true);
          prepared=await prepareArtist(this.db,job.sourceId,job.artistId,this.policy.revision);}
      }
      if(job.reselectRequest&&!job.refreshRequest&&job.failures===0&&configuration.capabilities.includes('popular')
        &&this.policy.popularProviderOrder?.includes(job.provider)){
        const popular=await this.owned(prepared,job,async tx=>{
          const local=transactionDatabase(tx);
          const result=await new PopularRepository(local).reselectCached(prepared!,this.key,this.policy.popularProviderOrder!);
          // A newer marker remains pending; provider deadlines and backoff are
          // not renewed by this local publication. Due fetching uses its sweep.
          if(result!=='retained')await new EnrichmentJobs(local).finish(job,null,null);
          return result;
        },true);
        if(popular!=='retained'){
          report({outcome:'reselected',popular});
          return true;
        }
        // No reusable publication (e.g. a changed artist identity): preserve the
        // normal provider work. begin() still decides whether fetching is due.
      }
      const identityEnabled=this.policy.identityProviders?.includes(job.provider)===true&&configuration.capabilities.includes('identity');
      const provider=await this.providerFor(job.sourceId,job.provider);
      const localSql=provider.execution==='local-sql';
      const onChange=identityEnabled&&provider.identitySchedule==='on-change';
      const catalog=identityEnabled?await identityCatalog(this.db,prepared):undefined;
      const networkBudget=provider.requestBudgetMs??(identityEnabled?45000:configuration.capabilities.includes('image')?30000:8000);
      if(!Number.isSafeInteger(networkBudget)||networkBudget<1||networkBudget>45000)throw Error('Invalid metadata provider budget');
      const deadlineAt=localSql?Infinity:Math.min(Date.now()+networkBudget,job.deadlineAt-2500);
      const workSignal=AbortSignal.any([...(signal?[signal]:[]),...(localSql?[]:[AbortSignal.timeout(Math.max(1,deadlineAt-Date.now()))])]);
      let hasPending=false;
      tickets=await this.owned(prepared,job,async tx=>{
        if(identityEnabled)await new ReviewReports(transactionDatabase(tx)).enrollJob(job);
        const repo=new EnrichmentRepository(transactionDatabase(tx)), result:ObservationTicket[]=[];
        for (const capability of configuration.capabilities) {
          if(capability==='identity'&&identityEnabled&&!job.refreshRequest&&await identityInputNotDue(tx,prepared!,job.provider,configuration.revision,this.key,identityInputHash(prepared!.context,catalog)))continue;
          const attempt=await repo.begin(prepared!,job.provider,capability,this.key,prepared!.revision,localSql?55000:Math.max(1,deadlineAt+2000-Date.now()),
            capability==='identity'&&identityEnabled||capability==='popular'&&job.refreshRequest!==null);
          if (attempt.status==='started') {
            if (attempt.ticket.providerRevision!==configuration.revision) throw new CatalogContextChanged();
            result.push(attempt.ticket);
          }
          if (attempt.status==='pending') hasPending=true;
          if (attempt.status==='superseded') throw new CatalogContextChanged();
        }
        return result;
      });
      if (!tickets.length) {
        if(!hasPending)await this.owned(prepared,job,async tx=>{
          await new ReviewReports(transactionDatabase(tx)).reuse(job);
          // Recording discovery can finish after a ranking was fetched. Reselect
          // its valid evidence without another HTTP request or renewed timestamps.
          if(configuration.capabilities.includes('popular')&&this.policy.popularProviderOrder?.includes(job.provider))
            await new PopularRepository(transactionDatabase(tx)).reselectCached(prepared!,this.key,this.policy.popularProviderOrder);
        });
        await jobs.finish(job,hasPending?Date.now()+15000:null,hasPending?'pending_attempt':null);
        await new ReviewReports(this.db).closeReady();
        report({outcome:hasPending?'deferred':'not_due'});
        return true;
      }
      if(localSql)renewable=new RenewableWork(()=>this.owned(prepared!,job,async tx=>{
        const db=transactionDatabase(tx);
        for(const ticket of tickets)if(!await new EnrichmentRepository(db).renew(ticket))throw new CatalogContextChanged();
        await new EnrichmentJobs(db).renew(job);
      }),signal);
      // A fresh registry avoids independent in-memory auth/retry state; PostgreSQL
      // is authoritative for suspension and configuration across runs/processes.
      const registry=new MetadataProviderRegistry();
      if (provider.id!==job.provider) throw new Error('Configured metadata provider does not match factory');
      registry.register(provider);
      signal?.throwIfAborted();
      const observations=[...await registry.observe(job.provider,{artist:prepared.context,capabilities:tickets.map(t=>t.capability),
        ...(catalog?{identityCatalog:catalog}:{}),languages:biographyLanguages,
        region:'US',providerRevision:configuration.revision,dataGeneration:configuration.dataGeneration,deadlineAt,
        signal:renewable?.signal??signal,onProgress:renewable?.progress})];
      await renewable?.finish();
      signal?.throwIfAborted();
      let stagedImage:StagedArtistImage|undefined;
      const imageIndex=observations.findIndex(o=>o.capability==='image'),imageObservation=observations[imageIndex];
      if(this.images&&this.policy.imageProviderOrder?.includes(job.provider)&&imageObservation?.capability==='image'
        &&imageObservation.result.status==='found'&&eligible(imageObservation.result.provenance,configuration.allowedOrigins)){
        try{stagedImage=await new ArtistImageRepository(this.db,this.images.store).stage(prepared,imageObservation,this.images.load,workSignal);
          observations[imageIndex]=stagedImage.observation;}
        catch(error){
          signal?.throwIfAborted();if(error instanceof CatalogContextChanged)throw error;
          const reason=error instanceof InvalidCachedImageError?'invalid_response':error instanceof MetadataRequestError?error.reason
            :error instanceof MusicSourceHttpError?(error.status===401||error.status===403?'authorization'
              :error.status===429?'rate_limited':[408,425].includes(error.status)||error.status>=500?'temporary':'permanent'):'temporary';
          observations[imageIndex]={capability:'image',result:{status:'failed',reason,
            retryAt:error instanceof MetadataRequestError?error.retryAt:error instanceof MusicSourceHttpError&&error.retryAfterMs?Date.now()+error.retryAfterMs:null}};
        }
      }
      const retry=retryDecision(observations,job.failures);
      let popular:PopularPublication|undefined;
      let related:RelatedPublication|undefined;
      let genres:GenrePublication|undefined;
      let image:ImagePublication|undefined;
      let identity:IdentityPublication|undefined;
      await this.owned(prepared,job,async tx=>{
        // Complete locks one provider then the target; publishing may inspect all
        // providers. Take that complete set first to avoid A-target/B-provider cycles.
        await tx.query(`SELECT provider FROM metadata_enrichment_providers
          WHERE source_id=$1 ORDER BY provider FOR UPDATE`,[job.sourceId]);
        const repo=new EnrichmentRepository(transactionDatabase(tx));
        for (const ticket of tickets) {
          const observation=observations.find(o=>o.capability===ticket.capability);
          if (!observation) throw new Error('Incomplete metadata observation set');
          const result=await repo.complete(ticket,observation,ticket.capability==='popular'?168:720,
            observation.result.status==='failed' && ['temporary','rate_limited'].includes(observation.result.reason)?retry.at??undefined:undefined,this.policy.identityRetryHours);
          if (result==='superseded') throw new CatalogContextChanged();
          if(onChange&&observation.capability==='identity'&&(observation.result.status!=='failed'||retry.code==='provider_retry_exhausted'
            ||['permanent','configuration','authorization','invalid_response'].includes(observation.result.reason)))
            await tx.query(`UPDATE metadata_enrichment_evidence SET next_attempt_at='infinity'::timestamptz WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3 AND capability='identity' AND context_key=$4`,
              [ticket.sourceId,ticket.artistId,ticket.provider,ticket.contextKey]);
        }
        await repo.publishBiography(prepared!,prepared!.revision,this.key,this.policy.providerOrder);
        if (this.policy.popularProviderOrder?.length && tickets.some(t=>t.capability==='popular')) {
          popular=await new PopularRepository(transactionDatabase(tx)).publish(prepared!,this.key,this.policy.popularProviderOrder);
        }
        if (this.policy.relatedProviderOrder?.length && tickets.some(t=>t.capability==='related')) {
          related=await new RelatedRepository(transactionDatabase(tx)).publish(prepared!,this.key,this.policy.relatedProviderOrder);
        }
        if (this.policy.genreRules!==undefined && tickets.some(t=>t.capability==='genres')) {
          genres=await new GenreRepository(transactionDatabase(tx)).publish(prepared!,this.key,this.policy.genreRules);
        }
        if(stagedImage&&this.images&&this.policy.imageProviderOrder?.length){
          image=await new ArtistImageRepository(transactionDatabase(tx),this.images.store).publish(prepared!,this.key,stagedImage,this.policy.imageProviderOrder);
        }
        const identityObservation=observations.find(o=>o.capability==='identity');
        if(identityEnabled&&identityObservation&&(
          ((identityObservation.result.status==='found'||identityObservation.result.status==='empty')
            &&eligible(identityObservation.result.provenance,configuration.allowedOrigins))
          ||(identityObservation.result.status==='unresolved'&&identityObservation.result.reason==='placeholder'&&identityPlaceholder(prepared!.context.name)))){
          identity=await publishArtistIdentity(transactionDatabase(tx),prepared!,identityObservation.result.status==='found'?identityObservation.result.value:[],identityObservation.result.status!=='found');
          // Auditable unresolved reasons accompany the retained factual evidence.
          // A new identity changes the target fence: acknowledge only this ticket
          // under that new revision, without renewing other capabilities.
          const current=await prepareArtist(transactionDatabase(tx),prepared!.sourceId,prepared!.artistId,this.policy.revision);
          await tx.query(`UPDATE metadata_enrichment_evidence SET last_reason=$4,attempt_target_revision=$5,
            last_outcome=CASE WHEN $7 THEN 'unresolved' ELSE last_outcome END,
            next_attempt_at=CASE WHEN $9 THEN 'infinity'::timestamptz WHEN $7 THEN clock_timestamp()+$8*interval '1 hour'+random()*interval '6 hours' ELSE next_attempt_at END
            WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3 AND capability='identity' AND context_key=$6`,
            [prepared!.sourceId,prepared!.artistId,job.provider,identity.reason,current.revision,this.key,identity.status==='pending',this.policy.identityRetryHours??168,onChange||identityObservation.result.status==='unresolved'&&identityObservation.result.reason==='placeholder']);
          if(identity.status!=='pending'){
            // A changed snapshot can leave the same MBID and target revision.
            // Wake only dependent waits (including old pre-fix failure records).
            await tx.query(`UPDATE metadata_enrichment_evidence SET next_attempt_at=clock_timestamp()
              WHERE source_id=$1 AND remote_artist_id=$2 AND capability='genres'
              AND (last_reason IN ('identity_pending','identity_required') OR last_outcome='failed')`,[prepared!.sourceId,prepared!.artistId]);
            const nextProviders=(await tx.query<{provider:string}>(`SELECT provider FROM metadata_enrichment_providers
              WHERE source_id=$1 AND fetch_enabled AND NOT ('identity'=ANY(capabilities))`,[prepared!.sourceId])).rows;
            for(const next of nextProviders)await new EnrichmentJobs(transactionDatabase(tx),this.scope).enqueue(prepared!.sourceId,prepared!.artistId,next.provider);
          }
        }
        if(identityEnabled){
          const current=await prepareArtist(transactionDatabase(tx),prepared!.sourceId,prepared!.artistId,this.policy.revision);
          for(const ticket of tickets.filter(t=>t.capability==='identity'))await saveIdentityInputFence(tx,ticket,identityInputHash(current.context,catalog));
          if(identityObservation)await new ReviewReports(transactionDatabase(tx)).record(current,job,catalog??[],identityObservation,identity,retry.at===null);
        }
        await assertEnrichmentLease(tx,job);
        await new EnrichmentJobs(transactionDatabase(tx)).finish(job,retry.at,retry.code);
      },true,identityEnabled);
      report({outcome:retry.at===null?'completed':'deferred',observations:observations.length,
        ...(identity?{identity}:{}),...(popular?{popular}:{}),...(related?{related}:{}),...(genres?{genres}:{}),...(image?{image}:{})});
    } catch (error) {
      await renewable?.stop();
      // Never let cancellation, a stale scope or a lost job commit partial results.
      if (prepared) await this.owned(prepared,job,async tx=>{
        const repo=new EnrichmentRepository(transactionDatabase(tx));
        for(const ticket of tickets) await repo.abandon(ticket);
      }).catch(()=>{});
      const local=error instanceof LocalWorkError?{reason:error.reason,sqlState:error.sqlState}:databaseFailure(error);
      let code=signal?.aborted?'cancelled':error instanceof CatalogContextChanged?'context_changed'
        :error instanceof EnrichmentLeaseLost?'lease_lost':local?'local_deferred':'enrichment_failed';
      const exhausted=code==='enrichment_failed'&&job.failures>=4;
      if(exhausted)code='provider_retry_exhausted';
      const localExhausted=!!local&&(job.localFailures??0)>=19;
      if(localExhausted)code='local_retry_exhausted';
      if(exhausted&&prepared&&this.policy.identityProviders?.includes(job.provider))await this.owned(prepared,job,async tx=>{
        await tx.query(`UPDATE metadata_enrichment_evidence SET next_attempt_at='infinity'::timestamptz
          WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3 AND capability='identity'`,[job.sourceId,job.artistId,job.provider]);
        await new ReviewReports(transactionDatabase(tx)).record(prepared!,job,await identityCatalog(transactionDatabase(tx),prepared!),
          {capability:'identity',result:{status:'failed',reason:'invalid_response',retryAt:null}},undefined,true);
      }).catch(()=>{});
      if (!(error instanceof EnrichmentLeaseLost)) await jobs.finish(job,exhausted||localExhausted?null:Math.max(error instanceof LocalWorkError?error.retryAt??0:0,Date.now()+60000*2**Math.min(local?(job.localFailures??0):job.failures,4)),code).catch(e=>{
        if (!(e instanceof EnrichmentLeaseLost)) throw e;
      });
      report({outcome:code,...(local?{sqlState:local.sqlState}:{}),
        ...(error instanceof MetadataEvidenceValidationError?{validation:{capability:error.capability,fields:error.fields}}:{})});
    } finally {
      if(!closed)report({outcome:'enrichment_failed'});
      await renewable?.stop();
    }
    await new ReviewReports(this.db).closeReady();
    return true;
  }

  private emit(event:EnrichmentEvent):void { try { this.observe(event); } catch { /* telemetry cannot undo durable work */ } }

  private owned<T>(prepared:PreparedArtist,job:EnrichmentJob,operation:(tx:Pick<Database,'query'>)=>Promise<T>,finishes=false,exclusive=false):Promise<T> {
    return catalogTransaction(this.db,prepared.sourceId,prepared.epoch,async tx=>{
      await assertEnrichmentLease(tx,job);
      const result=await operation(tx);
      if (!finishes) await assertEnrichmentLease(tx,job);
      return result;
    },exclusive);
  }
}

export function retryDecision(observations:readonly MetadataObservation[],failures:number):{at:number|null;code:string|null} {
  const recoverable=observations.flatMap(o=>o.result.status==='failed'
    && ['temporary','rate_limited'].includes(o.result.reason)?[o.result]:[]);
  if (!recoverable.length){
    const continuation=observations.flatMap(o=>o.result.status==='unresolved'&&o.result.retryAt!==undefined?[o.result.retryAt]:[]);
    return continuation.length?{at:Math.max(Date.now()+1000,...continuation),code:'search_continuation'}:{at:null,code:null};
  }
  if(failures>=4)return {at:null,code:'provider_retry_exhausted'};
  const base=Math.min(6*3600000,60000*2**Math.min(8,Math.max(0,failures)));
  return {at:Math.max(Date.now()+base+Math.round(Math.random()*base*0.25),...recoverable.map(r=>r.retryAt??0)),code:'provider_temporarily_unavailable'};
}
