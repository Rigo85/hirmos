import {LocalWorkError} from '../../integrations/local-work-error.js';
import {z} from 'zod';
import type {ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import {confirmedArtistId,type EnrichmentRequest,type MetadataObservation,type MetadataProvider,type Provenance} from './contracts.js';
import {metadataJson,MetadataRequestError} from './metadata-http.js';
import {MusicBrainzSqlError} from './musicbrainz-sql-session.js';

// Versioned model, not a name search. Changes require a provider configuration revision.
export const listenBrainzSimilarityAlgorithm='session_based_days_9000_session_300_contribution_5_threshold_15_limit_50_skip_30';
const rowSchema=z.object({artist_mbid:z.uuid(),reference_mbid:z.uuid().nullish(),name:z.string().trim().max(4000).nullish(),
  score:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)});
const rows=z.array(rowSchema).max(1000);
export type RelatedNames=(request:EnrichmentRequest,ids:string[])=>Promise<{generation:string;names:Map<string,string>}>;

/** Public ListenBrainz-derived similarity; local identity resolution belongs to
 * RelatedRepository. Names are display evidence and never create catalog artists.
 */
export class ListenBrainzRelatedProvider implements MetadataProvider {
  public readonly id='listenbrainz-related';
  public readonly capabilities=['related'] as const;
  public readonly identityRequirements={related:{namespace:'musicbrainz',kind:'artist'}} as const;
  public constructor(private readonly fetchImplementation:typeof fetch=fetch,private readonly telemetry?:ThirdPartyTelemetry,private readonly names?:RelatedNames){}
  public async observe(request:EnrichmentRequest):Promise<readonly MetadataObservation[]>{
    request.signal?.throwIfAborted();if(!request.capabilities.includes('related'))return [];
    const id=confirmedArtistId(request.artist,'musicbrainz');
    if(!id||!z.uuid().safeParse(id).success)return [{capability:'related',result:{status:'unresolved',reason:'identity_required'}}];
    const started=Date.now();
    try{
      const url=new URL('https://labs.api.listenbrainz.org/similar-artists/json');
      url.search=new URLSearchParams({artist_mbids:id,algorithm:listenBrainzSimilarityAlgorithm}).toString();
      const parsed=rows.safeParse(await metadataJson(this.fetchImplementation,url,
        {accept:'application/json','user-agent':'Hirmos/0.1 (https://github.com/Rigo85/hirmos)'},
        {provider:this.id,operation:'similar-artists',deadlineAt:request.deadlineAt,signal:request.signal,telemetry:this.telemetry}));
      if(!parsed.success){const issue=parsed.error.issues[0],field=issue?.path.find(p=>typeof p==='string');
        const allowed=new Set(Object.keys(rowSchema.shape));
        throw new MetadataRequestError('invalid_response',null,'lb-related-schema-'+(typeof field==='string'&&allowed.has(field)?field:'root'),typeof issue?.path[0]==='number'?issue.path[0]:undefined);}
      const foreign=parsed.data.findIndex(r=>r.reference_mbid!=null&&r.reference_mbid!==id);
      if(foreign>=0)throw new MetadataRequestError('invalid_response',null,'lb-related-reference',foreign);
      let previous=Infinity;const seen=new Set<string>();
      for(const [index,row] of parsed.data.entries()){if(row.score>previous||seen.has(row.artist_mbid))throw new MetadataRequestError('invalid_response',null,'lb-related-order',index);
        previous=row.score;seen.add(row.artist_mbid);}
      const missing=parsed.data.filter(r=>!r.name).map(r=>r.artist_mbid);
      const resolved=missing.length&&this.names?await this.names(request,missing):null;
      const discarded:number[]=[],missingReferences:number[]=[];
      const value=parsed.data.flatMap((r,index)=>{
        if(r.reference_mbid==null)missingReferences.push(index);
        const name=r.name||resolved?.names.get(r.artist_mbid);
        if(!name){discarded.push(index);return [];}
        return r.artist_mbid!==id&&r.score>0?[{reference:{namespace:'musicbrainz',kind:'artist' as const,id:r.artist_mbid},name}]:[];
      });
      const provenance:Provenance={provider:this.id,observedAt:new Date().toISOString(),
        origin:{certainty:'declared',providers:['listenbrainz'],evidence:[`similar-artists:${listenBrainzSimilarityAlgorithm}`,
          ...missingReferences.map(i=>`related-single-seed-null-reference:${i}`),...discarded.map(i=>`related-discarded-missing-name:${i}`),
          ...(resolved?[`musicbrainz-sql:${resolved.generation}`]:[])]},
        attribution:[{name:'ListenBrainz',url:'https://listenbrainz.org/',license:'CC0-1.0'},
          {name:'Licencia de los datos',url:'https://creativecommons.org/publicdomain/zero/1.0/',license:'CC0-1.0'}],persistence:'allowed'};
      return [{capability:'related',result:value.length?{status:'found',value,provenance}:discarded.length?{status:'unresolved',reason:'incomplete'}:{status:'empty',provenance}}];
    }catch(e){request.signal?.throwIfAborted();if(e instanceof LocalWorkError)throw e;
      const diagnostic=e instanceof MetadataRequestError?(e.diagnostic==='json'?'lb-related-json':e.diagnostic):undefined;
      this.telemetry?.record({provider:this.id,operation:'similar-artists-result',attempt:1,maxAttempts:1,elapsedMs:Date.now()-started,outcome:'failure',reason:'provider_error',diagnostic,row:e instanceof MetadataRequestError?e.row:undefined});
      return [{capability:'related',result:{status:'failed',
      reason:e instanceof MetadataRequestError?e.reason:e instanceof MusicBrainzSqlError?'temporary':'invalid_response',retryAt:e instanceof MetadataRequestError?e.retryAt:null,...(diagnostic?{diagnostic}:{})}}];}
  }
}
