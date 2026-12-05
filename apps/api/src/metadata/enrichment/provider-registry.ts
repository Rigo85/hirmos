import { assertArtistContext, metadataCapabilities, type EnrichmentRequest,
  type MetadataObservation, type MetadataProvider } from './contracts.js';

/** In-process registry; no dynamic imports, brand union or provider-owned SQL. */
export class MetadataProviderRegistry {
  private readonly providers = new Map<string, { provider: MetadataProvider; enabled: boolean }>();
  private readonly blocks = new Map<string, { revision: string; result: Extract<MetadataObservation['result'], { status: 'failed' }> }>();
  private readonly revisions = new Map<string, string>();

  public register(provider: MetadataProvider, enabled = true): void {
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(provider.id) || this.providers.has(provider.id)
      || !provider.capabilities.length || new Set(provider.capabilities).size !== provider.capabilities.length
      || provider.capabilities.some((capability) => !metadataCapabilities.includes(capability))
      || Object.entries(provider.identityRequirements ?? {}).some(([capability, requirement]) =>
        !provider.capabilities.includes(capability as typeof metadataCapabilities[number])
        || requirement?.kind !== 'artist' || !/^[a-z][a-z0-9-]{1,63}$/.test(requirement.namespace))) {
      throw new Error('Invalid or duplicate metadata provider registration');
    }
    this.providers.set(provider.id, { provider, enabled });
  }

  public async observe(id: string, request: EnrichmentRequest): Promise<readonly MetadataObservation[]> {
    assertArtistContext(request.artist);
    request.signal?.throwIfAborted();
    const registered = this.providers.get(id);
    if (!registered) throw new Error('Metadata provider is not registered');
    const { provider, enabled } = registered;
    const renewable=provider.execution==='local-sql'&&request.deadlineAt===Infinity;
    if ((!Number.isFinite(request.deadlineAt)&&!renewable) || !request.providerRevision
      || new Set(request.capabilities).size !== request.capabilities.length
      || request.capabilities.some((capability) => !metadataCapabilities.includes(capability))) {
      throw new Error('Invalid enrichment request');
    }
    if (!enabled) return request.capabilities.map((capability) => ({ capability, result: { status: 'disabled' } }));
    const supported = request.capabilities.filter((capability) => provider.capabilities.includes(capability));
    if (!supported.length) return request.capabilities.map((capability) => ({ capability, result: { status: 'unsupported' } }));
    const key = JSON.stringify([id, request.artist.sourceId]);
    this.revisions.set(key, request.providerRevision);
    const blocked = this.blocks.get(key);
    if (blocked && blocked.revision === request.providerRevision
      && (['authorization', 'configuration'].includes(blocked.result.reason)
        || (blocked.result.retryAt !== null && blocked.result.retryAt > Date.now()))) {
      return request.capabilities.map((capability) => ({ capability,
        result: supported.includes(capability) ? blocked.result : { status: 'unsupported' } }));
    }
    const remaining = request.deadlineAt - Date.now();
    if (remaining <= 0) return request.capabilities.map((capability) => ({ capability,
      result: supported.includes(capability) ? { status: 'failed', reason: 'temporary', retryAt: null } : { status: 'unsupported' } }));
    const signal = AbortSignal.any([...(request.signal ? [request.signal] : []), ...(renewable?[]:[AbortSignal.timeout(Math.ceil(remaining))])]);
    let observations: readonly MetadataObservation[];
    try {
      observations = await settleWithSignal(provider.observe({ ...request, capabilities: supported, signal }), signal);
    } catch (error) {
      request.signal?.throwIfAborted();
      if (!signal.aborted) throw error;
      return request.capabilities.map((capability) => ({ capability,
        result: supported.includes(capability) ? { status: 'failed', reason: 'temporary', retryAt: null } : { status: 'unsupported' } }));
    }
    request.signal?.throwIfAborted();
    if (signal.aborted || Date.now() >= request.deadlineAt) return request.capabilities.map((capability) => ({ capability,
      result: supported.includes(capability) ? { status: 'failed', reason: 'temporary', retryAt: null } : { status: 'unsupported' } }));
    if (observations.length !== supported.length || new Set(observations.map((item) => item.capability)).size !== supported.length
      || observations.some((item) => !supported.includes(item.capability)
        || (['found', 'empty'].includes(item.result.status) && 'provenance' in item.result
          && item.result.provenance.provider !== id))) {
      throw new Error('Metadata provider returned an invalid observation set');
    }
    const failure = observations[0]?.result;
    if (failure?.status === 'failed' && observations.every((item) => item.result.status === 'failed'
      && item.result.reason === failure.reason && item.result.retryAt === failure.retryAt)
      && (['authorization', 'configuration'].includes(failure.reason) || failure.retryAt !== null)
      && this.revisions.get(key) === request.providerRevision) {
      this.blocks.set(key, { revision: request.providerRevision, result: failure });
    }
    const byCapability = new Map(observations.map((item) => [item.capability, item]));
    return request.capabilities.map((capability) => byCapability.get(capability)
      ?? { capability, result: { status: 'unsupported' } });
  }
}

export function settleWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    promise.then((value) => { signal.removeEventListener('abort', abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', abort); reject(error); });
    if (signal.aborted) abort();
  });
}
