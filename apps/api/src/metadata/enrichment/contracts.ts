/** Backend-only evidence. None of these types grants publication or authorization. */
export const metadataCapabilities = [
  'identity', 'biography', 'image', 'genres', 'related', 'popular',
] as const;
export type MetadataCapability = typeof metadataCapabilities[number];

export interface ExternalReference {
  namespace: string;
  kind: 'artist' | 'recording';
  id: string;
}
/** Reviewed song identity, independent of the ranking provider. Never inferred
 * from a title or accepted directly from a provider observation. */
export interface SongReference {
  namespace: string;
  kind: 'work';
  id: string;
}
export interface LocalReference {
  sourceId: string;
  kind: 'artist' | 'track';
  id: string;
}
export interface ArtistContext {
  sourceId: string;
  requestedId: string;
  preferredId: string;
  memberIds: readonly string[];
  name: string;
  aliases: readonly string[];
  /** Changes to membership/preference invalidate every external association. */
  identityRevision: string;
  catalogRevision: string;
  /** Only this artist/union's relevant inputs; unrelated source epochs do not requeue it. */
  inputRevision?:string;
  selectionRevision: string;
  /** Retired context field, retained for reading old identity hashes only. */
  biographyLanguage?: {language:'en';reviewId:string};
  confirmedIdentities: readonly {
    reference: ExternalReference;
    identityRevision: string;
    evidenceIds: readonly string[];
    authority?:'manual'|'automatic';
  }[];
}
export interface EnrichmentRequest {
  /** Constructed after authorization, never accepted from a client. */
  artist: ArtistContext;
  /** Full local union for disambiguation; no minimum song count. Never approves recordings. */
  identityCatalog?: readonly IdentityLocalTrack[];
  capabilities: readonly MetadataCapability[];
  languages: readonly string[];
  region: string;
  providerRevision: string;
  dataGeneration?:string|null;
  deadlineAt: number;
  /** SQL evaluation progress; no provider controls the durable lease itself. */
  onProgress?: () => void;
  signal?: AbortSignal;
}
export interface IdentityLocalTrack { id:string; title:string; album:string; durationMs:number|null; trackNumber?:number|null; discNumber?:number|null; releaseYear?:number|null; albumArtist?:string|null; albumTrackCount?:number|null }
export interface IdentityCatalogMatch {
  localTrackId:string; recordingId:string; title:string; description:string|null; durationMs:number|null;
  release?:{id:string;title:string;date:string|null;position:number;medium:number;mediumCount:number;trackCount:number;artistNames:string[]};
}
export interface IdentityCandidate {
  reference:ExternalReference; name:string; aliases:readonly string[];
  /** Explicit song credits discover a candidate; they are not global aliases. */
  discovery?:readonly {kind:'credit';creditedAs:string;localTrackId:string;recordingId:string;trackId?:string;releaseId?:string;creditPosition?:number;creditId?:number;trackPosition?:number;mediumPosition?:number}[];
  /** Diagnostic hints only. Never consumed by identity resolution. */
  diagnosticSuggestions?:readonly {localTrackId:string;recordingId:string;title:string;description:string|null;durationMs:number|null;sharedWords:string[]}[];
  relations?:{generation:string;links:readonly {artistId:string;type:string;url:string;ended:boolean}[]};
  aliasDetails?:readonly {name:string;type:string|null;locale:string|null;primary:boolean|null}[];
  attributes?:{type:string|null;country:string|null;description:string|null;begin:string|null;end:string|null};
  /** Relevance within ONE query, never a probability or a cross-provider score. */
  ranking?:{strategy:string;queryKey:string;position:number;score:number|null;total:number;
    seen:number;complete:boolean;boundaryScore:number|null};
  corroboration?: {
    comparisonComplete:boolean;
    catalog?:{checkedTrackIds:string[];matches:IdentityCatalogMatch[];exhausted:boolean};
    recordings:readonly {reference:ExternalReference;title:string;durationMs:number|null;
      artistReferences:readonly ExternalReference[];albums:readonly string[]}[];
    /** A complete release lookup, not snippets from a ranked search. */
    releases?:readonly {namespace:string;id:string;title:string;complete:boolean;mediumCount:number;
      tracks:readonly {reference:ExternalReference;title:string;durationMs:number|null;
        artistReferences:readonly ExternalReference[];albums:readonly string[];position:number;medium:number}[]}[];
    documents:readonly {url:string;sha256:string}[];
    /** Reciprocal identifiers verified by the adapter, never a name-only link. */
    reciprocalReferences:readonly ExternalReference[];
  };
}
export interface Provenance {
  provider: string;
  observedAt: string;
  origin: {
    certainty: 'declared' | 'inferred' | 'unknown';
    providers: readonly string[];
    evidence: readonly string[];
  };
  attribution: readonly { name: string; url: string | null; license: string | null }[];
  /** Operational provider policy, not a license classifier. Optional attribution
   * (including unfamiliar/missing licenses) must not determine this state. */
  persistence: 'allowed' | 'review_required' | 'disallowed';
}
export interface RecordingCandidate {
  reference: { kind: 'local'; value: LocalReference } | { kind: 'external'; value: ExternalReference };
  title: string;
  durationMs: number | null;
  album: string | null;
  credits: readonly { name: string | null; reference: ExternalReference | LocalReference | null }[];
  /** A plain title can hide live performance details. Never infer studio here. */
  version: { status: 'unverified' | 'documented'; description: string | null };
}
export interface PopularRanking {
  /** Provider-specific normalization audit. Positions/counts are observed, never summed. */
  normalization?: { policy: string; repeatedReferences: readonly {
    reference: ExternalReference; keptPosition: number;
    observations: readonly { position: number; value: number; listeners: number | null }[];
  }[] };
  context: {
    metric: string;
    unit: string | null;
    population: string | null;
    period: string | null;
    region: string | null;
    limit: number | null;
    hasMore: boolean | null;
  };
  entries: readonly { position: number; value: number | null; recording: RecordingCandidate;
    issues: readonly ('repeated_reference' | 'artist_credit_unconfirmed')[] }[];
}
export interface MetadataValues {
  identity: readonly IdentityCandidate[];
  biography: { text: string; language: string | null; url: string | null;
    translation?:import('./biography-translation.js').BiographyTranslationInfo };
  image: { locator: ImageLocator; alternatives?:readonly {locator:ImageLocator;provenance:Provenance}[] };
  genres: readonly { name: string; score: number | null }[];
  related: readonly { reference: ExternalReference | LocalReference; name: string }[];
  popular: PopularRanking;
}
export type ImageLocator={kind:'source-cover';sourceId:string;coverArtId:string}|{kind:'remote-image';url:string};
export type MetadataFailure = 'authorization' | 'configuration' | 'rate_limited'
  | 'temporary' | 'invalid_response' | 'permanent';
export type MetadataOutcome<T> =
  | { status: 'found'; value: T; provenance: Provenance }
  | { status: 'empty'; provenance: Provenance }
  | { status: 'unresolved'; reason: 'identity_required' | 'identity_pending' | 'ambiguous' | 'incomplete' | 'placeholder' | 'link_redirect' | 'unsupported_image'; retryAt?:number }
  | { status: 'failed'; reason: MetadataFailure; retryAt: number | null; diagnostic?:string }
  | { status: 'unsupported' | 'disabled' };
export type MetadataObservation = {
  [K in MetadataCapability]: { capability: K; result: MetadataOutcome<MetadataValues[K]> }
}[MetadataCapability];
export interface MetadataProvider {
  /** Bounded network budget for a multi-step provider; never a client setting. */
  requestBudgetMs?:number;
  /** Only local SQL may run without a whole-artist deadline. */
  execution?: 'local-sql';
  implementationRevision?: string;
  readonly id: string;
  readonly capabilities: readonly MetadataCapability[];
  readonly identityRequirements?: Partial<Record<MetadataCapability, { namespace: string; kind: 'artist' }>>;
  /** Data/profile generation, not a credential. Fail readiness rather than return stale data. */
  generation?(signal?:AbortSignal):Promise<string>;
  readonly identitySchedule?:'on-change';
  observe(request: EnrichmentRequest): Promise<readonly MetadataObservation[]>;
}

export function confirmedArtistId(context: ArtistContext, namespace: string): string | null {
  const ids = new Set(context.confirmedIdentities.filter((identity) =>
    identity.reference.namespace === namespace && identity.reference.kind === 'artist'
    && identity.identityRevision === context.identityRevision && identity.evidenceIds.length > 0,
  ).map((identity) => identity.reference.id));
  return ids.size === 1 ? [...ids][0]! : null;
}

export function assertArtistContext(context: ArtistContext): void {
  if (!context.sourceId || !context.identityRevision || !context.catalogRevision || !context.selectionRevision
    || !context.memberIds.includes(context.requestedId) || !context.memberIds.includes(context.preferredId)
    || new Set(context.memberIds).size !== context.memberIds.length || context.memberIds.some((id) => !id)) {
    throw new Error('Invalid authorized artist context');
  }
}
