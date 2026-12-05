import {z} from 'zod';
import {SaxesParser} from 'saxes';
import type {ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import {confirmedArtistId,type EnrichmentRequest,type MetadataObservation,type MetadataProvider,type Provenance} from './contracts.js';
import {metadataJson,MetadataRequestError} from './metadata-http.js';
import {musicBrainzProcessGate,type MusicBrainzRequestGate} from './musicbrainz-provider.js';
import {wikimediaImageHosts} from './wikimedia-provider.js';

const extract=z.object({wikipediaExtract:z.object({content:z.string().max(200000),language:z.string(),url:z.string().max(4000)}).nullable()});
const image=z.object({image:z.object({thumb_url:z.string().max(4000),page_url:z.string().max(4000)}).nullable()});
const capabilities=['biography','image'] as const;
/** Isolates MusicBrainz web JSON routes from the domain. No HTML is rendered,
 * no scraping of unrelated artwork, no synthetic Wikidata confirmation. */
export class MusicBrainzResolvedProvider implements MetadataProvider {
  readonly id='musicbrainz-resolved';readonly capabilities=capabilities;
  readonly identityRequirements={biography:{namespace:'musicbrainz',kind:'artist'},image:{namespace:'musicbrainz',kind:'artist'}} as const;
  constructor(private readonly fetcher:typeof fetch=fetch,private readonly telemetry?:ThirdPartyTelemetry,
    private readonly gate:MusicBrainzRequestGate=musicBrainzProcessGate){}
  async observe(request:EnrichmentRequest):Promise<readonly MetadataObservation[]>{
    const selected=capabilities.filter(c=>request.capabilities.includes(c)),id=confirmedArtistId(request.artist,'musicbrainz');
    if(!id||!z.string().uuid().safeParse(id).success)return selected.map(capability=>({capability,result:{status:'unresolved',reason:'identity_required'}}));
    const results:MetadataObservation[]=[];
    for(const capability of selected){
      request.signal?.throwIfAborted();
      try{
        const endpoint=`https://musicbrainz.org/artist/${id}/${capability==='image'?'commons-image':'wikipedia-extract'}`;
        const body=await metadataJson((input,init)=>this.gate.fetch(this.fetcher,input,init),new URL(endpoint),
          {accept:'application/json','accept-language':'en','user-agent':'Hirmos/0.1 (https://github.com/Rigo85/hirmos)'},
          {provider:this.id,operation:capability,deadlineAt:request.deadlineAt,signal:request.signal,telemetry:this.telemetry});
        if(capability==='biography'){
          const parsed=extract.safeParse(body);if(!parsed.success)throw new MetadataRequestError('invalid_response');
          const value=parsed.data.wikipediaExtract;
          if(value===null){results.push({capability,result:{status:'empty',provenance:this.provenance('wikipedia',endpoint,[])}});continue;}
          const url=new URL(value.url);
          if(value.language!=='en'||url.hostname!=='en.wikipedia.org'){
            results.push({capability,result:{status:'unresolved',reason:'incomplete'}});continue;
          }
          if(url.protocol!=='https:'||url.username||url.password||url.port)throw new MetadataRequestError('invalid_response');
          const text=resolvedHtmlText(value.content);if(!text)throw new MetadataRequestError('invalid_response');
          results.push({capability,result:{status:'found',value:{text,language:'en',url:url.href},
            provenance:this.provenance('wikipedia',endpoint,[{name:'Wikipedia · colaboradores',url:url.href,license:'CC-BY-SA-4.0'}])}});
        }else{
          const parsed=image.safeParse(body);if(!parsed.success)throw new MetadataRequestError('invalid_response');
          const value=parsed.data.image;
          if(value===null){results.push({capability,result:{status:'empty',provenance:this.provenance('wikimedia',endpoint,[])}});continue;}
          const url=new URL(value.thumb_url.startsWith('//')?`https:${value.thumb_url}`:value.thumb_url),page=new URL(value.page_url);
          if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash||!wikimediaImageHosts.some(h=>h===url.hostname)
            ||!url.pathname.startsWith('/wikipedia/commons/')||page.protocol!=='https:'||page.hostname!=='commons.wikimedia.org'
            ||page.username||page.password||page.port)throw new MetadataRequestError('invalid_response');
          results.push({capability,result:{status:'found',value:{locator:{kind:'remote-image',url:url.href}},
            provenance:this.provenance('wikimedia',endpoint,[{name:'Wikimedia Commons · vía MusicBrainz',url:page.href,license:null}])}});
        }
      }catch(error){
        request.signal?.throwIfAborted();
        const failure={status:'failed' as const,reason:error instanceof MetadataRequestError?error.reason:'invalid_response' as const,
          retryAt:error instanceof MetadataRequestError?error.retryAt:null};
        results.push({capability,result:failure});
        if(['rate_limited','authorization','configuration','temporary'].includes(failure.reason)){
          for(const rest of selected.slice(results.length))results.push({capability:rest,result:failure});break;
        }
      }
    }return results;
  }
  private provenance(origin:string,endpoint:string,attribution:Provenance['attribution']):Provenance{
    return {provider:this.id,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['musicbrainz',origin],
      evidence:[endpoint,'musicbrainz-web-json-v1']},attribution,persistence:'allowed'};
  }
}
export function resolvedHtmlText(html:string):string|null{
  let value='',ignored=0,invalid=false;
  const parser=new SaxesParser({fragment:true});
  parser.on('error',()=>{invalid=true;});parser.on('doctype',()=>{invalid=true;});
  parser.on('opentag',tag=>{if(ignored||['script','style'].includes(tag.name.toLowerCase()))ignored++;
    else if(['p','br','div','li'].includes(tag.name.toLowerCase()))value+=' ';});
  parser.on('closetag',tag=>{if(ignored)ignored--;else if(['p','div','li'].includes(tag.name.toLowerCase()))value+=' ';});
  parser.on('text',text=>{if(!ignored)value+=text;});
  try{parser.write(html.replaceAll('&nbsp;',' ')).close();}catch{return null;}
  value=value.replace(/\s+/g,' ').trim();return invalid||!value?null:value;
}
