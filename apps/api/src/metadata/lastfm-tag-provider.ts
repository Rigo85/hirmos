import type { ArtistTagLookup, ArtistTagProvider, ProviderTag } from './tag-provider.js';
import { fetchWithRetry, type ThirdPartyTelemetry } from '../integrations/third-party-request.js';

export class LastFmTagProvider implements ArtistTagProvider {
  public readonly name = 'lastfm' as const;

  public constructor(
    private readonly apiKey: string,
    private readonly fetchImplementation: typeof fetch = fetch,
    private readonly telemetry?: ThirdPartyTelemetry,
  ) {}

  public async find(input: ArtistTagLookup, signal?: AbortSignal): Promise<ProviderTag[]> {
    const url = new URL('/2.0/', 'https://ws.audioscrobbler.com');
    url.search = new URLSearchParams({
      method: 'artist.getTopTags', artist: input.artistName, api_key: this.apiKey,
      format: 'json', autocorrect: '1',
    }).toString();
    const response = await fetchWithRetry(this.fetchImplementation, url, {
      headers: { accept: 'application/json' },
    }, {
      provider: this.name,
      operation: 'artist-top-tags',
      signal,
      attemptTimeoutMs: 1_500,
      totalTimeoutMs: 3_500,
      maxAttempts: 2,
      telemetry: this.telemetry,
    });
    if (!response.ok) throw new Error(`Last.fm returned HTTP ${response.status}`);
    const parseStartedAt = Date.now();
    try {
      let document: unknown;
      try {
        document = await response.json();
      } catch (error) {
        // Do not include untrusted body fragments from JSON syntax errors.
        // Network errors and cancellation retain their original classification.
        if (error instanceof SyntaxError) throw new LastFmTagResponseError('invalid_response');
        throw error;
      }
      signal?.throwIfAborted();
      return parseTags(document);
    } catch (error) {
      if (error instanceof LastFmTagResponseError) {
        this.telemetry?.record({
          provider: this.name, operation: 'artist-top-tags-parse',
          attempt: 1, maxAttempts: 1, elapsedMs: Date.now() - parseStartedAt,
          outcome: 'failure', status: response.status, reason: error.reason,
        });
      }
      throw error;
    }
  }
}

class LastFmTagResponseError extends Error {
  public constructor(
    public readonly reason: 'provider_error' | 'invalid_response',
    code?: number,
  ) {
    super(reason === 'provider_error'
      ? `Last.fm returned an API error${code === undefined ? '' : ` (${code})`}`
      : 'Last.fm returned an invalid tags response');
    this.name = 'LastFmTagResponseError';
  }
}

function parseTags(document: unknown): ProviderTag[] {
  if (!isRecord(document)) throw new LastFmTagResponseError('invalid_response');
  // HTTP 200 does not imply success. Reject error envelopes even if they also
  // contain tags, so the caller preserves historical evidence instead of [] or
  // a partial replacement. Never include provider messages or URLs in errors.
  if ('error' in document) {
    const code = typeof document.error === 'number' && Number.isSafeInteger(document.error)
      && document.error >= 0 && document.error <= 999_999 ? document.error : undefined;
    throw new LastFmTagResponseError('provider_error', code);
  }
  if (!isRecord(document.toptags) || !Array.isArray(document.toptags.tag)) {
    throw new LastFmTagResponseError('invalid_response');
  }
  const tags: ProviderTag[] = [];
  for (const item of document.toptags.tag) {
    if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()
      || (typeof item.count !== 'number' && typeof item.count !== 'string')
      || (typeof item.count === 'string' && !item.count.trim())) {
      throw new LastFmTagResponseError('invalid_response');
    }
    const score = Number(item.count);
    if (!Number.isFinite(score) || score < 0) throw new LastFmTagResponseError('invalid_response');
    if (score > 0) tags.push({ name: item.name.trim(), score });
  }
  return tags;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
