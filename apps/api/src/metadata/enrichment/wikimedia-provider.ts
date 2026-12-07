import {z} from 'zod';
import {SaxesParser} from 'saxes';
import type {ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import {confirmedArtistId,type EnrichmentRequest,type MetadataObservation,type MetadataProvider,type Provenance,type ImageLocator} from './contracts.js';
import {metadataJson,MetadataRequestError} from './metadata-http.js';
import type {BiographyTranslator} from './biography-translation.js';

const text=z.string().trim().min(1).max(4000),qid=z.string().regex(/^Q[1-9][0-9]{0,14}$/);
const photoClaim=z.object({rank:z.enum(['normal','preferred','deprecated']),mainsnak:z.object({
  snaktype:z.enum(['value','somevalue','novalue']),datavalue:z.object({value:text}).optional()})});
const entitySchema=z.object({id:qid,type:z.literal('item'),sitelinks:z.record(z.string(),z.object({title:text})),
  claims:z.object({P18:z.array(photoClaim).max(100).optional()})});
type Entity=z.infer<typeof entitySchema>;
const summarySchema=z.object({type:z.string(),wikibase_item:qid,lang:z.string().regex(/^[a-z]{2,3}$/),title:text,
  revision:z.string().regex(/^[1-9][0-9]*$/),extract:z.string().max(200000)});
const creditField=z.object({value:z.string().max(100000)}).optional().catch(undefined);
const imageInfoSchema=z.object({url:text,thumburl:text.optional(),thumbmime:z.string().optional(),mime:z.string(),
  thumbwidth:z.number().int().positive().optional(),thumbheight:z.number().int().positive().optional(),
  width:z.number().int().positive(),height:z.number().int().positive(),size:z.number().int().positive(),
  extmetadata:z.object({Artist:creditField,Attribution:creditField,LicenseUrl:creditField,LicenseShortName:creditField}).catch({})});
const imageSchema=z.object({query:z.object({pages:z.array(z.object({title:text,missing:z.boolean().optional(),
  imageinfo:z.array(z.unknown()).max(1).optional()})).min(1).max(8)})});
const supported=['biography','image'] as const;
export const wikimediaImageHosts=['upload.wikimedia.org','thumb.wikimedia.org'] as const;
type Capability=typeof supported[number];

/** Exact reviewed Wikidata entity; Wikipedia text and Commons files keep separate
 * licenses. No name search, arbitrary endpoint, original-image size escalation or
 * provider HTML rendered in clients. The image loader validates the bytes later.
 */
export class WikimediaMetadataProvider implements MetadataProvider {
  public readonly id='wikimedia';
  public readonly capabilities=supported;
  public readonly identityRequirements={biography:{namespace:'wikidata',kind:'artist'},image:{namespace:'wikidata',kind:'artist'}} as const;
  public constructor(private readonly fetchImplementation:typeof fetch=fetch,private readonly telemetry?:ThirdPartyTelemetry,
    private readonly translator?:BiographyTranslator){}

  public async observe(request:EnrichmentRequest):Promise<readonly MetadataObservation[]>{
    request.signal?.throwIfAborted();
    const capabilities=supported.filter(c=>request.capabilities.includes(c));if(!capabilities.length)return [];
    const id=confirmedArtistId(request.artist,'wikidata');
    if(!id||!qid.safeParse(id).success)return capabilities.map(capability=>({capability,result:{status:'unresolved',reason:'identity_required'}}));
    let entity:Entity;
    try{
      const body=await this.get(`https://www.wikidata.org/wiki/Special:EntityData/${id}.json`,'artist-entity',request);
      const parsed=z.object({entities:z.record(z.string(),entitySchema)}).safeParse(body);
      if(!parsed.success||Object.keys(parsed.data.entities).length!==1||parsed.data.entities[id]?.id!==id)throw new MetadataRequestError('invalid_response');
      entity=parsed.data.entities[id]!;
    }catch(e){return capabilities.map(capability=>this.failure(capability,e,request));}
    const result:MetadataObservation[]=[];
    for(const capability of capabilities){
      try{result.push(capability==='biography'?await this.biography(entity,request):await this.image(entity,request));}
      catch(e){result.push(this.failure(capability,e,request));}
    }return result;
  }

  private async biography(entity:Entity,request:EnrichmentRequest):Promise<MetadataObservation>{
    const originalLanguages:string[]=[...new Set(request.languages.filter(l=>l==='es'||l==='en'))];
    // Source ordering is explicit and reproducible, not an inference from an
    // artist's nationality or the apparent quality/length of an article.
    const fallbackLanguages=this.translator&&originalLanguages.includes('en')?Object.keys(entity.sitelinks)
      .filter(key=>/^[a-z]{2,3}wiki$/.test(key)).map(key=>key.slice(0,-4))
      .filter(language=>!originalLanguages.includes(language)&&this.translator!.supportsLanguage(language)).sort():[];
    for(const language of [...originalLanguages,...fallbackLanguages]){
      const page=entity.sitelinks[`${language}wiki`];if(!page)continue;
      const parsed=summarySchema.safeParse(await this.get(`https://${language}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(page.title)}`,'artist-biography',request));
      if(!parsed.success)throw new MetadataRequestError('invalid_response',null,'wikipedia_summary_schema');
      // The Norwegian Wikipedia project is "no", but its REST summaries
      // declare Bokmål ("nb"). This is a known project/content-code mapping,
      // not permission to accept unrelated languages or redirected identities.
      if(parsed.data.lang!==language&&!(language==='no'&&parsed.data.lang==='nb'))
        throw new MetadataRequestError('invalid_response',null,'wikipedia_summary_language');
      if(parsed.data.wikibase_item!==entity.id)return {capability:'biography',result:{status:'unresolved',reason:'link_redirect'}};
      const summary=parsed.data;
      if(summary.type==='disambiguation')return {capability:'biography',result:{status:'unresolved',reason:'ambiguous'}};
      if(summary.type!=='standard')throw new MetadataRequestError('invalid_response',null,'wikipedia_summary_type');
      if(!summary.extract.trim())continue;
      const url=new URL(`https://${language}.wikipedia.org/w/index.php`);
      url.search=new URLSearchParams({title:summary.title,oldid:summary.revision}).toString();
      const translated=!originalLanguages.includes(language)?await this.translator!.translate({entityId:entity.id,language:summary.lang,
        title:summary.title,revision:summary.revision,url:url.href,text:summary.extract.trim()},request):null;
      const observation:MetadataObservation={capability:'biography',result:{status:'found',value:{text:translated?.text??summary.extract.trim(),
        language:translated?'en':language,url:url.href,...(translated?{translation:translated.translation}:{})},
        provenance:this.provenance([
          {name:'Wikipedia · colaboradores',url:url.href,license:'CC-BY-SA-4.0'},
          {name:'Licencia del texto',url:'https://creativecommons.org/licenses/by-sa/4.0/',license:'CC-BY-SA-4.0'},
          ...(translated?[{name:`Traducción automática · ${translated.translation.providerName}`,url:translated.translation.providerUrl,license:null}]:[]),
        ],[`wikidata:${entity.id}`,`wikipedia:${language}:${summary.revision}`,
          ...(translated?[`translation:${translated.translation.provider}:${translated.translation.sourceHash}`]:[])])}};
      if(translated&&observation.result.status==='found')observation.result.provenance.origin.providers=['wikimedia',translated.translation.provider];
      return observation;
    }
    return {capability:'biography',result:{status:'empty',provenance:this.provenance([],[`wikidata:${entity.id}:no-supported-text`])}};
  }

  private async image(entity:Entity,request:EnrichmentRequest):Promise<MetadataObservation>{
    const claims=(entity.claims.P18??[]).filter(c=>c.rank!=='deprecated');
    const preferred=claims.filter(c=>c.rank==='preferred'),choices=preferred.length?preferred:claims;
    if(choices.some(c=>c.mainsnak.snaktype==='somevalue'))return {capability:'image',result:{status:'unresolved',reason:'incomplete'}};
    const filenames=[...new Set(choices.filter(c=>c.mainsnak.snaktype==='value').map(c=>c.mainsnak.datavalue?.value))];
    if(!filenames.length)return {capability:'image',result:{status:'empty',provenance:this.provenance([],[`wikidata:${entity.id}:no-image`])}};
    return this.imagesFromFiles(filenames,request,[`wikidata:${entity.id}:P18`]);
  }
  /** Explicit Commons relationships can supply filenames without a Wikidata ID. */
  public async imagesFromFiles(filenames:readonly (string|undefined)[],request:EnrichmentRequest,evidence:readonly string[]):Promise<MetadataObservation>{
    // P18 is multi-valued: several photographs of one confirmed entity are not
    // competing artist identities. Bound the batch and use a locale-independent
    // order, so upstream response ordering cannot rotate the displayed photo.
    const candidates=filenames.filter((f):f is string=>!!f&&!/[\x00-\x1f|#]/.test(f)).sort().slice(0,8);
    if(!candidates.length)throw new MetadataRequestError('invalid_response');
    const url=new URL('https://commons.wikimedia.org/w/api.php');
    url.search=new URLSearchParams({action:'query',format:'json',formatversion:'2',prop:'imageinfo',titles:candidates.map(f=>`File:${f}`).join('|'),
      iiprop:'url|mime|size|extmetadata',iiurlwidth:'1280'}).toString();
    const parsed=imageSchema.safeParse(await this.get(url.href,'artist-image-metadata',request));
    if(!parsed.success)throw new MetadataRequestError('invalid_response');
    const normalize=(title:string)=>title.replaceAll('_',' '),pages=new Map(parsed.data.query.pages.map(p=>[normalize(p.title),p]));
    const expected=new Set(candidates.map(f=>normalize(`File:${f}`)));
    if(pages.size!==parsed.data.query.pages.length||pages.size!==expected.size||[...pages.keys()].some(t=>!expected.has(t)))
      throw new MetadataRequestError('invalid_response');
    const valid:{locator:ImageLocator;provenance:Provenance}[]=[];let unsupportedFormat=false;
    for(const filename of candidates){
    const page=pages.get(normalize(`File:${filename}`))!;
    if(page.missing||!page.imageinfo?.length)continue;
    const parsedInfo=imageInfoSchema.safeParse(page.imageinfo[0]);if(!parsedInfo.success)continue;
    const info=parsedInfo.data;
    const pageUrl=`https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title)}`;
    // Credits describe the provider's data; they do not grant or deny publication.
    // Missing, unfamiliar or malformed optional credits never suppress a photo.
    const author=attributionText(info.extmetadata.Attribution?.value)??attributionText(info.extmetadata.Artist?.value),
      license=attributionText(info.extmetadata.LicenseShortName?.value),licenseUrl=attributionUrl(info.extmetadata.LicenseUrl?.value);
    const resized=!!info.thumburl;let mediaUrl:URL;try{mediaUrl=new URL(info.thumburl??info.url);}catch{continue;}
    const width=resized?info.thumbwidth:info.width,height=resized?info.thumbheight:info.height,mime=resized?(info.thumbmime??thumbnailMime(mediaUrl)??info.mime):info.mime;
    if(!['image/jpeg','image/png','image/webp','image/gif','image/avif'].includes(mime)){unsupportedFormat=true;continue;}
    if(!width||!height||width*height>16000000
      ||(!resized&&info.size>12*1024*1024)||mediaUrl.protocol!=='https:'||!wikimediaImageHosts.some(host=>host===mediaUrl.hostname)
      ||!mediaUrl.pathname.startsWith('/wikipedia/commons/')||mediaUrl.username||mediaUrl.password||mediaUrl.port||mediaUrl.hash)
      continue;
    // Commons may add tracking parameters; they are unrelated to image identity.
    mediaUrl.search='';
    valid.push({locator:{kind:'remote-image',url:mediaUrl.href},provenance:this.provenance([
        {name:`Wikimedia Commons${author?' · '+author:''}${resized?' · redimensionada':''}`,url:pageUrl,license},
        ...(licenseUrl?[{name:'Licencia de la imagen',url:licenseUrl,license}]:[]),
      ],[...evidence,`commons:${page.title}`,'selection:commons-p18-v3'])});
    }
    if(valid.length){const first=valid[0]!;return {capability:'image',result:{status:'found',
      value:{locator:first.locator,alternatives:valid.slice(1)},provenance:first.provenance}};}
    if(unsupportedFormat)return {capability:'image',result:{status:'unresolved',reason:'unsupported_image'}};
    if(parsed.data.query.pages.some(p=>p.imageinfo?.length))throw new MetadataRequestError('invalid_response');
    return {capability:'image',result:{status:'unresolved',reason:'incomplete'}};
  }

  private provenance(attribution:Provenance['attribution'],evidence:string[]):Provenance{
    return {provider:this.id,observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:[this.id],evidence},attribution,persistence:'allowed'};
  }
  private get(url:string,operation:string,request:EnrichmentRequest){return metadataJson(this.fetchImplementation,new URL(url),
    {accept:'application/json','user-agent':'Hirmos/0.1 (https://github.com/Rigo85/hirmos)'},
    {provider:this.id,operation,deadlineAt:request.deadlineAt,signal:request.signal,telemetry:this.telemetry});}
  private failure(capability:Capability,error:unknown,request:EnrichmentRequest):MetadataObservation{
    request.signal?.throwIfAborted();
    return {capability,result:{status:'failed',reason:error instanceof MetadataRequestError?error.reason:'invalid_response',
      retryAt:error instanceof MetadataRequestError?error.retryAt:null,...(error instanceof MetadataRequestError&&error.diagnostic?{diagnostic:error.diagnostic}:{})}};
  }
}

function attributionUrl(value:string|undefined):string|null{
  if(!value||value.length>4000)return null;
  try{const url=new URL(value);return ['https:','http:'].includes(url.protocol)&&!url.username&&!url.password?url.href:null;}catch{return null;}
}
function attributionText(html:string|undefined):string|null{
  if(!html||html.length>20000)return null;
  let result='',invalid=false,ignored=0;
  const parser=new SaxesParser({fragment:true});
  parser.on('error',()=>{invalid=true;});parser.on('doctype',()=>{invalid=true;});
  parser.on('opentag',t=>{if(ignored||['script','style'].includes(t.name.toLowerCase()))ignored++;});
  parser.on('closetag',()=>{if(ignored)ignored--;});
  parser.on('text',value=>{if(!ignored)result+=value;});
  try{parser.write(html.replaceAll('&nbsp;',' ')).close();}catch{return null;}
  result=result.replace(/\s+/g,' ').trim();return !invalid&&result.length>0&&result.length<1000?result:null;
}

function thumbnailMime(url:URL):string|undefined{
 const extension=url.pathname.toLowerCase().match(/\.(jpe?g|png|webp|gif|avif)$/)?.[1];
 return extension?({jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif',avif:'image/avif'} as Record<string,string>)[extension]:undefined;
}
