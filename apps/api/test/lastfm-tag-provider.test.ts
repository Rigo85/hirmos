import { describe, expect, it, vi } from 'vitest';
import { LastFmTagProvider } from '../src/metadata/lastfm-tag-provider.js';
import { ThirdPartyTelemetry } from '../src/integrations/third-party-request.js';

describe('LastFmTagProvider', () => {
  it('retries a transient response and maps the recovered tags', async () => {
    const fetchImplementation = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(Response.json({
        toptags: { tag: [{ name: 'Progressive Metal', count: '90' }] },
      }));
    const provider = new LastFmTagProvider('test-key', fetchImplementation as typeof fetch);

    await expect(provider.find({ artistName: 'Queensrÿche', musicBrainzId: null }))
      .resolves.toEqual([{ name: 'Progressive Metal', score: 90 }]);
    expect(fetchImplementation).toHaveBeenCalledTimes(2);
  });

  it('rejects a logical HTTP 200 failure and records sanitized semantic telemetry', async () => {
    const telemetry = new ThirdPartyTelemetry();
    const warn = vi.fn();
    telemetry.attachLogger({ debug: vi.fn(), warn });
    const fetchImplementation = vi.fn(async () => Response.json({
      error: 10, message: 'untrusted secret-key private-provider-details',
    }));
    const provider = new LastFmTagProvider('secret-key', fetchImplementation, telemetry);

    await expect(provider.find({ artistName: 'Example Artist', musicBrainzId: null }))
      .rejects.toThrow('Last.fm returned an API error (10)');
    expect(fetchImplementation).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({ thirdParty: expect.objectContaining({
      provider: 'lastfm', operation: 'artist-top-tags-parse', outcome: 'failure',
      status: 200, reason: 'provider_error',
    }) }, expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret-key|private-provider-details/);
  });

  it.each([
    ['missing envelope', {}],
    ['null body', null],
    ['array body', []],
    ['missing tags', { toptags: {} }],
    ['wrong tags type', { toptags: { tag: 'unavailable' } }],
    ['invalid item in a partial list', { toptags: { tag: [{ name: 'Rock', count: 90 }, null] } }],
    ['missing count', { toptags: { tag: [{ name: 'Rock' }] } }],
    ['blank count', { toptags: { tag: [{ name: 'Rock', count: '' }] } }],
    ['boolean count', { toptags: { tag: [{ name: 'Rock', count: true }] } }],
    ['negative count', { toptags: { tag: [{ name: 'Rock', count: -1 }] } }],
    ['nonnumeric count', { toptags: { tag: [{ name: 'Rock', count: 'unavailable' }] } }],
    ['blank name', { toptags: { tag: [{ name: ' ', count: 90 }] } }],
  ])('does not treat %s as a successful empty result', async (_label, body) => {
    const provider = new LastFmTagProvider('test-key', vi.fn(async () => Response.json(body)));
    await expect(provider.find({ artistName: 'Example Artist', musicBrainzId: null }))
      .rejects.toThrow('Last.fm returned an invalid tags response');
  });

  it('rejects truncated JSON without leaking response contents', async () => {
    const provider = new LastFmTagProvider('test-key', vi.fn(async () => new Response('{"private')));
    await expect(provider.find({ artistName: 'Example Artist', musicBrainzId: null }))
      .rejects.toThrow('Last.fm returned an invalid tags response');
  });

  it('accepts a validated empty list and valid zero-weight tags', async () => {
    const fetchImplementation = vi.fn()
      .mockResolvedValueOnce(Response.json({ toptags: { tag: [] } }))
      .mockResolvedValueOnce(Response.json({ toptags: { tag: [
        { name: 'Zero', count: '0' }, { name: ' Rock ', count: '90' },
      ] } }));
    const provider = new LastFmTagProvider('test-key', fetchImplementation);
    const input = { artistName: 'Example Artist', musicBrainzId: null };
    await expect(provider.find(input)).resolves.toEqual([]);
    await expect(provider.find(input)).resolves.toEqual([{ name: 'Rock', score: 90 }]);
  });

  it('keeps an HTTP 403 as failure without retrying or parsing it as absence', async () => {
    const fetchImplementation = vi.fn(async () => new Response('private denial', { status: 403 }));
    const provider = new LastFmTagProvider('test-key', fetchImplementation);
    await expect(provider.find({ artistName: 'Example Artist', musicBrainzId: null }))
      .rejects.toThrow('Last.fm returned HTTP 403');
    expect(fetchImplementation).toHaveBeenCalledTimes(1);
  });

  it('ignores untrusted error text and does not return tags bundled with an error', async () => {
    const provider = new LastFmTagProvider('test-key', vi.fn(async () => Response.json({
      error: 'private denial', message: 'private denial',
      toptags: { tag: [{ name: 'Rock', count: 90 }] },
    })));
    await expect(provider.find({ artistName: 'Example Artist', musicBrainzId: null }))
      .rejects.toThrow(/^Last.fm returned an API error$/);
  });
});
