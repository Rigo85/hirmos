import type { SourceArtistDetail } from '../music-source/music-source-adapter.js';
import type { ArtistTagProvider, ProviderTag, TagEvidence } from './tag-provider.js';
import { TagRepository } from './tag-repository.js';
import { classifyTag, normalizeTag } from './tag-resolution.js';
export { classifyTag, normalizeTag, resolveGenres } from './tag-resolution.js';

export class ArtistTagService {
  public constructor(
    private readonly repository: TagRepository,
    private readonly providers: readonly ArtistTagProvider[],
  ) {}

  public async resolve(sourceId: string, artist: SourceArtistDetail): Promise<Array<{
    name: string; browsable: boolean; reference: string | null;
  }>> {
    const aliases = await this.repository.aliases();
    const local = localEvidence(artist, aliases);
    const localSnapshot = await this.repository.artistEvidence(sourceId, artist.id, 'opensubsonic');
    await this.repository.putArtistEvidence(sourceId, artist.id, 'opensubsonic', local, 24 * 30,
      localSnapshot.revision);

    await Promise.all(this.providers.map(async (provider) => {
      const snapshot = await this.repository.artistEvidence(sourceId, artist.id, provider.name);
      if (!snapshot.refreshDue) return;
      let raw: ProviderTag[];
      try {
        const signal = AbortSignal.timeout(provider.name === 'musicbrainz' ? 7_000 : 4_000);
        raw = await provider.find({
          artistName: artist.name,
          musicBrainzId: artist.musicBrainzId,
        }, signal);
      } catch {
        // A network/provider failure is not negative evidence. Publication below
        // rereads durable history, including providers whose fetching is disabled.
        return;
      }
      const evidence = providerEvidence(provider.name, raw, artist.name, aliases);
      // Storage failures must propagate, rather than masquerade as an empty lookup.
      await this.repository.putArtistEvidence(
        sourceId, artist.id, provider.name, evidence, evidence.length ? 24 * 30 : 12,
        snapshot.revision,
      );
    }));
    const resolved = await this.repository.resolveArtistTags(sourceId, artist.id);
    return resolved.map((tag) => {
      const local = tag.evidence.find((item) => item.provider === 'opensubsonic');
      return { name: tag.name, browsable: Boolean(local), reference: local?.rawName ?? null };
    });
  }
}

function localEvidence(artist: SourceArtistDetail, aliases: Map<string, string>): TagEvidence[] {
  const counts = new Map<string, { raw: string; count: number }>();
  for (const album of artist.albums) {
    for (const raw of album.genres) {
      const normalized = normalizeTag(raw, aliases);
      const current = counts.get(normalized.toLocaleLowerCase());
      counts.set(normalized.toLocaleLowerCase(), { raw, count: (current?.count ?? 0) + 1 });
    }
  }
  return [...counts.values()].map(({ raw, count }) => ({
    provider: 'opensubsonic', rawName: raw, normalizedName: normalizeTag(raw, aliases),
    category: 'genre', score: 100 + Math.min(70, count * 10),
  }));
}

function providerEvidence(
  provider: 'musicbrainz' | 'lastfm',
  tags: ProviderTag[],
  artistName: string,
  aliases: Map<string, string>,
): TagEvidence[] {
  return tags.flatMap((tag) => {
    const category = provider === 'musicbrainz' ? 'genre' : classifyTag(tag.name, artistName);
    if (provider === 'lastfm' && (category !== 'genre' || tag.score < 5)) return [];
    return [{
      provider,
      rawName: tag.name,
      normalizedName: normalizeTag(tag.name, aliases),
      category,
      score: provider === 'musicbrainz'
        ? Math.min(80, 20 + tag.score * 3)
        : Math.min(50, tag.score * 0.5),
    }];
  });
}
