import { z } from 'zod';
import type { ThirdPartyTelemetry } from '../../integrations/third-party-request.js';
import { confirmedArtistId, type EnrichmentRequest, type MetadataObservation,
  type MetadataProvider, type PopularRanking, type Provenance } from './contracts.js';
import type {RelatedNames} from './listenbrainz-related-provider.js';
import {MusicBrainzSqlError} from './musicbrainz-sql-session.js';
import { metadataJson, MetadataRequestError } from './metadata-http.js';

const mbid = z.string().uuid();
const text = z.string().trim().min(1).max(4_096);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const rowSchema = z.object({
  recording_mbid: mbid, recording_name: text, artist_mbids: z.array(mbid).min(1).max(100),
  artist_name: text, length: z.number().int().positive().max(86_400_000).nullish(),
  release_name: text.nullish(), total_listen_count: count, total_user_count: count.nullish(),
});
const rankingSchema = z.array(rowSchema).max(10_000);

export class ListenBrainzMetadataProvider implements MetadataProvider {
  public readonly id = 'listenbrainz';
  public readonly capabilities = ['popular'] as const;
  public readonly identityRequirements = { popular: { namespace: 'musicbrainz', kind: 'artist' } } as const;
  public constructor(
    private readonly token: () => string | null,
    private readonly fetchImplementation: typeof fetch = fetch,
    private readonly telemetry?: ThirdPartyTelemetry,
    private readonly rejectedResponse?:(event:{provider:string;diagnostic:string;row?:number;body:string})=>void,
    private readonly creditNames?:RelatedNames,
  ) {}

  public async observe(request: EnrichmentRequest): Promise<readonly MetadataObservation[]> {
    request.signal?.throwIfAborted();
    if (!request.capabilities.includes('popular')) return [];
    const artistId = confirmedArtistId(request.artist, 'musicbrainz');
    if (!artistId || !mbid.safeParse(artistId).success) return [{ capability: 'popular',
      result: { status: 'unresolved', reason: 'identity_required' } }];
    const credential = this.token();
    if (!credential || !/^[\w-]{8,256}$/.test(credential)) return [{ capability: 'popular',
      result: { status: 'failed', reason: 'configuration', retryAt: null } }];
    const started = Date.now();let rejectedBody:string|undefined;
    try {
      const body = await metadataJson(this.fetchImplementation,
        new URL(`https://api.listenbrainz.org/1/popularity/top-recordings-for-artist/${encodeURIComponent(artistId)}`),
        { accept: 'application/json', authorization: `Token ${credential}`,
          'user-agent': 'Hirmos/0.1 (https://github.com/Rigo85/hirmos)' },
        { provider: this.id, operation: 'popular-recordings', signal: request.signal,
          deadlineAt: request.deadlineAt, telemetry: this.telemetry, maxBytes: 8 * 1024 * 1024,onBody:body=>{rejectedBody=body;} });
      const value = parseListenBrainzRanking(body, artistId);
      const creditIds=[...new Set(value.entries.flatMap(e=>e.recording.credits.flatMap(c=>c.reference&&'namespace'in c.reference?[c.reference.id]:[])))];
      const local=this.creditNames&&creditIds.length?await this.creditNames(request,creditIds):null;
      if(local)for(const e of value.entries)for(const c of e.recording.credits)if(c.reference&&'namespace'in c.reference)c.name=local.names.get(c.reference.id)??null;
      const provenance: Provenance = { provider: this.id, observedAt: new Date().toISOString(),
        origin: { certainty: 'declared', providers: [this.id], evidence: ['listenbrainz-popularity-api',...(local?[`musicbrainz-credit-names:${local.generation}`]:[])] },
        // Public listen aggregates and core recording metadata; never imports cover art.
        // https://metabrainz.org/datasets/postgres-dumps (ListenBrainz: CC0).
        attribution: [{ name: 'ListenBrainz', url: 'https://listenbrainz.org/', license: 'CC0-1.0' },
          {name:'Licencia de los datos',url:'https://creativecommons.org/publicdomain/zero/1.0/',license:'CC0-1.0'}],
        persistence: 'allowed' };
      return [{ capability: 'popular', result: value.entries.length
        ? { status: 'found', value, provenance } : { status: 'empty', provenance } }];
    } catch (error) {
      request.signal?.throwIfAborted();
      if(error instanceof MusicBrainzSqlError)return [{capability:'popular',result:{status:'failed',reason:'temporary',retryAt:null}}];
      if (!(error instanceof MetadataRequestError)) throw error;
      const diagnostic=error.diagnostic==='json'?'lb-json':error.diagnostic;
      if(diagnostic&&rejectedBody!==undefined&&this.rejectedResponse){try{this.rejectedResponse({provider:this.id,diagnostic,row:error.row,body:rejectedBody.replaceAll(credential,'[REDACTED]')});}catch{/* Diagnostics never alter a provider result. */}}
      this.telemetry?.record({ provider: this.id, operation: 'popular-recordings-result', attempt: 1,
        maxAttempts: 1, elapsedMs: Date.now() - started, outcome: 'failure',
        reason: error.reason === 'invalid_response' ? 'invalid_response' : 'provider_error',diagnostic,row:error.row });
      return [{ capability: 'popular', result: { status: 'failed', reason: error.reason, retryAt: error.retryAt,...(diagnostic?{diagnostic}:{}) } }];
    }
  }
}

export function parseListenBrainzRanking(body: unknown, artistId: string): PopularRanking {
  const parsed = rankingSchema.safeParse(body);
  if (!parsed.success) {
    const issue=parsed.error.issues[0],field=issue?.path.find(p=>typeof p==='string');
    const allowed=new Set(Object.keys(rowSchema.shape));
    throw new MetadataRequestError('invalid_response',null,'lb-schema-'+(typeof field==='string'&&allowed.has(field)?field:'root'),typeof issue?.path[0]==='number'?issue.path[0]:undefined);
  }
  const occurrences = new Map<string, number[]>();
  let previous = Number.POSITIVE_INFINITY;
  for (const [index, row] of parsed.data.entries()) {
    if (row.total_listen_count > previous) {
      throw new MetadataRequestError('invalid_response',null,'lb-order',index);
    }
    const indices = occurrences.get(row.recording_mbid) ?? [];
    indices.push(index); occurrences.set(row.recording_mbid, indices);
    previous = row.total_listen_count;
  }
  // Counts are grouped by original MBID upstream, before redirects are resolved.
  // Only identical recording metadata can keep the first observed rank/count.
  // This is not a reconstructed total for the merged ID; conflicts stay unresolved.
  const identity = (row: z.infer<typeof rowSchema>) => JSON.stringify([
    row.recording_mbid, row.recording_name, row.artist_mbids, row.artist_name,
    row.length ?? null, row.release_name ?? null,
  ]);
  const omit = new Set<number>(), normalized = new Set<string>();
  const repeatedReferences: NonNullable<PopularRanking['normalization']>['repeatedReferences'][number][] = [];
  for (const [id, indices] of occurrences) {
    if (indices.length < 2 || !indices.every(i => identity(parsed.data[i]!) === identity(parsed.data[indices[0]!]!))) continue;
    normalized.add(id); for (const i of indices.slice(1)) omit.add(i);
    repeatedReferences.push({ reference: { namespace: 'musicbrainz', kind: 'recording', id },
      keptPosition: indices[0]! + 1, observations: indices.map(i => ({ position: i + 1,
        value: parsed.data[i]!.total_listen_count, listeners: parsed.data[i]!.total_user_count ?? null })) });
  }
  return { normalization: { policy: 'listenbrainz-redirect-best-position-v1', repeatedReferences },
  context: { metric: 'listen-count', unit: 'listens', population: 'listenbrainz',
    period: null, region: null, limit: null, hasMore: null },
  entries: parsed.data.flatMap((row, index) => omit.has(index) ? [] : [{ position: index + 1, value: row.total_listen_count,
    issues: [
      ...(occurrences.get(row.recording_mbid)!.length > 1 && !normalized.has(row.recording_mbid) ? ['repeated_reference' as const] : []),
      ...(!row.artist_mbids.includes(artistId) ? ['artist_credit_unconfirmed' as const] : []),
    ],
    recording: { reference: { kind: 'external', value: { namespace: 'musicbrainz', kind: 'recording', id: row.recording_mbid } },
      title: row.recording_name, durationMs: row.length ?? null, album: row.release_name ?? null,
      credits: row.artist_mbids.map((id) => ({ name: null, reference: { namespace: 'musicbrainz', kind: 'artist', id } })),
      version: { status: 'unverified', description: null } } }]),
  };
}
