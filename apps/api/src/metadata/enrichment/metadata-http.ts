import {LocalWorkError} from '../../integrations/local-work-error.js';
import { fetchWithRetry, isRetryableStatus, parseRetryAfter, type ThirdPartyTelemetry } from '../../integrations/third-party-request.js';
import type { MetadataFailure } from './contracts.js';

export class MetadataRequestError extends Error {
  public constructor(public readonly reason: MetadataFailure, public readonly retryAt: number | null = null, public readonly diagnostic?:string, public readonly row?:number) {
    super(`Metadata request failed: ${reason}`);
    this.name = 'MetadataRequestError';
  }
}

/** Reads the bounded body inside the existing retry/timeout budget. */
export async function metadataJson(
  fetchImplementation: typeof fetch, url: URL, headers: Record<string, string>,
  options: { provider: string; operation: string; deadlineAt: number; signal?: AbortSignal;
    telemetry?: ThirdPartyTelemetry; maxBytes?: number; attemptTimeoutMs?:number; onBody?:(body:string)=>void },
): Promise<unknown> {
  options.signal?.throwIfAborted();
  const remaining = options.deadlineAt - Date.now();
  if (remaining <= 0) throw new MetadataRequestError('temporary');
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const attemptTimeout=options.attemptTimeoutMs??4000;
  if(!Number.isInteger(attemptTimeout)||attemptTimeout<1||attemptTimeout>10000)throw new Error('Invalid metadata request budget');
  try {
    const response = await fetchWithRetry(async (input, init) => {
      const result = await fetchImplementation(input, init);
      if (!result.ok) return result;
      if (result.status !== 200 || result.headers.has('content-range')) {
        await result.body?.cancel().catch(() => undefined);
        throw new MetadataRequestError('invalid_response');
      }
      const length = result.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
        await result.body?.cancel().catch(() => undefined);
        throw new MetadataRequestError('invalid_response');
      }
      const reader = result.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      const abortBody = () => { void reader?.cancel().catch(() => undefined); };
      init?.signal?.addEventListener('abort', abortBody, { once: true });
      try {
        if (reader) while (true) {
          init?.signal?.throwIfAborted();
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > maxBytes) throw new MetadataRequestError('invalid_response');
          chunks.push(value);
        }
      } finally {
        init?.signal?.removeEventListener('abort', abortBody);
        await reader?.cancel().catch(() => undefined);
      }
      init?.signal?.throwIfAborted();
      return new Response(Buffer.concat(chunks), { status: result.status, headers: result.headers });
    }, url, { method: 'GET', redirect: 'manual', headers }, {
      provider: options.provider, operation: options.operation, signal: options.signal,
      attemptTimeoutMs: Math.min(attemptTimeout, remaining), totalTimeoutMs: Math.min(attemptTimeout*2+2000, remaining),
      maxAttempts: 2, telemetry: options.telemetry,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const delay = parseRetryAfter(response.headers.get('retry-after'));
      throw new MetadataRequestError(response.status === 401 || response.status === 403 ? 'authorization'
        : response.status === 429 ? 'rate_limited' : isRetryableStatus(response.status) ? 'temporary' : 'permanent',
      delay === null ? null : Date.now() + delay);
    }
    const body=await response.text();options.onBody?.(body);
    try { return JSON.parse(body) as unknown; }
    catch { throw new MetadataRequestError('invalid_response',null,'json'); }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof MetadataRequestError || error instanceof LocalWorkError) throw error;
    // Never return upstream messages/URLs/authorization reflections to telemetry.
    throw new MetadataRequestError('temporary');
  }
}
