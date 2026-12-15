import {invalidResponseRecheck} from './invalid-response-recheck.js';
import {carryManualSelections} from './manual-identity.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Database } from '../../db/database.js';
import { assertArtistContext, metadataCapabilities, type ArtistContext, type MetadataCapability, type MetadataObservation,
  type MetadataValues, type Provenance } from './contracts.js';
import { selectBiography, type BiographySelection } from './biography-selection.js';
import { validateObservation } from './evidence-validation.js';
import { isBiographyLanguageAllowed } from './biography-policy.js';

type Tx = Pick<Database, 'query'>;
type Target = { sourceId: string; artistId: string };
export interface ProviderConfiguration {
  sourceId: string; provider: string; configurationRevision: string;
  capabilities: readonly MetadataCapability[]; fetchEnabled: boolean; allowedOrigins: readonly string[];
}
export interface ObservationTicket extends Target {
  provider: string; capability: MetadataCapability; contextKey: string; attemptId: string;
  targetRevision: string; providerRevision: string;
}
interface ProviderRow { revision: string; capabilities: MetadataCapability[]; fetch_enabled: boolean; allowed_origins: string[];
  blocked_reason: string | null; retry_at: Date | null }
interface TargetRow { revision: string; context: ArtistContext; identity_hash: string }
interface EvidenceRow {
  provider: string; positive: {value:MetadataValues[MetadataCapability];provenance:Provenance} | null; positive_identity_hash: string | null;
  last_outcome: string | null; last_success_at: Date | null; positive_expires_at: Date | null;
  last_attempt_at: Date | null; last_reason: string | null; next_attempt_at: Date | null;
}
interface SelectionRow { revision: string; identity_hash: string; selected: BiographySelection;
  previous: BiographySelection | null; previous_identity_hash: string | null; previous_until: Date | null; publication_paused: boolean }

/** Staging repository, used by the opt-in coordinator; not wired to public routes.
 * The coordinator synchronizes authoritative catalog/identity context.
 * All calls are server-owned; no request may supply context/configuration.
 */
export class EnrichmentRepository {
  public constructor(private readonly db: Database) {
    if (!db.transaction) throw new Error('Enrichment requires a transactional database');
  }

  public async noteDataGeneration(sourceId:string,provider:string,generation:string|null,implementationRevision?:string):Promise<void>{
    if(implementationRevision!==undefined&&(!implementationRevision||implementationRevision.length>200))throw Error('Invalid provider implementation revision');
    await this.transaction(async tx=>{
      const row=(await tx.query<{data_generation:string|null;data_ready:boolean|null;blocked_reason:string|null}>(`SELECT data_generation,data_ready,blocked_reason FROM metadata_enrichment_providers
        WHERE source_id=$1 AND provider=$2 AND fetch_enabled FOR UPDATE`,[sourceId,provider])).rows[0];if(!row)return;
      if(generation===null){await tx.query('UPDATE metadata_enrichment_providers SET data_ready=false WHERE source_id=$1 AND provider=$2',[sourceId,provider]);return;}
      if(generation.length>500)throw Error('Invalid data generation');
      await tx.query(`UPDATE metadata_enrichment_providers SET data_generation=$3,data_ready=true,implementation_revision=$4,
        revision=revision+CASE WHEN data_generation IS DISTINCT FROM $3 OR implementation_revision IS DISTINCT FROM $4 THEN 1 ELSE 0 END,
        blocked_reason=CASE WHEN blocked_reason='configuration' THEN NULL ELSE blocked_reason END,
        retry_at=CASE WHEN blocked_reason='configuration' THEN NULL ELSE retry_at END
        WHERE source_id=$1 AND provider=$2`,[sourceId,provider,generation,implementationRevision??null]);
      if(row.data_generation!==generation)await tx.query(`UPDATE background_jobs SET status='pending',
        available_at=clock_timestamp(),local_failures=0,last_error_code=NULL
        WHERE kind='metadata_enrichment' AND payload->>'sourceId'=$1 AND payload->>'provider'=$2
        AND status IN ('completed','failed') AND last_error_code IN ('local_deferred','local_retry_exhausted')
        AND NOT hirmos_metadata_paused($1::uuid,payload->>'remoteId',$2)`,[sourceId,provider]);
      if(row.data_ready===false||row.blocked_reason==='configuration'){
        await tx.query(`UPDATE metadata_enrichment_evidence SET next_attempt_at=clock_timestamp() WHERE source_id=$1 AND provider=$2
          AND last_outcome='failed' AND last_reason<>'authorization'`,[sourceId,provider]);
        await tx.query(`UPDATE background_jobs SET status='pending',available_at=clock_timestamp(),metadata_failures=0,local_failures=0,last_error_code=NULL
          WHERE kind='metadata_enrichment' AND payload->>'sourceId'=$1 AND payload->>'provider'=$2
          AND status IN ('completed','failed') AND last_error_code IN ('provider_retry_exhausted','provider_temporarily_unavailable','enrichment_failed','local_deferred','local_retry_exhausted')`,[sourceId,provider]);
      }
    });
  }

  public async configureProvider(config: ProviderConfiguration, expectedRevision: string | null): Promise<string | null> {
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(config.provider) || !config.configurationRevision || config.configurationRevision.length > 200
      || !config.capabilities.length || new Set(config.capabilities).size !== config.capabilities.length
      || config.capabilities.some(c => !metadataCapabilities.includes(c))
      || config.allowedOrigins.some(id=>!/^[a-z][a-z0-9-]{1,63}$/.test(id))) throw new Error('Invalid provider configuration');
    return this.transaction(async tx => {
      await lock(tx, ['provider',config.sourceId,config.provider]);
      const current = (await tx.query<ProviderRow>(`SELECT revision::text, capabilities, fetch_enabled, blocked_reason, retry_at
        FROM metadata_enrichment_providers WHERE source_id=$1 AND provider=$2 FOR UPDATE`,[config.sourceId,config.provider])).rows[0];
      if ((current?.revision ?? null) !== expectedRevision) return null;
      // Explicit reconfiguration advances the fence even if the credential label repeats.
      const row = await tx.query<{ revision: string }>(`INSERT INTO metadata_enrichment_providers
        (source_id,provider,configuration_revision,capabilities,fetch_enabled,allowed_origins) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (source_id,provider) DO UPDATE SET revision=metadata_enrichment_providers.revision+1,
          configuration_revision=EXCLUDED.configuration_revision,capabilities=EXCLUDED.capabilities,
          fetch_enabled=EXCLUDED.fetch_enabled,allowed_origins=EXCLUDED.allowed_origins,blocked_reason=NULL,retry_at=NULL RETURNING revision::text`,
      [config.sourceId,config.provider,config.configurationRevision,[...config.capabilities],config.fetchEnabled,[...new Set(config.allowedOrigins)]]);
      return row.rows[0]!.revision;
    });
  }

  public async synchronizeContext(context: ArtistContext, expectedRevision: string | null): Promise<string | null> {
    assertArtistContext(context);
    // Entry through an alias shares the same preferred target and does not churn revisions.
    const normalized = normalizeContext(context);
    return this.transaction(async tx => {
      await lock(tx, ['target',context.sourceId,context.preferredId]);
      const target = { sourceId:context.sourceId, artistId:context.preferredId };
      const current = await targetRow(tx,target);
      if ((current?.revision ?? null) !== expectedRevision) return null;
      // Chain changed identities to the observed revision. A -> B -> A must not
      // reactivate evidence/selections from the first A without a new observation.
      // Catalog dates/policy changes retain the current fence; compatible reviewed
      // extensions still carry forward exact values and success dates below.
      const identity=identityHash(normalized);
      const nextIdentityHash=!current?identity:identityHash(current.context)===identity?current.identity_hash
        :hash({identity,previous:current.identity_hash,revision:(BigInt(current.revision)+1n).toString()});
      // Per-artist language reviews remain audit history. Global policy now
      // applies equally to every artist; retired exceptions cannot override it.
      if (current && canonical(current.context) === canonical(normalized)) return current.revision;
      const row = await tx.query<{ revision: string }>(`INSERT INTO metadata_enrichment_targets
        (source_id,remote_artist_id,context,identity_hash) VALUES ($1,$2,$3,$4)
        ON CONFLICT (source_id,remote_artist_id) DO UPDATE SET revision=metadata_enrichment_targets.revision+1,
          context=EXCLUDED.context,identity_hash=EXCLUDED.identity_hash RETURNING revision::text`,
      [context.sourceId,context.preferredId,JSON.stringify(normalized),nextIdentityHash]);
      // Additional reviewed references do not contradict existing identity evidence.
      // Keep values and their original success dates; never relabel a replacement,
      // revocation, membership change or ambiguous identity as a compatible extension.
      if(current && current.identity_hash!==nextIdentityHash && compatibleIdentityExtension(current.context,normalized)){
        await tx.query(`UPDATE metadata_enrichment_evidence SET positive_identity_hash=$4
          WHERE source_id=$1 AND remote_artist_id=$2 AND positive_identity_hash=$3`,
        [context.sourceId,context.preferredId,current.identity_hash,nextIdentityHash]);
        await tx.query(`UPDATE metadata_enrichment_selections SET
          identity_hash=CASE WHEN identity_hash=$3 THEN $4 ELSE identity_hash END,
          previous_identity_hash=CASE WHEN previous_identity_hash=$3 THEN $4 ELSE previous_identity_hash END
          WHERE source_id=$1 AND remote_artist_id=$2 AND (identity_hash=$3 OR previous_identity_hash=$3)`,
        [context.sourceId,context.preferredId,current.identity_hash,nextIdentityHash]);
      }
      await carryManualSelections(tx,normalized,nextIdentityHash,current);
      return row.rows[0]!.revision;
    });
  }

  public async target(target: Target): Promise<{ revision: string; context: ArtistContext } | null> {
    const row = (await this.db.query<TargetRow>(`SELECT revision::text,context,identity_hash FROM metadata_enrichment_targets
      WHERE source_id=$1 AND remote_artist_id=$2`,values(target))).rows[0];
    return row ? { revision:row.revision,context:row.context } : null;
  }

  public async begin(target: Target, provider: string, capability: MetadataCapability, contextKey: string,
    expectedTargetRevision: string, budgetMs: number, force = false): Promise<
      { status: 'started'; ticket: ObservationTicket } | { status: 'superseded' | 'disabled' | 'unsupported' | 'blocked' | 'not_due' | 'pending' }> {
    if (!metadataCapabilities.includes(capability) || !/^[0-9a-f]{64}$/.test(contextKey)
      || !Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 120000) throw new Error('Invalid enrichment attempt');
    return this.transaction(async tx => {
      const p = await providerRow(tx,target.sourceId,provider);
      const t = await targetRow(tx,target);
      if (!t || t.revision !== expectedTargetRevision) return {status:'superseded'};
      if (!p) throw new Error('Provider is not configured for source');
      if (!p.fetch_enabled) return {status:'disabled'};
      if (!p.capabilities.includes(capability)) return {status:'unsupported'};
      if (p.blocked_reason && (!p.retry_at || p.retry_at.getTime() > Date.now())) return {status:'blocked'};
      const keys = [...values(target),provider,capability,contextKey];
      const old = (await tx.query<{pending:boolean; due:boolean}>(`SELECT
        attempt_id IS NOT NULL AND attempt_deadline>clock_timestamp()
          AND attempt_target_revision=$6::bigint AND attempt_provider_revision=$7::bigint AS pending,
        next_attempt_at IS NULL OR next_attempt_at<=clock_timestamp() OR last_outcome='pending'
          OR attempt_target_revision<>$6::bigint OR attempt_provider_revision<>$7::bigint AS due
        FROM metadata_enrichment_evidence WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3
          AND capability=$4 AND context_key=$5`,[...keys,t.revision,p.revision])).rows[0];
      if (old?.pending) return {status:'pending'};
      if (!force && old && !old.due) return {status:'not_due'};
      const attemptId = randomUUID();
      await tx.query(`INSERT INTO metadata_enrichment_evidence (source_id,remote_artist_id,provider,capability,context_key,
        attempt_id,attempt_target_revision,attempt_provider_revision,attempt_deadline,last_attempt_at,last_outcome,artist_input_revision)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+$9*interval '1 millisecond',clock_timestamp(),'pending',$10)
        ON CONFLICT (source_id,remote_artist_id,provider,capability,context_key) DO UPDATE SET
          attempt_id=EXCLUDED.attempt_id,attempt_target_revision=EXCLUDED.attempt_target_revision,
          attempt_provider_revision=EXCLUDED.attempt_provider_revision,attempt_deadline=EXCLUDED.attempt_deadline,
          last_attempt_at=EXCLUDED.last_attempt_at,last_outcome='pending',last_reason=NULL,artist_input_revision=EXCLUDED.artist_input_revision`,
      [...keys,attemptId,t.revision,p.revision,budgetMs,t.context.inputRevision??null]);
      return {status:'started',ticket:{...target,provider,capability,contextKey,attemptId,targetRevision:t.revision,providerRevision:p.revision}};
    });
  }

  /** Renew only a live attempt under the coordinator's catalog/job fence. */
  public async renew(ticket:ObservationTicket):Promise<boolean>{
    return Boolean((await this.db.query(`UPDATE metadata_enrichment_evidence e SET attempt_deadline=clock_timestamp()+interval '55 seconds'
      FROM metadata_enrichment_providers p,metadata_enrichment_targets t
      WHERE e.source_id=$1 AND e.remote_artist_id=$2 AND e.provider=$3 AND e.capability=$4 AND e.context_key=$5
      AND e.attempt_id=$6 AND e.attempt_deadline>clock_timestamp()
      AND p.source_id=e.source_id AND p.provider=e.provider AND p.fetch_enabled AND p.revision=$7
      AND t.source_id=e.source_id AND t.remote_artist_id=e.remote_artist_id AND t.revision=$8
      AND e.attempt_provider_revision=p.revision AND e.attempt_target_revision=t.revision RETURNING 1`,
      [ticket.sourceId,ticket.artistId,ticket.provider,ticket.capability,ticket.contextKey,ticket.attemptId,ticket.providerRevision,ticket.targetRevision])).rowCount);
  }

  public async complete(ticket: ObservationTicket, observation: MetadataObservation, positiveTtlHours: number,
    retryAtOverride?: number, identityRetryHours=168): Promise<'applied' | 'policy_blocked' | 'superseded'> {
    if (!Number.isSafeInteger(identityRetryHours)||identityRetryHours<1||identityRetryHours>8760)throw new Error('Invalid identity retry cadence');
    if (observation.capability !== ticket.capability || !Number.isSafeInteger(positiveTtlHours)
      || positiveTtlHours < 1 || positiveTtlHours > 8760) throw new Error('Invalid enrichment completion');
    validateObservation(observation,ticket.provider);
    if (retryAtOverride!==undefined && (!Number.isFinite(retryAtOverride) || retryAtOverride<0
      || retryAtOverride>8640000000000000 || observation.result.status!=='failed'
      || !['temporary','rate_limited'].includes(observation.result.reason))) throw new Error('Invalid enrichment retry');
    if (observation.result.status === 'found') assertSourceReferences(observation.result.value,ticket.sourceId);
    return this.transaction(async tx => {
      const p = await providerRow(tx,ticket.sourceId,ticket.provider);
      const t = await targetRow(tx,ticket);
      if (!p || !t || p.revision !== ticket.providerRevision || t.revision !== ticket.targetRevision || !p.fetch_enabled) return 'superseded';
      const keys = [...values(ticket),ticket.provider,ticket.capability,ticket.contextKey];
      const owned = (await tx.query<{invalid_recheck_used:boolean}>(`SELECT invalid_recheck_used FROM metadata_enrichment_evidence
        WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3 AND capability=$4 AND context_key=$5
          AND attempt_id=$6 AND attempt_target_revision=$7 AND attempt_provider_revision=$8
          AND attempt_deadline>clock_timestamp() FOR UPDATE`,[...keys,ticket.attemptId,t.revision,p.revision])).rows[0];
      if (!owned) return 'superseded';
      const result = observation.result;
      const policyBlocked = (result.status === 'found' || result.status === 'empty') && !eligible(result.provenance,p.allowed_origins);
      const positive = result.status === 'found' && !policyBlocked ? {value:result.value,provenance:result.provenance} : null;
      const diagnostic=result.status==='failed'?result.diagnostic:null;
      const recheck=result.status==='failed'&&result.reason==='invalid_response'?invalidResponseRecheck(ticket.provider,ticket.capability,result.status,diagnostic??undefined,owned.invalid_recheck_used):null;
      const retryAt = recheck!==null?new Date(recheck):result.status === 'failed' && (result.retryAt !== null || retryAtOverride!==undefined)
        ? new Date(Math.max(result.retryAt??0,retryAtOverride??0))
        :result.status==='unresolved'&&result.retryAt!==undefined?new Date(result.retryAt):null;
      const reason = policyBlocked ? 'persistence_policy' : 'reason' in result ? result.reason : null;
      // No rejected body/provenance is persisted. A failed attempt never touches success dates.
      const written = await tx.query(`UPDATE metadata_enrichment_evidence SET attempt_id=NULL,attempt_deadline=NULL,
        last_outcome=$6,last_reason=$7,last_diagnostic=$14,invalid_recheck_used=CASE WHEN $15 THEN true WHEN $6 IN ('found','empty') THEN false ELSE invalid_recheck_used END,next_attempt_at=CASE WHEN $4='identity' AND $7='placeholder' OR $7='identity_pending' THEN 'infinity'::timestamptz ELSE COALESCE($8::timestamptz,clock_timestamp()+$9*interval '1 hour') END,
        positive=COALESCE($10::jsonb,positive),positive_identity_hash=CASE WHEN $10::jsonb IS NULL THEN positive_identity_hash ELSE $11 END,
        last_success_at=CASE WHEN $10::jsonb IS NULL THEN last_success_at ELSE clock_timestamp() END,
        positive_expires_at=CASE WHEN $10::jsonb IS NULL THEN positive_expires_at ELSE clock_timestamp()+$12*interval '1 hour' END
        WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3 AND capability=$4 AND context_key=$5
          AND attempt_id=$13 AND attempt_deadline>clock_timestamp() RETURNING 1`,
      [...keys,policyBlocked?'policy_blocked':result.status,reason,retryAt,positive?positiveTtlHours:ticket.capability==='identity'&&result.status!=='failed'?identityRetryHours+Math.random()*6:ticket.capability==='popular'?24:result.status==='unresolved'&&['link_redirect','unsupported_image'].includes(result.reason)?720:12,
        positive?JSON.stringify(positive):null,t.identity_hash,positiveTtlHours,ticket.attemptId,diagnostic??null,recheck!==null]);
      if (!written.rowCount) return 'superseded';
      if (result.status === 'failed' && (['authorization','configuration'].includes(result.reason)
        || result.reason === 'rate_limited' && retryAt !== null)) {
        await tx.query(`UPDATE metadata_enrichment_providers SET blocked_reason=$3,retry_at=$4 WHERE source_id=$1 AND provider=$2`,
        [ticket.sourceId,ticket.provider,result.reason,['authorization','configuration'].includes(result.reason)?null:retryAt]);
      }
      return policyBlocked ? 'policy_blocked' : 'applied';
    });
  }

  public async evidence(target: Target, capability: MetadataCapability, contextKey: string): Promise<EvidenceRow[]> {
    return (await this.db.query<EvidenceRow>(`SELECT e.provider,e.positive,e.positive_identity_hash,e.last_outcome,e.last_success_at,
      e.positive_expires_at,e.last_attempt_at,e.last_reason,e.next_attempt_at FROM metadata_enrichment_evidence e
      JOIN metadata_enrichment_targets t USING(source_id,remote_artist_id)
      WHERE e.source_id=$1 AND e.remote_artist_id=$2 AND e.capability=$3 AND e.context_key=$4
      ORDER BY e.provider`,[...values(target),capability,contextKey])).rows;
  }

  public async providerConfiguration(sourceId: string, provider: string): Promise<{revision:string;capabilities:MetadataCapability[];allowedOrigins:string[];dataGeneration:string|null} | null> {
    const row=(await this.db.query<{revision:string;capabilities:MetadataCapability[];allowedOrigins:string[];dataGeneration:string|null}>(
      `SELECT revision::text,capabilities,allowed_origins AS "allowedOrigins",data_generation AS "dataGeneration" FROM metadata_enrichment_providers WHERE source_id=$1 AND provider=$2`,[sourceId,provider])).rows[0];
    return row??null;
  }

  /** Abort owns no negative evidence and does not renew the prior value. */
  public async abandon(ticket: ObservationTicket): Promise<void> {
    await this.db.query(`UPDATE metadata_enrichment_evidence SET attempt_id=NULL,attempt_deadline=NULL,
      next_attempt_at=clock_timestamp() WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3
      AND capability=$4 AND context_key=$5 AND attempt_id=$6`,
    [...values(ticket),ticket.provider,ticket.capability,ticket.contextKey,ticket.attemptId]);
  }

  public async publishBiography(target: Target, expectedTargetRevision: string, contextKey: string,
    providerOrder: readonly string[]): Promise<'published' | 'validated' | 'retained' | 'superseded'> {
    return this.transaction(async tx => {
      // Same lock order as completion: provider(s), then target. Configuration
      // cannot revoke eligibility halfway through this publication transaction.
      const policies = (await tx.query<{provider:string;allowed_origins:string[]}>(`SELECT provider,allowed_origins
        FROM metadata_enrichment_providers WHERE source_id=$1 ORDER BY provider FOR SHARE`,[target.sourceId])).rows;
      const t = await targetRow(tx,target);
      if (!t || t.revision !== expectedTargetRevision) return 'superseded';
      const current = await selectionRow(tx,target);
      if (current?.publication_paused && current.identity_hash === t.identity_hash) return 'retained';
      const candidates = (await tx.query<{positive:BiographySelection}>(`SELECT positive FROM metadata_enrichment_evidence
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='biography' AND context_key=$3
          AND positive_identity_hash=$4 AND positive IS NOT NULL ORDER BY provider`,[...values(target),contextKey,t.identity_hash])).rows.map(r=>r.positive)
        .filter(candidate=>eligible(candidate.provenance,policies.find(p=>p.provider===candidate.provenance.provider)?.allowed_origins ?? []));
      const retained = current?.identity_hash === t.identity_hash ? current.selected : null;
      const selected = selectBiography(candidates,retained,providerOrder);
      if (!selected || canonical(selected) === canonical(retained)) return 'retained';
      const unchanged = retained && selectionContent(selected) === selectionContent(retained);
      if (unchanged) {
        await tx.query(`UPDATE metadata_enrichment_selections SET selected=$3,revision=revision+1
          WHERE source_id=$1 AND remote_artist_id=$2 AND capability='biography'`,[...values(target),JSON.stringify(selected)]);
        return 'validated';
      }
      await tx.query(`INSERT INTO metadata_enrichment_selections (source_id,remote_artist_id,capability,identity_hash,selected)
        VALUES ($1,$2,'biography',$3,$4) ON CONFLICT (source_id,remote_artist_id,capability) DO UPDATE SET
          revision=metadata_enrichment_selections.revision+1,identity_hash=EXCLUDED.identity_hash,selected=EXCLUDED.selected,
          previous=metadata_enrichment_selections.selected,previous_identity_hash=metadata_enrichment_selections.identity_hash,
          previous_until=clock_timestamp()+interval '30 days',published_at=clock_timestamp(),publication_paused=false`,
      [...values(target),t.identity_hash,JSON.stringify(selected)]);
      return 'published';
    });
  }

  public async biography(target: Target): Promise<{revision:string; selected:BiographySelection} | null> {
    const row = (await this.db.query<SelectionRow>(`SELECT s.revision::text,s.selected FROM metadata_enrichment_selections s
      JOIN metadata_enrichment_targets t USING(source_id,remote_artist_id)
      WHERE s.source_id=$1 AND s.remote_artist_id=$2 AND s.capability='biography' AND s.identity_hash=t.identity_hash`,values(target))).rows[0];
    return row ? {revision:row.revision,selected:row.selected} : null;
  }

  /** Caller holds the target/catalog transaction. Never bypass an invalidated
   * published selection by falling back to the old catalog biography. */
  public async biographyView(target:Target) {
    const current=await this.biography(target);
    if(current)return isBiographyLanguageAllowed(current.selected.value.language)
      ? {kind:'selected' as const,...current.selected} : null;
    if((await this.db.query(`SELECT 1 FROM metadata_enrichment_selections
      WHERE source_id=$1 AND remote_artist_id=$2 AND capability='biography'`,values(target))).rowCount)return null;
    const legacy=await this.legacyBiography(target);
    return legacy && isBiographyLanguageAllowed(legacy.value.language)?{kind:'legacy' as const,...legacy}:null;
  }

  /** Read-through compatibility only: do not recertify or copy historical text. */
  public async legacyBiography(target: Target): Promise<{value:MetadataValues['biography'];
    provenance:Omit<Provenance,'observedAt'> & {observedAt:string|null}} | null> {
    const row = (await this.db.query<{biography:string|null;external_url:string|null;detail_fetched_at:Date|null}>(
      `SELECT biography,external_url,detail_fetched_at FROM catalog_artists
        WHERE source_id=$1 AND remote_artist_id=$2 AND missing_since IS NULL`,values(target))).rows[0];
    if (!row?.biography?.trim()) return null;
    // An unknown observation date must stay unknown; legacy evidence is not a new result.
    // Return it separately from provider observations rather than manufacturing freshness.
    return {value:{text:row.biography,language:null,url:safeUrl(row.external_url)},provenance:{
      provider:'legacy-opensubsonic',observedAt:row.detail_fetched_at?.toISOString() ?? null,
      origin:{certainty:'unknown',providers:[],evidence:['existing-catalog']},
      attribution:[{name:'OpenSubsonic',url:safeUrl(row.external_url),license:null}],persistence:'review_required'}};
  }

  public async restoreBiography(target: Target, expectedTargetRevision: string, expectedSelectionRevision: string): Promise<boolean> {
    return this.transaction(async tx => {
      const t = await targetRow(tx,target), s = await selectionRow(tx,target);
      if (!t || t.revision !== expectedTargetRevision || !s || s.revision !== expectedSelectionRevision
        || !s.previous || s.previous_identity_hash !== t.identity_hash || !s.previous_until || s.previous_until.getTime() <= Date.now()) return false;
      await tx.query(`UPDATE metadata_enrichment_selections SET selected=previous,identity_hash=previous_identity_hash,
        previous=selected,previous_identity_hash=identity_hash,previous_until=clock_timestamp()+interval '30 days',
        revision=revision+1,published_at=clock_timestamp(),publication_paused=true
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='biography'`,values(target));
      return true;
    });
  }

  /** Explicitly release a field-level rollback hold; never done by a refresh job. */
  public async resumeBiography(target: Target, expectedTargetRevision: string, expectedSelectionRevision: string): Promise<boolean> {
    return this.transaction(async tx=>{
      const t=await targetRow(tx,target), s=await selectionRow(tx,target);
      if (!t || t.revision!==expectedTargetRevision || !s || s.revision!==expectedSelectionRevision || s.identity_hash!==t.identity_hash) return false;
      await tx.query(`UPDATE metadata_enrichment_selections SET publication_paused=false,revision=revision+1
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='biography'`,values(target));
      return true;
    });
  }

  private transaction<T>(operation: (tx: Tx) => Promise<T>): Promise<T> { return this.db.transaction!(operation); }
}

export function enrichmentContextKey(languages: readonly string[], region: string): string {
  if (!languages.length || languages.some(v=>!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(v))
    || !/^[A-Z]{2}$/.test(region)) throw new Error('Invalid enrichment locale');
  return hash({languages:[...languages],region});
}
function values(target: Target) { return [target.sourceId,target.artistId]; }
async function providerRow(tx: Tx, source: string, provider: string): Promise<ProviderRow | undefined> {
  return (await tx.query<ProviderRow>(`SELECT revision::text,capabilities,fetch_enabled,allowed_origins,blocked_reason,retry_at
    FROM metadata_enrichment_providers WHERE source_id=$1 AND provider=$2 FOR UPDATE`,[source,provider])).rows[0];
}
async function targetRow(tx: Tx, target: Target): Promise<TargetRow | undefined> {
  return (await tx.query<TargetRow>(`SELECT revision::text,context,identity_hash FROM metadata_enrichment_targets
    WHERE source_id=$1 AND remote_artist_id=$2 FOR UPDATE`,values(target))).rows[0];
}
async function selectionRow(tx: Tx, target: Target): Promise<SelectionRow | undefined> {
  return (await tx.query<SelectionRow>(`SELECT revision::text,identity_hash,selected,previous,previous_identity_hash,previous_until,publication_paused
    FROM metadata_enrichment_selections WHERE source_id=$1 AND remote_artist_id=$2 AND capability='biography' FOR UPDATE`,values(target))).rows[0];
}
async function lock(tx: Tx, key: string[]) { await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(['metadata-enrichment',...key])]); }
function normalizeContext(c: ArtistContext): ArtistContext {
  return {sourceId:c.sourceId,requestedId:c.preferredId,preferredId:c.preferredId,memberIds:[...c.memberIds].sort(),
    name:c.name,aliases:[...new Set(c.aliases)].sort(),identityRevision:c.identityRevision,catalogRevision:c.catalogRevision,
    ...(c.inputRevision?{inputRevision:c.inputRevision}:{}),
    selectionRevision:c.selectionRevision,confirmedIdentities:c.confirmedIdentities.map(i=>({reference:{namespace:i.reference.namespace,kind:i.reference.kind,id:i.reference.id},
      identityRevision:i.identityRevision,evidenceIds:[...i.evidenceIds].sort(),...(i.authority?{authority:i.authority}:{})})).sort((a,b)=>canonical(a).localeCompare(canonical(b)))};
}
function identityHash(c: ArtistContext) {
  const {catalogRevision:_c,selectionRevision:_s,biographyLanguage:_b,inputRevision:_r,...identity}=c;
  // Proof revisions fence pending work, but do not turn the same artist into another.
  return hash({...identity,confirmedIdentities:c.confirmedIdentities.map(i=>({reference:i.reference,
    identityRevision:i.identityRevision})).sort((a,b)=>canonical(a).localeCompare(canonical(b)))});
}
function compatibleIdentityExtension(before:ArtistContext,after:ArtistContext):boolean {
  const base=(c:ArtistContext)=>{const {catalogRevision:_c,selectionRevision:_s,confirmedIdentities:_i,biographyLanguage:_b,inputRevision:_r,...rest}=c;return rest;};
  if(canonical(base(before))!==canonical(base(after)))return false;
  const keys=after.confirmedIdentities.map(i=>canonical([i.reference.namespace,i.reference.kind]));
  if(new Set(keys).size!==keys.length)return false;
  const refs=new Set(after.confirmedIdentities.map(i=>canonical([i.reference,i.identityRevision])));
  return before.confirmedIdentities.every(i=>refs.has(canonical([i.reference,i.identityRevision])));
}
function canonical(value: unknown): string {
  const normalize = (v: unknown): unknown => Array.isArray(v) ? v.map(normalize) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,item])=>[k,normalize(item)])) : v;
  return JSON.stringify(normalize(value));
}
function hash(value: unknown) { return createHash('sha256').update(canonical(value)).digest('hex'); }
function selectionContent(value: BiographySelection) { const {observedAt:_,...provenance} = value.provenance; return canonical({value:value.value,provenance}); }
function assertSourceReferences(value: unknown, sourceId: string): void {
  if (Array.isArray(value)) { value.forEach(v=>assertSourceReferences(v,sourceId)); return; }
  if (!value || typeof value !== 'object') return;
  if ('sourceId' in value && value.sourceId !== sourceId) throw new Error('Metadata reference belongs to another source');
  Object.values(value).forEach(v=>assertSourceReferences(v,sourceId));
}
function safeUrl(value: string | null): string | null {
  try { const u=new URL(value!); return ['https:','http:'].includes(u.protocol) && !u.username && !u.password ? u.href : null; }
  catch { return null; }
}
export function eligible(provenance: Provenance, allowedOrigins: readonly string[]): boolean {
  return provenance.persistence==='allowed' && provenance.origin.certainty!=='unknown' && provenance.origin.providers.length>0
    && provenance.origin.providers.every(id=>allowedOrigins.includes(id))
    && (provenance.origin.certainty!=='inferred' || provenance.origin.evidence.length>0);
}
