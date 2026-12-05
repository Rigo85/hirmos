import { afterEach, describe, expect, it, vi } from 'vitest';
import {MusicBrainzRateGate} from '../src/metadata/enrichment/musicbrainz-provider.js';
import { MusicBrainzTagProvider } from '../src/metadata/musicbrainz-tag-provider.js';

describe('MusicBrainzTagProvider', () => {
  afterEach(() => vi.useRealTimers());

  it('serializes concurrent requests at the public API cadence', async () => {
    const calledAt: number[] = [];
    const fetchImplementation = vi.fn(async () => {
      calledAt.push(Date.now());
      return new Response(JSON.stringify({ genres: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const provider = new MusicBrainzTagProvider(fetchImplementation,undefined,new MusicBrainzRateGate());

    const first = provider.find({ artistName: 'One', musicBrainzId: 'mbid-one' });
    const second = provider.find({ artistName: 'Two', musicBrainzId: 'mbid-two' });
    await Promise.all([first, second]);

    expect(fetchImplementation).toHaveBeenCalledTimes(2);
    expect(calledAt[1]! - calledAt[0]!).toBeGreaterThanOrEqual(1_500);
  });
});
