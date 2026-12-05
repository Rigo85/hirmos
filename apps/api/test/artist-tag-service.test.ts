import { describe, expect, it, vi } from 'vitest';
import { ArtistTagService, classifyTag, normalizeTag, resolveGenres } from '../src/metadata/artist-tag-service.js';
import type { TagRepository } from '../src/metadata/tag-repository.js';
import type { ArtistTagProvider } from '../src/metadata/tag-provider.js';
import type { SourceArtistDetail } from '../src/music-source/music-source-adapter.js';
import { LastFmTagProvider } from '../src/metadata/lastfm-tag-provider.js';

describe('artist tag resolution', () => {
  it.each([
    { error: 10, message: 'API access rejected' },
    { toptags: {} },
  ])('keeps historical genres when the real Last.fm parser rejects %j', async (body) => {
    const history = [evidence('lastfm', 'Hard Rock', 35)];
    const repository = {
      aliases: vi.fn(async () => new Map()),
      artistEvidence: vi.fn(async () => ({ revision: '7', refreshDue: true, evidence: history })),
      putArtistEvidence: vi.fn(async () => undefined),
      resolveArtistTags: vi.fn(async () => resolveGenres([evidence('lastfm', 'Hard Rock', 35)])),
    };
    const provider = new LastFmTagProvider('test-key', vi.fn(async () => Response.json(body)));
    const artist: SourceArtistDetail = {
      id: 'artist-a', name: 'Example Artist', coverArtId: null, albumCount: 0,
      favorite: false, musicBrainzId: null, albums: [], biography: null,
      externalUrl: null, similarArtists: [], topTracks: [],
    };
    const result = await new ArtistTagService(repository as unknown as TagRepository, [provider])
      .resolve('source-a', artist);
    expect(result).toEqual([{ name: 'Hard Rock', browsable: false, reference: null }]);
    expect(repository.putArtistEvidence).toHaveBeenCalledTimes(1);
    expect(repository.putArtistEvidence).toHaveBeenCalledWith('source-a', 'artist-a', 'opensubsonic', [], 720, '7');
    expect(repository.resolveArtistTags).toHaveBeenCalledWith('source-a', 'artist-a');
  });
  it('keeps historical resolution when no provider is configured', async () => {
    const repository = repositoryStub();
    expect(await new ArtistTagService(repository as unknown as TagRepository, []).resolve('source-a', artist()))
      .toEqual([{ name: 'Hard Rock', browsable: false, reference: null }]);
    expect(repository.resolveArtistTags).toHaveBeenCalledWith('source-a', 'artist-a');
  });

  it('does not fetch while the retained-value recheck is not due', async () => {
    const repository = repositoryStub();
    repository.artistEvidence.mockResolvedValue({ revision: '8', refreshDue: false, evidence: [] });
    const provider = { name: 'lastfm' as const, find: vi.fn(async () => []) };
    await new ArtistTagService(repository as unknown as TagRepository, [provider]).resolve('source-a', artist());
    expect(provider.find).not.toHaveBeenCalled();
  });

  it('propagates storage failure without publishing a partial resolution', async () => {
    const repository = repositoryStub();
    repository.putArtistEvidence.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('storage failure'));
    const provider = { name: 'lastfm' as const, find: vi.fn(async () => [{ name: 'Rock', score: 50 }]) };
    await expect(new ArtistTagService(repository as unknown as TagRepository, [provider]).resolve('source-a', artist()))
      .rejects.toThrow('storage failure');
    expect(repository.resolveArtistTags).not.toHaveBeenCalled();
  });

  it('classifies Last.fm social noise separately from genres', () => {
    expect(classifyTag('80s', 'Bon Jovi')).toBe('era');
    expect(classifyTag('American', 'Bon Jovi')).toBe('origin');
    expect(classifyTag('seen live', 'Bon Jovi')).toBe('descriptor');
    expect(classifyTag('Bon Jovi', 'Bon Jovi')).toBe('unknown');
    expect(classifyTag('progressive metal', 'Queensrÿche')).toBe('genre');
  });

  it('normalizes aliases and ranks local evidence before complementary providers', () => {
    const aliases = new Map([['alt. rock', 'Alternative Rock']]);
    expect(normalizeTag(' alt. rock ', aliases)).toBe('Alternative Rock');
    const result = resolveGenres([
      evidence('opensubsonic', 'Rock', 120),
      evidence('musicbrainz', 'Rock', 50),
      evidence('lastfm', 'Rock', 40),
      evidence('musicbrainz', 'Progressive Metal', 62),
      evidence('lastfm', 'American', 50, 'origin'),
    ]);
    expect(result.map((tag) => tag.name)).toEqual(['Rock', 'Progressive Metal']);
    expect(result[0]!.evidence).toHaveLength(3);
  });

  it('uses stale evidence and does not cache a provider exception as empty evidence', async () => {
    const putArtistEvidence = vi.fn(async () => undefined);
    const repository = {
      aliases: vi.fn(async () => new Map()),
      artistEvidence: vi.fn(async () => ({ revision: '7', refreshDue: true, evidence: [evidence('lastfm', 'Hard Rock', 35)] })),
      putArtistEvidence,
      resolveArtistTags: vi.fn(async () => resolveGenres([evidence('lastfm', 'Hard Rock', 35)])),
    } as unknown as TagRepository;
    const provider = {
      name: 'lastfm',
      find: vi.fn(async () => { throw new TypeError('temporary network failure'); }),
    } as ArtistTagProvider;
    const artist: SourceArtistDetail = {
      id: 'artist-a', name: 'Artist', coverArtId: null, albumCount: 0,
      favorite: false, musicBrainzId: null, albums: [], biography: null,
      externalUrl: null, similarArtists: [], topTracks: [],
    };

    const result = await new ArtistTagService(repository, [provider]).resolve('source-a', artist);

    expect(result).toEqual([{ name: 'Hard Rock', browsable: false, reference: null }]);
    expect(repository.resolveArtistTags).toHaveBeenCalledWith('source-a', 'artist-a');
    expect(putArtistEvidence).toHaveBeenCalledTimes(1);
    expect(putArtistEvidence).toHaveBeenCalledWith('source-a', 'artist-a', 'opensubsonic', [], 720, '7');
  });
});

function evidence(
  provider: 'opensubsonic' | 'musicbrainz' | 'lastfm',
  name: string,
  score: number,
  category: 'genre' | 'origin' = 'genre',
) {
  return { provider, rawName: name, normalizedName: name, category, score };
}

function repositoryStub() {
  return {
    aliases: vi.fn(async () => new Map<string, string>()),
    artistEvidence: vi.fn(async () => ({ revision: '7', refreshDue: true, evidence: [] })),
    putArtistEvidence: vi.fn(async () => undefined),
    resolveArtistTags: vi.fn(async () => resolveGenres([evidence('lastfm', 'Hard Rock', 35)])),
  };
}
function artist(): SourceArtistDetail {
  return { id: 'artist-a', name: 'Artist', coverArtId: null, albumCount: 0,
    favorite: false, musicBrainzId: null, albums: [], biography: null,
    externalUrl: null, similarArtists: [], topTracks: [] };
}
