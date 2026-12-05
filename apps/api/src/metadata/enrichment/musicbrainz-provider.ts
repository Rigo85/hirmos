import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import type {ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import {confirmedArtistId,type EnrichmentRequest,type MetadataObservation,type MetadataProvider,type Provenance} from './contracts.js';
import {metadataJson,MetadataRequestError} from './metadata-http.js';
import {settleWithSignal} from './provider-registry.js';
import {parseRetryAfter} from '../../integrations/third-party-request.js';

const mbid=z.string().uuid();
const schema=z.object({id:mbid,genres:z.array(z.object({name:z.string().trim().min(1).max(4000),
  count:z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)})).max(500)});

/** In-process fallback for isolated callers/tests. Hosted runtimes inject the
 * durable database gate shared by identity, genres and legacy lookups. */
export const musicBrainzIntervalMs=1500;
export interface MusicBrainzRequestGate {
  fetch(implementation:typeof fetch,input:RequestInfo|URL,init?:RequestInit):Promise<Response>;
}
export class MusicBrainzRateGate implements MusicBrainzRequestGate {
  private tail:Promise<unknown>=Promise.resolve();
  private nextAt=0;
  public async fetch(implementation:typeof fetch,input:RequestInfo|URL,init?:RequestInit):Promise<Response>{
    const signal=init?.signal??undefined;
    const pending=this.tail.then(async()=>{
      signal?.throwIfAborted();
      while(this.nextAt>Date.now())await delay(this.nextAt-Date.now(),undefined,{signal});
      signal?.throwIfAborted();this.nextAt=Date.now()+musicBrainzIntervalMs;
      const responsePromise=implementation(input,init);
      // Anchor after invoking the transport as well: synchronous setup must not
      // consume even a millisecond of the minimum interval between invocations.
      this.nextAt=Math.max(this.nextAt,Date.now()+musicBrainzIntervalMs);
      const response=await responsePromise;
      const retry=parseRetryAfter(response.headers.get('retry-after'));
      if(retry!==null)this.nextAt=Math.max(this.nextAt,Date.now()+retry);
      return response;
    });
    this.tail=pending.catch(()=>undefined);
    return signal?settleWithSignal(pending,signal):pending;
  }
}
export const musicBrainzProcessGate=new MusicBrainzRateGate();

/** Exact, reviewed identity only. No first-name-match fallback. */
export class MusicBrainzMetadataProvider implements MetadataProvider {
  public readonly id='musicbrainz';
  public readonly capabilities=['genres'] as const;
  public readonly identityRequirements={genres:{namespace:'musicbrainz',kind:'artist'}} as const;
  public constructor(private readonly fetchImplementation:typeof fetch=fetch,
    private readonly telemetry?:ThirdPartyTelemetry,private readonly gate:MusicBrainzRequestGate=musicBrainzProcessGate){}

  public async observe(request:EnrichmentRequest):Promise<readonly MetadataObservation[]>{
    request.signal?.throwIfAborted();if(!request.capabilities.includes('genres'))return [];
    const artistId=confirmedArtistId(request.artist,'musicbrainz');
    if(!artistId||!mbid.safeParse(artistId).success)return [{capability:'genres',result:{status:'unresolved',reason:'identity_required'}}];
    const started=Date.now();
    try {
      const body=await metadataJson((input,init)=>this.gate.fetch(this.fetchImplementation,input,init),
        new URL(`https://musicbrainz.org/ws/2/artist/${artistId}?inc=genres&fmt=json`),
        {accept:'application/json','user-agent':'Hirmos/0.1 (https://github.com/Rigo85/hirmos)'},
        {provider:this.id,operation:'artist-genres',signal:request.signal,deadlineAt:request.deadlineAt,telemetry:this.telemetry});
      const parsed=schema.safeParse(body);
      if(!parsed.success||parsed.data.id!==artistId)throw new MetadataRequestError('invalid_response');
      const names=new Set<string>();
      for(const genre of parsed.data.genres){
        const key=genre.name.normalize('NFKC').toLowerCase();
        if(names.has(key))throw new MetadataRequestError('invalid_response');names.add(key);
      }
      // Negative/zero votes do not support a genre. Missing/malformed data is an error.
      const value=parsed.data.genres.filter(g=>g.count>0).map(g=>({name:g.name,score:g.count}));
      const provenance:Provenance={provider:this.id,observedAt:new Date().toISOString(),
        origin:{certainty:'declared',providers:[this.id],evidence:['musicbrainz-artist-genres-api']},
        attribution:[{name:'MusicBrainz',url:`https://musicbrainz.org/artist/${artistId}`,license:'CC-BY-NC-SA-3.0'}],
        persistence:'allowed'};
      return [{capability:'genres',result:value.length?{status:'found',value,provenance}:{status:'empty',provenance}}];
    }catch(error){
      request.signal?.throwIfAborted();if(!(error instanceof MetadataRequestError))throw error;
      this.telemetry?.record({provider:this.id,operation:'artist-genres-result',attempt:1,maxAttempts:1,
        elapsedMs:Date.now()-started,outcome:'failure',reason:error.reason==='invalid_response'?'invalid_response':'provider_error'});
      return [{capability:'genres',result:{status:'failed',reason:error.reason,retryAt:error.retryAt}}];
    }
  }
}
