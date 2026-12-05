import type { MusicSourceAdapter, SourceArtistDetail } from '../../music-source/music-source-adapter.js';
import { SourceHttpError, SourceProtocolError } from '../../music-source/source-http-error.js';
import type { EnrichmentRequest, MetadataObservation, MetadataProvider, PopularRanking, Provenance } from './contracts.js';

/** Compatibility facade: one source lookup per batch, never one per capability.
 * The eventual source split can replace this loader without changing consumers.
 */
export class OpenSubsonicMetadataProvider implements MetadataProvider {
  public readonly id = 'opensubsonic-enrichment';
  public readonly capabilities = ['identity', 'biography', 'image', 'related', 'popular'] as const;
  public constructor(private readonly sourceId: string, private readonly source: Pick<MusicSourceAdapter, 'getArtist'>,
    private readonly origin: Provenance['origin'] = { certainty: 'unknown', providers: [], evidence: [] }) {}

  public async observe(request: EnrichmentRequest): Promise<readonly MetadataObservation[]> {
    request.signal?.throwIfAborted();
    if (!request.capabilities.length) return [];
    if (request.artist.sourceId !== this.sourceId) throw new Error('Metadata source does not match authorized context');
    let detail: SourceArtistDetail;
    try { detail = await this.source.getArtist(request.artist.preferredId, request.signal); }
    catch (error) {
      request.signal?.throwIfAborted();
      const reason = error instanceof SourceHttpError
        ? [401, 403].includes(error.status) ? 'authorization' : error.status === 429 ? 'rate_limited'
          : [408, 425].includes(error.status) || error.status >= 500 ? 'temporary' : 'permanent'
        : error instanceof SourceProtocolError ? [40, 41, 50].includes(error.code ?? -1) ? 'authorization' : 'invalid_response'
          : 'temporary';
      return request.capabilities.map((capability) => ({ capability, result: { status: 'failed', reason,
        retryAt: error instanceof SourceHttpError && error.retryAfterMs !== null ? Date.now() + error.retryAfterMs : null } }));
    }
    request.signal?.throwIfAborted();
    if (detail.id !== request.artist.preferredId) return request.capabilities.map((capability) => ({ capability,
      result: { status: 'failed', reason: 'invalid_response', retryAt: null } }));
    const provenance: Provenance = { provider: this.id, observedAt: new Date().toISOString(),
      origin: this.origin, persistence: 'review_required',
      attribution: [{ name: 'OpenSubsonic', url: null, license: null }] };
    const sourceId = request.artist.sourceId;
    return request.capabilities.map((capability): MetadataObservation => {
      switch (capability) {
        case 'identity': return { capability, result: detail.musicBrainzId
          ? { status: 'found', value: [{ reference: { namespace: 'musicbrainz', kind: 'artist', id: detail.musicBrainzId },
            name: detail.name, aliases: [] }], provenance }
          : { status: 'empty', provenance } };
        case 'image': return { capability, result: detail.coverArtId
          ? { status: 'found', value: { locator: { kind: 'source-cover', sourceId, coverArtId: detail.coverArtId } }, provenance }
          : { status: 'empty', provenance } };
        case 'biography':
          if (detail.externalInfoAvailable !== true) return unavailable(capability, detail.externalInfoAvailable);
          return { capability, result: detail.biography?.trim()
            ? { status: 'found', value: { text: detail.biography, language: null, url: publicUrl(detail.externalUrl) }, provenance }
            : { status: 'empty', provenance } };
        case 'related':
          if (detail.externalInfoAvailable !== true) return unavailable(capability, detail.externalInfoAvailable);
          return { capability, result: detail.similarArtists.length
            ? { status: 'found', value: detail.similarArtists.map((artist) => ({
              reference: { sourceId, kind: 'artist', id: artist.id }, name: artist.name })), provenance }
            : { status: 'empty', provenance } };
        case 'popular':
          if (detail.topTracksAvailable !== true) return unavailable(capability, detail.topTracksAvailable);
          if (detail.topTracks.length > 50 || new Set(detail.topTracks.map((track) => track.id)).size !== detail.topTracks.length) {
            return { capability, result: { status: 'failed', reason: 'invalid_response', retryAt: null } };
          }
          return { capability, result: detail.topTracks.length
            ? { status: 'found', value: sourceRanking(detail, sourceId, request.artist.memberIds), provenance }
            : { status: 'empty', provenance } };
        default: return { capability, result: { status: 'unsupported' } };
      }
    });
  }
}

function unavailable(capability: 'biography' | 'related' | 'popular', available: boolean | undefined): MetadataObservation {
  return { capability, result: available === false
    ? { status: 'failed', reason: 'temporary', retryAt: null }
    : { status: 'unresolved', reason: 'incomplete' } };
}

function publicUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function sourceRanking(detail: SourceArtistDetail, sourceId: string, members: readonly string[]): PopularRanking {
  return { context: { metric: 'provider-order', unit: null, population: null,
    period: null, region: null, limit: 50, hasMore: null },
  entries: detail.topTracks.map((track, index) => ({ position: index + 1, value: null,
    issues: track.artistId && members.includes(track.artistId) ? [] : ['artist_credit_unconfirmed'],
    recording: { reference: { kind: 'local', value: { sourceId, kind: 'track', id: track.id } },
      title: track.title, durationMs: track.durationMs > 0 ? track.durationMs : null, album: track.album || null,
      credits: [{ name: track.artist, reference: track.artistId ? { sourceId, kind: 'artist', id: track.artistId } : null }],
      version: { status: 'unverified', description: null } } })),
  };
}
