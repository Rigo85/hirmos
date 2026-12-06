import {z} from 'zod';
import type {ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import {confirmedArtistId,type EnrichmentRequest,type MetadataObservation,type MetadataProvider,type Provenance} from './contracts.js';
import {metadataJson,MetadataRequestError} from './metadata-http.js';
import {WikimediaMetadataProvider} from './wikimedia-provider.js';
import {verifyWikidataArtistLink} from './wikidata-artist-link.js';
import {wikidataViaDiscogs} from './wikidata-discogs-link.js';
import type {BiographyTranslator} from './biography-translation.js';
const relation=z.object({type:z.string(),ended:z.boolean().optional(),url:z.object({resource:z.string()}).optional()});
const capabilities=['biography','image'] as const;
/** Relations captured with SQL identity are the only source of MB links. */
export class MusicBrainzLinksProvider implements MetadataProvider {
  readonly id='musicbrainz-links';readonly capabilities=capabilities;
  readonly identityRequirements={biography:{namespace:'musicbrainz',kind:'artist'},image:{namespace:'musicbrainz',kind:'artist'}} as const;
  constructor(private readonly fetcher:typeof fetch=fetch,private readonly telemetry?:ThirdPartyTelemetry,
    private readonly localLinks?:(request:EnrichmentRequest,id:string)=>Promise<{generation:string;links:{type:string;ended:boolean;url:{resource:string}}[]}|null>,
    private readonly translator?:BiographyTranslator){}
  async observe(request:EnrichmentRequest):Promise<readonly MetadataObservation[]>{
    const selected=capabilities.filter(c=>request.capabilities.includes(c)),id=confirmedArtistId(request.artist,'musicbrainz');
    if(!id||!z.string().uuid().safeParse(id).success)return selected.map(capability=>({capability,result:{status:'unresolved',reason:'identity_required'}}));
    const get=(url:string,operation:string)=>metadataJson(this.fetcher,
      new URL(url),{accept:'application/json','user-agent':'Hirmos/0.1 (https://github.com/Rigo85/hirmos)'},
      {provider:this.id,operation,deadlineAt:request.deadlineAt,signal:request.signal,telemetry:this.telemetry});
    const failure=(error:unknown)=>{request.signal?.throwIfAborted();return {status:'failed' as const,
      reason:error instanceof MetadataRequestError?error.reason:'invalid_response' as const,retryAt:error instanceof MetadataRequestError?error.retryAt:null,
      ...(error instanceof MetadataRequestError&&error.diagnostic?{diagnostic:error.diagnostic}:{})};};
    let links:z.infer<typeof relation>[],generation:string|undefined;
    try{
      const local=await this.localLinks?.(request,id);
      if(!local)return selected.map(capability=>({capability,result:{status:'unresolved',reason:'identity_required'}}));
      generation=local.generation;
      const parsed=z.object({id:z.literal(id),relations:z.array(relation)}).safeParse({id,relations:local.links});
      if(!parsed.success)throw new MetadataRequestError('invalid_response');links=parsed.data.relations.filter(r=>!r.ended);
    }catch(error){const result=failure(error);return selected.map(capability=>({capability,result}));}
    const urls=(types:string[],host:string)=>links.filter(r=>types.includes(r.type)).flatMap(r=>{try{const u=new URL(r.url?.resource??'');
      return ['https:','http:'].includes(u.protocol)&&u.hostname===host&&!u.username&&!u.password&&!u.port&&!u.hash?[u]:[];}catch{return [];}});
    const output:MetadataObservation[]=[];
    let linked:Promise<readonly MetadataObservation[]>|undefined;
    let discovered:ReturnType<typeof wikidataViaDiscogs>|undefined;
    const viaWikidata=async(capability:typeof capabilities[number]):Promise<MetadataObservation>=>{
      const ids=[...new Set(urls(['wikidata'],'www.wikidata.org').filter(u=>!u.search&&/^\/wiki\/Q[1-9]\d*$/.test(u.pathname)).map(u=>u.pathname.slice(6)))];
      let fallback:Awaited<ReturnType<typeof wikidataViaDiscogs>>=null;
      if(!ids.length){
        const discogs=[...new Set(urls(['discogs'],'www.discogs.com').filter(u=>!u.search&&/^\/artist\/[1-9]\d*$/.test(u.pathname)).map(u=>u.pathname.slice(8)))];
        if(discogs.length===1){discovered??=wikidataViaDiscogs(discogs[0]!,{id,names:[request.artist.name,...request.artist.aliases]},get);fallback=await discovered;}
        if(discogs.length>1||fallback?.reason==='ambiguous')return {capability,result:{status:'unresolved',reason:'ambiguous'}};
        if(fallback)ids.push(fallback.id);
      }
      if(ids.length!==1)return {capability,result:ids.length?{status:'unresolved',reason:'ambiguous'}:{status:'unsupported'}};
      linked??=(async()=>{
        const qid=ids[0]!,url=`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`,body=fallback?.body??await get(url,'linked-identity');
        const verified=fallback?{accepted:true,reason:fallback.reason}:verifyWikidataArtistLink(body,qid,{id,name:request.artist.name});
        if(!verified.accepted)return selected.map(capability=>({capability,result:{status:'unresolved' as const,reason:'ambiguous' as const}}));
        // Reuse exactly the verified entity, not a second network read which can
        // have changed between identity validation and content retrieval.
        const fetcher:typeof fetch=(input,init)=>String(input)===url?Promise.resolve(Response.json(body)):this.fetcher(input,init);
        const artist={...request.artist,confirmedIdentities:[...request.artist.confirmedIdentities.filter(i=>i.reference.namespace!=='wikidata'),
          {reference:{namespace:'wikidata',kind:'artist' as const,id:qid},identityRevision:request.artist.identityRevision,evidenceIds:[`sql-link:${generation??'legacy'}:${verified.reason}`]}]};
        const observations=await new WikimediaMetadataProvider(fetcher,this.telemetry,this.translator).observe({...request,artist,capabilities:selected});
        for(const item of observations)if(item.result.status==='found'||item.result.status==='empty')
          item.result.provenance.origin.evidence=[...item.result.provenance.origin.evidence,`identity-link:${verified.reason}`];
        return observations;
      })();
      const original=(await linked).find(o=>o.capability===capability);if(!original)throw new MetadataRequestError('invalid_response');
      const observation=structuredClone(original);
      if(observation.result.status==='found'||observation.result.status==='empty'){
        const origins=observation.result.provenance.origin.providers;
        observation.result.provenance=this.provenance('wikimedia',id,observation.result.provenance.attribution,
          [...observation.result.provenance.origin.evidence,...(generation?[`musicbrainz-sql:${generation}`]:[])]);
        observation.result.provenance.origin.providers=[...new Set(['musicbrainz',...origins])];
        if(observation.capability==='image'&&observation.result.status==='found'&&observation.result.value.alternatives)
          observation.result.value.alternatives=observation.result.value.alternatives.map(a=>({...a,provenance:this.provenance('wikimedia',id,a.provenance.attribution,a.provenance.origin.evidence)}));
      }return observation;
    };
    for(const capability of selected){try{
      if(capability==='image'){
        const files=urls(['image','logo'],'commons.wikimedia.org').filter(u=>u.pathname.startsWith('/wiki/File:'))
          .map(u=>decodeURIComponent(u.pathname.slice('/wiki/File:'.length))).sort();
        if(!files.length){output.push(await viaWikidata(capability));continue;}
        const image=await new WikimediaMetadataProvider(this.fetcher,this.telemetry).imagesFromFiles(files,request,[`musicbrainz:${id}:direct-commons`]);
        if(image.capability==='image'&&(image.result.status==='found'||image.result.status==='empty')){
          image.result.provenance=this.provenance('wikimedia',id,image.result.provenance.attribution,image.result.provenance.origin.evidence);
          if(image.result.status==='found'&&image.result.value.alternatives)image.result.value.alternatives=image.result.value.alternatives.map(a=>({
            ...a,provenance:this.provenance('wikimedia',id,a.provenance.attribution,a.provenance.origin.evidence)}));
        }
        if(image.result.status==='empty'||image.result.status==='unresolved'&&image.result.reason==='incomplete'){
          // A missing direct Commons file does not exhaust the confirmed
          // artist's image sources. Keep the same verified identity chain.
          const fallback=await viaWikidata(capability);
          output.push(fallback.result.status==='unsupported'?image:fallback);
        }else output.push(image);
      }else{
        const pages=[...new Set(urls(['wikipedia'],'en.wikipedia.org').filter(u=>u.pathname.startsWith('/wiki/')).map(u=>decodeURIComponent(u.pathname.slice(6))))];
        if(pages.length!==1){output.push(pages.length?{capability,result:{status:'unresolved',reason:'ambiguous'}}:await viaWikidata(capability));continue;}
        const parsed=z.object({type:z.string(),lang:z.string(),extract:z.string().max(200000),title:z.string(),revision:z.string().regex(/^\d+$/)}).safeParse(
          await get(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pages[0]!)}`,'linked-biography'));
        if(!parsed.success||parsed.data.lang!=='en'||parsed.data.type!=='standard'||!parsed.data.extract.trim())throw new MetadataRequestError('invalid_response');
        const p=parsed.data,url=new URL('https://en.wikipedia.org/w/index.php');url.search=new URLSearchParams({title:p.title,oldid:p.revision}).toString();
        output.push({capability,result:{status:'found',value:{text:p.extract.trim(),language:'en',url:url.href},provenance:this.provenance('wikipedia',id,
          [{name:'Wikipedia · colaboradores',url:url.href,license:'CC-BY-SA-4.0'}],[`wikipedia:en:${p.revision}`])}});
      }
    }catch(error){const result=failure(error);output.push({capability,result});
      if(result.reason==='rate_limited'||result.reason==='temporary'){for(const rest of selected.slice(output.length))output.push({capability:rest,result});break;}}
    }
    if(generation)for(const item of output)if(item.result.status==='found'||item.result.status==='empty'){
      const marker=`musicbrainz-sql:${generation}`;
      if(!item.result.provenance.origin.evidence.includes(marker))item.result.provenance.origin.evidence=[...item.result.provenance.origin.evidence,marker];
      if(item.capability==='image'&&item.result.status==='found')for(const alternative of item.result.value.alternatives??[])
        if(!alternative.provenance.origin.evidence.includes(marker))alternative.provenance.origin.evidence=[...alternative.provenance.origin.evidence,marker];
    }
    return output;
  }
  private provenance(origin:string,id:string,attribution:Provenance['attribution'],evidence:readonly string[]):Provenance{
    return {provider:this.id,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['musicbrainz',origin],
      evidence:[`musicbrainz:${id}:url-rels`,...evidence]},attribution,persistence:'allowed'};
  }
}
