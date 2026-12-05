import { describe, expect, it, vi } from 'vitest';
import { ListenBrainzMetadataProvider, parseListenBrainzRanking } from '../src/metadata/enrichment/listenbrainz-provider.js';
import { OpenSubsonicMetadataProvider } from '../src/metadata/enrichment/opensubsonic-provider.js';
import { MetadataProviderRegistry } from '../src/metadata/enrichment/provider-registry.js';
import type { EnrichmentRequest, MetadataProvider } from '../src/metadata/enrichment/contracts.js';
import type { SourceArtistDetail } from '../src/music-source/music-source-adapter.js';
import { SourceHttpError } from '../src/music-source/source-http-error.js';
import { ThirdPartyTelemetry } from '../src/integrations/third-party-request.js';

const artistId = '11111111-1111-4111-8111-111111111111';
const recordingId = '22222222-2222-4222-8222-222222222222';
function request(): EnrichmentRequest {
  return { artist: { sourceId: 'source-a', requestedId: 'variant', preferredId: 'preferred',
    memberIds: ['variant', 'preferred'], name: 'Example', aliases: ['Example', 'Example Variant'],
    identityRevision: 'group-1', catalogRevision: 'catalog-1', selectionRevision: 'selection-1',
    confirmedIdentities: [{ reference: { namespace: 'musicbrainz', kind: 'artist', id: artistId },
      identityRevision: 'group-1', evidenceIds: ['reviewed-albums'] }] },
  capabilities: ['popular'], languages: ['es', 'en'], region: 'US', providerRevision: 'credentials-1', deadlineAt: Date.now() + 2_000 };
}
function row() {
  return { recording_mbid: recordingId, recording_name: 'Example Song',
    artist_mbids: [artistId], artist_name: 'Example', length: 180_000,
    release_name: 'Example Album', total_listen_count: 42, total_user_count: 12 };
}
function detail(): SourceArtistDetail {
  return { id: 'preferred', name: 'Example', coverArtId: 'cover', albumCount: 1,
    favorite: false, musicBrainzId: artistId, albums: [], biography: 'Stored biography',
    externalUrl: 'https://example.org/artist', externalInfoAvailable: true, topTracksAvailable: true,
    similarArtists: [], topTracks: [{ id: 'track-variant', title: 'Example Song', artist: 'Example Variant',
      artistId: 'variant', album: 'Example Album', albumId: 'album', durationMs: 180_000,
      coverArtId: 'cover', year: 2000, genres: ['Rock'], musicBrainzId: null, favorite: false }] };
}

describe('ListenBrainz enrichment evidence', () => {
  it('preserves rank/context, nullable duration and unverified versions without inventing US scope', async () => {
    const fetcher = vi.fn(async () => Response.json([{ ...row(), length: null }]));
    const provider = new ListenBrainzMetadataProvider(() => 'test-token', fetcher);
    const result = (await provider.observe(request()))[0]!.result;
    expect(result.status).toBe('found');
    if (result.status !== 'found' || !('entries' in result.value)) throw Error('Expected ranking');
    expect(result.value.context.region).toBeNull();
    expect(result.value.entries[0]).toMatchObject({ position: 1, value: 42,
      recording: { durationMs: null, version: { status: 'unverified' } } });
    expect(fetcher.mock.calls[0]?.length).toBe(2);
  });

  it('preserves repeated references and disputed artist credits as evidence without summing metrics', () => {
    const ranking = parseListenBrainzRanking([row(), { ...row(), total_listen_count: 3,
      artist_mbids: [recordingId] }], artistId);
    expect(ranking.entries.map((entry) => entry.value)).toEqual([42, 3]);
    expect(ranking.entries.map((entry) => entry.position)).toEqual([1, 2]);
    expect(ranking.entries[0]!.issues).toEqual(['repeated_reference']);
    expect(ranking.entries[1]!.issues).toEqual(['repeated_reference', 'artist_credit_unconfirmed']);
  });

  it('keeps the best identical redirected row with its own count and audits every original position', () => {
    const body=[row(),{...row(),recording_mbid:artistId,total_listen_count:30},
      {...row(),total_listen_count:3,total_user_count:2},{...row(),total_listen_count:1}];
    const before=structuredClone(body),ranking=parseListenBrainzRanking(body,artistId);
    expect(body).toEqual(before);
    expect(ranking.entries.map(e=>[e.position,e.value])).toEqual([[1,42],[2,30]]);
    expect(ranking.entries[0]!.issues).toEqual([]);
    expect(ranking.normalization?.repeatedReferences[0]).toMatchObject({keptPosition:1,
      observations:[{position:1,value:42,listeners:12},{position:3,value:3,listeners:2},{position:4,value:1,listeners:12}]});
  });
  it.each([{length:190000},{recording_name:'Example Song (Live)'},{release_name:'Other Album'},
    {artist_mbids:[recordingId]},{artist_name:'Another artist'}])('does not normalize a conflicting redirected identity %#', extra => {
    const ranking=parseListenBrainzRanking([row(),{...row(),...extra,total_listen_count:3}],artistId);
    expect(ranking.entries).toHaveLength(2);
    expect(ranking.entries.every(e=>e.issues.includes('repeated_reference'))).toBe(true);
    expect(ranking.normalization?.repeatedReferences).toEqual([]);
  });

  it.each([{}, null, [row(), { ...row(), total_listen_count: -1 }], [row(), { ...row(), total_listen_count: 43 }],
    [{ ...row(), artist_mbids: [] }], [{ ...row(), recording_mbid: '../private' }], { error: 'do not log this' }])(
    'rejects malformed or inconsistent response %# rather than returning an empty success', async (body) => {
      const provider = new ListenBrainzMetadataProvider(() => 'test-token', vi.fn(async () => Response.json(body)));
      expect(await provider.observe(request())).toMatchObject([{ result: { status: 'failed', reason: 'invalid_response' } }]);
    },
  );

  it('keeps a valid empty observation distinct from a failure', async () => {
    const provider = new ListenBrainzMetadataProvider(() => 'test-token', vi.fn(async () => Response.json([])));
    expect(await provider.observe(request())).toMatchObject([{ result: { status: 'empty',
      provenance: { persistence: 'allowed',attribution:expect.arrayContaining([expect.objectContaining({license:'CC0-1.0'})]) } } }]);
  });

  it('rejects a partial HTTP response even when its fragment is valid JSON', async () => {
    const provider = new ListenBrainzMetadataProvider(() => 'test-token', vi.fn(async () => Response.json([],
      { status: 206, headers: { 'content-range': 'bytes 0-1/20' } })));
    expect(await provider.observe(request())).toMatchObject([{ result: { status: 'failed', reason: 'invalid_response' } }]);
  });

  it.each(['missing', 'old-revision', 'conflicting'])('does not search by name when identity is %s', async (mode) => {
    const input = request();
    input.artist.confirmedIdentities = mode === 'missing' ? [] : mode === 'old-revision'
      ? [{ ...input.artist.confirmedIdentities[0]!, identityRevision: 'old' }]
      : [...input.artist.confirmedIdentities, { ...input.artist.confirmedIdentities[0]!,
        reference: { namespace: 'musicbrainz', kind: 'artist', id: recordingId } }];
    const fetcher = vi.fn();
    expect(await new ListenBrainzMetadataProvider(() => 'test-token', fetcher).observe(input))
      .toMatchObject([{ result: { status: 'unresolved', reason: 'identity_required' } }]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('retries a broken body within the same budget, without publishing a partial list', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('network failed')); },
    }))).mockResolvedValueOnce(Response.json([row()]));
    expect(await new ListenBrainzMetadataProvider(() => 'test-token', fetcher).observe(request()))
      .toMatchObject([{ result: { status: 'found' } }]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('bounds the response body and does not leak invalid payload or credentials in telemetry', async () => {
    const telemetry = new ThirdPartyTelemetry();
    const warn = vi.fn(); telemetry.attachLogger({ warn, debug: vi.fn() });
    const fetcher = vi.fn(async () => new Response('secret payload', { headers: { 'content-length': '9000000' } }));
    const provider = new ListenBrainzMetadataProvider(() => 'credential-test-value', fetcher, telemetry);
    expect(await provider.observe(request())).toMatchObject([{ result: { status: 'failed', reason: 'invalid_response' } }]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret payload|credential-test-value/);
  });

  it('does not follow redirects with authorization', async () => {
    const fetcher = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      return new Response(null, { status: 307, headers: { location: 'https://example.invalid/steal' } });
    });
    expect(await new ListenBrainzMetadataProvider(() => 'test-token', fetcher).observe(request()))
      .toMatchObject([{ result: { status: 'failed', reason: 'permanent' } }]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('cancels a stalled body without retrying or turning cancellation into an empty result', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ start() {} })));
    const task = new ListenBrainzMetadataProvider(() => 'test-token', fetcher)
      .observe({ ...request(), signal: controller.signal });
    const rejected = expect(task).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((resolve) => setTimeout(resolve, 10)); controller.abort();
    await rejected; expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('metadata registry and OpenSubsonic facade', () => {
  it('uses the preferred member once and preserves a track from another confirmed member', async () => {
    const getArtist = vi.fn(async () => detail());
    const provider = new OpenSubsonicMetadataProvider('source-a', { getArtist });
    const registry = new MetadataProviderRegistry(); registry.register(provider);
    const result = await registry.observe(provider.id, { ...request(), capabilities: ['identity', 'biography', 'image', 'related', 'popular', 'genres'] });
    expect(getArtist).toHaveBeenCalledTimes(1);
    expect(getArtist).toHaveBeenCalledWith('preferred', expect.any(AbortSignal));
    expect(result.find((r) => r.capability === 'popular')).toMatchObject({ result: { status: 'found',
      value: { entries: [{ issues: [], recording: { reference: { kind: 'local', value: { sourceId: 'source-a', id: 'track-variant' } } } }] } } });
    expect(result.find((r) => r.capability === 'biography')).toMatchObject({ result: {
      value: { language: null }, provenance: { origin: { certainty: 'unknown' }, persistence: 'review_required' } } });
    expect(result.find((r) => r.capability === 'genres')?.result.status).toBe('unsupported');
  });

  it('distinguishes unsupported, failed, incomplete and empty observations', async () => {
    const provider = new OpenSubsonicMetadataProvider('source-a', { getArtist: vi.fn(async () => ({ ...detail(),
      externalInfoAvailable: false, topTracksAvailable: undefined, topTracks: [] })) });
    expect(await provider.observe({ ...request(), capabilities: ['biography', 'popular'] })).toEqual([
      { capability: 'biography', result: { status: 'failed', reason: 'temporary', retryAt: null } },
      { capability: 'popular', result: { status: 'unresolved', reason: 'incomplete' } },
    ]);
  });

  it('blocks invalid authorization until configuration revision changes, not once per artist', async () => {
    const fetcher = vi.fn(async () => new Response('private denial', { status: 403 }));
    const provider = new ListenBrainzMetadataProvider(() => 'test-token', fetcher);
    const registry = new MetadataProviderRegistry(); registry.register(provider);
    await registry.observe(provider.id, request());
    await registry.observe(provider.id, request());
    expect(fetcher).toHaveBeenCalledTimes(1);
    await registry.observe(provider.id, { ...request(), providerRevision: 'credentials-2' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('respects Retry-After across artist lookups without waiting beyond the budget', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 429, headers: { 'retry-after': '60' } }));
    const provider = new ListenBrainzMetadataProvider(() => 'test-token', fetcher);
    const registry = new MetadataProviderRegistry(); registry.register(provider);
    const results = await registry.observe(provider.id, request());
    expect(results[0]!.result).toMatchObject({ status: 'failed', reason: 'rate_limited', retryAt: expect.any(Number) });
    await registry.observe(provider.id, request()); expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('also classifies source authorization failures through the generic contract', async () => {
    const getArtist = vi.fn(async () => { throw new SourceHttpError(401); });
    const provider = new OpenSubsonicMetadataProvider('source-a', { getArtist });
    const registry = new MetadataProviderRegistry(); registry.register(provider);
    expect(await registry.observe(provider.id, request())).toMatchObject([{ result: { status: 'failed', reason: 'authorization' } }]);
    await registry.observe(provider.id, request()); expect(getArtist).toHaveBeenCalledTimes(1);
  });

  it('allows an unrelated future provider without changing the contract or enum', async () => {
    const provider: MetadataProvider = { id: 'future-catalog', capabilities: ['genres'], observe: vi.fn(async () => [{
      capability: 'genres', result: { status: 'found', value: [{ name: 'Rock', score: null }],
        provenance: { provider: 'future-catalog', observedAt: new Date().toISOString(),
          attribution: [], persistence: 'review_required', origin: { certainty: 'unknown', providers: [], evidence: [] } } },
    }]) };
    const registry = new MetadataProviderRegistry(); registry.register(provider);
    expect(await registry.observe(provider.id, { ...request(), capabilities: ['genres'] }))
      .toMatchObject([{ result: { status: 'found', value: [{ name: 'Rock' }] } }]);
  });

  it('does not invoke disabled or unsupported providers', async () => {
    const provider: MetadataProvider = { id: 'future-catalog', capabilities: ['genres'], observe: vi.fn() };
    const registry = new MetadataProviderRegistry(); registry.register(provider, false);
    expect(await registry.observe(provider.id, request())).toEqual([{ capability: 'popular', result: { status: 'disabled' } }]);
    expect(provider.observe).not.toHaveBeenCalled();
    const active = new MetadataProviderRegistry(); active.register(provider);
    expect(await active.observe(provider.id, request())).toEqual([{ capability: 'popular', result: { status: 'unsupported' } }]);
    expect(provider.observe).not.toHaveBeenCalled();
  });

  it('rejects duplicate or unsolicited observations from an adapter', async () => {
    const registry = new MetadataProviderRegistry();
    registry.register({ id: 'faulty-provider', capabilities: ['popular'], observe: async () => [
      { capability: 'popular', result: { status: 'unresolved', reason: 'identity_required' } },
      { capability: 'popular', result: { status: 'unresolved', reason: 'identity_required' } },
    ] });
    await expect(registry.observe('faulty-provider', request())).rejects.toThrow('invalid observation set');
  });

  it('does not let a late authorization failure re-block newer credentials', async () => {
    let finishOld!: (value: Awaited<ReturnType<MetadataProvider['observe']>>) => void;
    const observe = vi.fn(async (input: EnrichmentRequest) => input.providerRevision === 'credentials-1'
      ? new Promise<Awaited<ReturnType<MetadataProvider['observe']>>>((resolve) => { finishOld = resolve; })
      : [{ capability: 'popular' as const, result: { status: 'unresolved' as const, reason: 'identity_required' as const } }]);
    const registry = new MetadataProviderRegistry(); registry.register({ id: 'rotating-provider', capabilities: ['popular'], observe });
    const old = registry.observe('rotating-provider', request());
    await registry.observe('rotating-provider', { ...request(), providerRevision: 'credentials-2' });
    finishOld([{ capability: 'popular', result: { status: 'failed', reason: 'authorization', retryAt: null } }]);
    await old;
    await registry.observe('rotating-provider', { ...request(), providerRevision: 'credentials-2' });
    expect(observe).toHaveBeenCalledTimes(3);
  });

  it('rejects a context that would lose the canonical preferred member', async () => {
    const provider = new OpenSubsonicMetadataProvider('source-a', { getArtist: vi.fn() });
    const registry = new MetadataProviderRegistry(); registry.register(provider);
    const input = request(); input.artist.memberIds = ['variant'];
    await expect(registry.observe(provider.id, input)).rejects.toThrow('Invalid authorized artist context');
  });

  it('never relabels another source’s metadata with the requested source ID', async () => {
    const getArtist = vi.fn(async () => detail());
    const provider = new OpenSubsonicMetadataProvider('source-a', { getArtist });
    const registry = new MetadataProviderRegistry(); registry.register(provider);
    const input = request(); input.artist.sourceId = 'source-b';
    await expect(registry.observe(provider.id, input)).rejects.toThrow('Metadata source does not match');
    expect(getArtist).not.toHaveBeenCalled();
  });

  it('times out even if a new adapter forgets to honor its cancellation signal', async () => {
    const registry = new MetadataProviderRegistry();
    registry.register({ id: 'stalled-provider', capabilities: ['popular'], observe: () => new Promise(() => {}) });
    expect(await registry.observe('stalled-provider', { ...request(), deadlineAt: Date.now() + 20 }))
      .toMatchObject([{ result: { status: 'failed', reason: 'temporary' } }]);
  });

  it('does not start expired work or turn unsupported capabilities into provider failures', async () => {
    const observe = vi.fn(); const registry = new MetadataProviderRegistry();
    registry.register({ id: 'expired-provider', capabilities: ['popular'], observe });
    expect(await registry.observe('expired-provider', { ...request(), capabilities: ['popular', 'genres'], deadlineAt: Date.now() - 1 }))
      .toEqual([{ capability: 'popular', result: { status: 'failed', reason: 'temporary', retryAt: null } },
        { capability: 'genres', result: { status: 'unsupported' } }]);
    expect(observe).not.toHaveBeenCalled();
  });
});
