import { describe, expect, it, vi } from 'vitest';
import type { FavoriteRepository } from '../src/favorites/favorite-repository.js';
import { trackKey } from '../src/favorites/favorite-repository.js';
import type { CatalogRepository } from '../src/activity/catalog-repository.js';
import type { MusicSourceAdapter, SourceTrack } from '../src/music-source/music-source-adapter.js';
import type { MusicSourceAdapterFactory } from '../src/music-source/music-source-adapter-factory.js';
import type { MusicSourceRepository, StoredMusicSource } from '../src/music-source/music-source-repository.js';
import { MusicSourceService } from '../src/music-source/music-source-service.js';
import type { SourceCredentialCipher } from '../src/music-source/source-credential-cipher.js';
import { encodeTrackReference } from '../src/music-source/track-reference.js';

describe('MusicSourceService favorites', () => {
  it('captures complete favorite membership in one owner-scoped query without provider lookup',async()=>{
    const refs=Array.from({length:5001},(_,i)=>encodeTrackReference(sourceId,String(i)));
    const trackReferences=vi.fn(async()=>refs),getTrack=vi.fn();
    const service=createService({getTrack} as unknown as MusicSourceAdapter,{trackReferences} as unknown as FavoriteRepository);
    expect(await service.favoriteSelectionReferences('user-a')).toEqual(refs);
    expect(trackReferences).toHaveBeenCalledExactlyOnceWith('user-a',5001,0);expect(getTrack).not.toHaveBeenCalled();
  });
  it('overrides the service account star with the authenticated user favorite', async () => {
    const adapter = { search: vi.fn(async () => ({
      artists: [], albums: [], tracks: [track()], nextCursor: null,
    })) } as unknown as MusicSourceAdapter;
    const favorites = {
      matchingTrackKeys: vi.fn(async () => new Set([trackKey(sourceId, 'track-a')])),
    } as unknown as FavoriteRepository;
    const service = createService(adapter, favorites);

    const result = await service.search('user-a', 'Song');

    expect(result.tracks[0]).toMatchObject({ favorite: true, title: 'Song' });
    expect(favorites.matchingTrackKeys).toHaveBeenCalledWith('user-a', [
      { sourceId, remoteTrackId: 'track-a' },
    ]);
  });

  it('validates a track against the active source and persists only for its owner', async () => {
    const adapter = { getTrack: vi.fn(async () => track()) } as unknown as MusicSourceAdapter;
    const setTrack = vi.fn(async () => undefined);
    const service = createService(adapter, { setTrack } as unknown as FavoriteRepository);
    const reference = encodeTrackReference(sourceId, 'track-a');

    expect(await service.setTrackFavorite('user-a', reference, true)).toEqual({
      reference, favorite: true,
    });
    expect(setTrack).toHaveBeenCalledWith('user-a', sourceId, 'track-a', true);
    expect(adapter.getTrack).toHaveBeenCalledWith('track-a', expect.any(AbortSignal));
  });

  it('resolves a playback queue from the catalog in one ordered batch', async () => {
    const adapter = { getTrack: vi.fn() } as unknown as MusicSourceAdapter;
    const favorites = {
      matchingTrackKeys: vi.fn(async () => new Set([trackKey(sourceId, 'track-b')])),
    } as unknown as FavoriteRepository;
    const tracksByIds = vi.fn(async () => [track('track-b'), track('track-a')]);
    const service = createService(
      adapter,
      favorites,
      { tracksByIds } as unknown as CatalogRepository,
    );
    const references = [
      encodeTrackReference(sourceId, 'track-a'),
      encodeTrackReference(sourceId, 'track-b'),
    ];

    const result = await service.tracksByReferences('user-a', references);

    expect(tracksByIds).toHaveBeenCalledWith(sourceId, ['track-a', 'track-b']);
    expect(adapter.getTrack).not.toHaveBeenCalled();
    expect(result.tracks.map((item) => [item.id, item.favorite])).toEqual([
      [references[0], false],
      [references[1], true],
    ]);
  });
  it('lists every local appearance across confirmed artist variants, with user favorites and pagination',async()=>{
    const catalog={isReady:vi.fn(async()=>true),artistIdentity:vi.fn(async()=>({preferredId:'a',memberIds:['a','alias']})),artistTracks:vi.fn(async()=>[track('one'),track('two')])};
    const favorites={matchingTrackKeys:vi.fn(async()=>new Set([trackKey(sourceId,'one')]))};
    const service=createService({} as MusicSourceAdapter,favorites as unknown as FavoriteRepository,catalog as unknown as CatalogRepository);
    const result=await service.artistTracks('user-a',encodeTrackReference(sourceId,'alias'),1);
    expect(catalog.artistTracks).toHaveBeenCalledWith(sourceId,['a','alias'],2,0);expect(result.nextCursor).toBe('1');expect(result.tracks[0]).toMatchObject({favorite:true,id:encodeTrackReference(sourceId,'one')});
    await expect(service.artistTracks('user-a',encodeTrackReference('22222222-2222-4222-8222-222222222222','a'),1)).rejects.toThrow();
  });

});

const sourceId = '11111111-1111-4111-8111-111111111111';

function createService(
  adapter: MusicSourceAdapter,
  favorites: FavoriteRepository,
  catalog?: CatalogRepository,
) {
  return new MusicSourceService(
    { current: vi.fn(async () => source()) } as unknown as MusicSourceRepository,
    { decrypt: vi.fn(() => ({ username: 'service', password: 'secret' })) } as unknown as SourceCredentialCipher,
    { create: vi.fn(() => adapter) } as unknown as MusicSourceAdapterFactory,
    undefined, undefined, [], catalog, undefined, favorites,
  );
}

function source(): StoredMusicSource {
  return {
    id: sourceId, name: 'Library', baseUrl: 'http://example.test', adapterType: 'navidrome',
    credentialCiphertext: Buffer.from('cipher'), encryptionKeyVersion: 1, enabled: true,
    healthy: true, capabilities: [], serverVersion: '1', lastCheckedAt: null, lastSyncedAt: null,
  };
}

function track(id = 'track-a'): SourceTrack {
  return {
    id, title: id === 'track-a' ? 'Song' : `Song ${id}`, artist: 'Artist', artistId: null, album: 'Album',
    albumId: null, durationMs: 180_000, coverArtId: null, year: 2026, genres: [],
    favorite: false, musicBrainzId: null,
  };
}
