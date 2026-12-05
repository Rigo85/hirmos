import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import {confirmedArtistId,type EnrichmentRequest,type IdentityCandidate,type MetadataObservation,type MetadataProvider,type Provenance} from './contracts.js';
import {identityText,resolveArtistIdentity,artistIdentityPolicy,artistRankPolicy} from './artist-identity-resolution.js';
import {metadataJson,MetadataRequestError} from './metadata-http.js';
import {musicBrainzProcessGate,type MusicBrainzRequestGate} from './musicbrainz-provider.js';
import {verifyWikidataArtistLink,wikidataArtistLinkPolicy} from './wikidata-artist-link.js';
import {IdentityCatalogSearch,IdentitySearchBudget,IdentitySearchLimit} from './identity-catalog-search.js';
import {identityPlaceholder,specialArtist} from './identity-catalog-policy.js';
import type {ArtistSearchProgress,ArtistSearchState} from './artist-search-progress.js';

const mbid=z.string().uuid(),name=z.string().trim().min(1).max(4000),optionalText=z.string().nullable().optional();
const artist=z.object({id:mbid,name,score:z.coerce.number().min(0).max(100).optional(),
  type:optionalText,country:optionalText,disambiguation:optionalText,
  'life-span':z.object({begin:optionalText,end:optionalText}).optional(),
  aliases:z.array(z.object({name,type:optionalText,locale:optionalText,primary:z.boolean().nullable().optional()})).default([])});
const artists=z.object({count:z.number().int().nonnegative(),offset:z.number().int().nonnegative(),artists:z.array(artist).max(100)});
const detail=artist.extend({relations:z.array(z.object({type:z.string(),url:z.object({resource:z.string()}).optional()})).default([])});
const quote=(s:string)=>`"${s.replace(/[+\-!(){}\[\]^"~*?:\\/|&]/g,'\\$&')}"`;
const headers={accept:'application/json','user-agent':'Hirmos/0.1 (https://github.com/Rigo85/hirmos)'};
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');

/** Bounded search evidence; publication belongs to the domain. Catalog disambiguation is resumable and never uses a score margin.
 * Two pages per cycle; at most three overlapping passes repair unstable page boundaries.
 * A complete search requires every reported distinct ID, not just the final offset. */
export class MusicBrainzIdentityProvider implements MetadataProvider {
  public readonly id='musicbrainz-identity';
  public readonly capabilities=['identity'] as const;
  public constructor(private readonly fetchImplementation:typeof fetch=fetch,
    private readonly telemetry?:ThirdPartyTelemetry,private readonly gate:MusicBrainzRequestGate=musicBrainzProcessGate,
    private readonly progress?:ArtistSearchProgress){}
  public async observe(request:EnrichmentRequest):Promise<readonly MetadataObservation[]>{
    if(!request.capabilities.includes('identity'))return [];
    request.signal?.throwIfAborted();
    if(identityPlaceholder(request.artist.name))return [{capability:'identity',result:{status:'unresolved',reason:'placeholder'}}];
    const known=confirmedArtistId(request.artist,'musicbrainz');
    if(known&&confirmedArtistId(request.artist,'wikidata'))return [{capability:'identity',result:{status:'disabled'}}];
    const names=[...new Set([request.artist.name,...request.artist.aliases])];
    if(!known&&names.length>20)return [{capability:'identity',result:{status:'unresolved',reason:'incomplete'}}];
    const query=names.slice(0,20).map(n=>`(artist:${quote(n)} OR alias:${quote(n)})`).join(' OR ');
    const key=hash(JSON.stringify([request.artist.identityRevision,request.providerRevision,artistIdentityPolicy,query,known,request.identityCatalog]));
    const saved=await this.progress?.load(request.artist.sourceId,request.artist.preferredId,key);
    const initial=():ArtistSearchState=>({query,offset:0,total:null,seenIds:[],candidates:[],documents:[],cycles:0,
      complete:false,reason:'initial',boundaryScore:null,updatedAt:Date.now()});
    let state=saved&&Date.now()-saved.state.updatedAt<7*86400000?saved.state:initial();
    let checkpointRevision=saved?.revision??null;
    const checkpoint=async()=>{
      state.updatedAt=Date.now();
      const tooLarge=Buffer.byteLength(JSON.stringify(state))>2*1024*1024;
      if(tooLarge){
        // Preserve URLs/hashes for inspection, but never retry the same oversized
        // checkpoint forever or publish a truncated comparison as complete.
        state.candidates=[];state.seenIds=[];state.complete=false;
        state.catalog={cursor:state.catalog?.cursor??0,blocked:true};state.reason='evidence-size-limit';
      }
      if(this.progress){
        await this.progress.save(request.artist.sourceId,request.artist.preferredId,key,state,checkpointRevision);
        checkpointRevision=(BigInt(checkpointRevision??'0')+1n).toString();
      }
      if(tooLarge)throw new IdentitySearchLimit();
    };
    const links:string[]=[];
    const document=(url:URL,body:unknown)=>{
      const d={url:url.href,sha256:hash(JSON.stringify(body))};
      if(!state.documents.some(x=>x.url===d.url&&x.sha256===d.sha256))state.documents.push(d);
      if(state.documents.length>200)throw new IdentitySearchLimit();
    };
    const get=async(url:URL,operation:string)=>{
      const body=await metadataJson(url.hostname==='musicbrainz.org'?(input,init)=>this.gate.fetch(this.fetchImplementation,input,init):this.fetchImplementation,
        url,headers,{provider:this.id,operation,
          // Optional reciprocity must leave time to retain the MB identity and checkpoint.
          deadlineAt:operation==='identity-reciprocal'?Math.min(request.deadlineAt-1000,Date.now()+10000):request.deadlineAt,
          signal:request.signal,telemetry:this.telemetry,attemptTimeoutMs:8000,maxBytes:4*1024*1024});
      document(url,body);return body;
    };
    const provenance=():Provenance=>({provider:this.id,observedAt:new Date().toISOString(),
      origin:{certainty:'declared',providers:['musicbrainz'],evidence:[artistIdentityPolicy,...links]},
      attribution:[{name:'MusicBrainz',url:'https://musicbrainz.org',license:'CC0-1.0'}],persistence:'allowed'});
    const convert=(a:z.infer<typeof artist>,position:number):IdentityCandidate=>({
      reference:{namespace:'musicbrainz',kind:'artist',id:a.id},name:a.name,aliases:a.aliases.map(x=>x.name),
      aliasDetails:a.aliases.map(x=>({name:x.name,type:x.type??null,locale:x.locale??null,primary:x.primary??null})),
      attributes:{type:a.type??null,country:a.country??null,description:a.disambiguation||null,begin:a['life-span']?.begin||null,end:a['life-span']?.end||null},
      ranking:{strategy:artistRankPolicy.strategy,queryKey:hash(query),position,score:a.score??null,total:state.total??1,
        seen:state.seenIds.length,complete:state.complete,boundaryScore:state.boundaryScore},
      corroboration:{comparisonComplete:state.complete,recordings:[],documents:[...state.documents],reciprocalReferences:[]}
    });
    let result:MetadataObservation[];
    try{
      if(state.catalog?.blocked||state.pagination?.blocked)return [{capability:'identity',result:{status:'unresolved',reason:'incomplete'}}];
      state.cycles++;
      if(known){
        const parsed=detail.safeParse(await get(new URL(`https://musicbrainz.org/ws/2/artist/${known}?inc=aliases+url-rels&fmt=json`),'identity-relations'));
        if(!parsed.success||parsed.data.id!==known)throw new MetadataRequestError('invalid_response');
        state.candidates=[convert(parsed.data,1)];state.complete=true;state.reason='confirmed-id';
        await this.reciprocal(parsed.data,state.candidates[0]!,get,links,request);
      }else{
        const normalized=new Set(names.map(identityText));
        const partitionSearch=(total:number)=>{
          if(total>2000)throw new IdentitySearchLimit();
          state.partition={prefixes:'0123456789abcdef'.split(''),index:0,rootTotal:total,priorSeen:0};
          state.offset=0;state.total=null;state.seenIds=[];state.candidates=[];state.complete=false;
          state.pagination={pass:0,changes:0,blocked:false};
        };
        if(!state.partition&&state.total!==null&&state.total>500)partitionSearch(state.total);
        for(let page=0;page<2;page++){
          if(state.complete||state.offset>=2000||state.pagination?.blocked)break;
          const url=new URL('https://musicbrainz.org/ws/2/artist/');
          url.search=new URLSearchParams({query:state.partition?`(${state.query}) AND arid:${state.partition.prefixes[state.partition.index]}*`:state.query,fmt:'json',limit:String(Math.min(100,500-state.offset)),offset:String(state.offset)}).toString();
          const parsed=artists.safeParse(await get(url,'identity-search'));
          if(!parsed.success||parsed.data.offset!==state.offset)throw new MetadataRequestError('invalid_response');
          const body=parsed.data;
          if(body.count>500){
            if(!state.partition)partitionSearch(body.count);
            else{
              const prefix=state.partition.prefixes[state.partition.index]!;
              if(prefix.length>=2||state.partition.prefixes.length+15>64)throw new IdentitySearchLimit();
              state.partition.prefixes.splice(state.partition.index,1,...'0123456789abcdef'.split('').map(x=>prefix+x));
              state.total=null;state.offset=0;state.pagination={pass:0,changes:0,blocked:false};
            }
            state.reason='partitioned-search';await checkpoint();continue;
          }
          const prefix=state.partition?.prefixes[state.partition.index];
          if(prefix&&body.artists.some(a=>!a.id.startsWith(prefix)))throw new MetadataRequestError('invalid_response');
          if(state.total!==null&&state.total!==body.count){
            const changes=(state.pagination?.changes??0)+1,cycles=state.cycles;
            state=initial();state.cycles=cycles;state.pagination={pass:0,changes,blocked:changes>=2};
            state.reason='search-results-changed';break;
          }
          if(new Set(body.artists.map(a=>a.id)).size!==body.artists.length||!body.artists.length&&body.count>state.offset)
            throw new MetadataRequestError('invalid_response');
          state.total=body.count;const offset=state.offset;
          state.seenIds=[...new Set([...state.seenIds,...body.artists.map(a=>a.id)])];
          const end=offset+body.artists.length;
          if(end>body.count||state.seenIds.length-(state.partition?.priorSeen??0)>body.count)throw new MetadataRequestError('invalid_response');
          state.pagination??={pass:0,changes:0,blocked:false};
          const bucketComplete=end===body.count&&state.seenIds.length-(state.partition?.priorSeen??0)===body.count;
          state.complete=bucketComplete&&!state.partition;
          // Equal-score results can cross a page boundary between calls. Retain
          // distinct IDs and repair gaps with overlapping windows; never infer
          // completeness from offset alone or discard all previous progress.
          if(end===body.count&&!bucketComplete){
            state.pagination.pass++;
            state.pagination.blocked=state.pagination.pass>=3;
            state.offset=0;
          }else state.offset=end<body.count&&state.pagination.pass>0
            ?Math.max(offset+1,end-20*state.pagination.pass):end;
          state.boundaryScore=body.artists.at(-1)?.score??null;
          const scores=body.artists.map(a=>a.score);
          if(scores.some((score,i)=>i>0&&score!==undefined&&scores[i-1]!==undefined&&score>scores[i-1]!))throw new MetadataRequestError('invalid_response');
          for(const [i,a] of body.artists.entries())if(!specialArtist(a.id,a.name)&&[a.name,...a.aliases.map(x=>x.name)].some(n=>normalized.has(identityText(n))))
            {
              const candidate=convert(a,offset+i+1),existing=state.candidates.findIndex(c=>c.reference.id===a.id);
              if(existing<0)state.candidates.push(candidate);else state.candidates[existing]=candidate;
            }
          if(bucketComplete&&state.partition){
            state.partition.index++;state.partition.priorSeen=state.seenIds.length;
            if(state.partition.index===state.partition.prefixes.length){
              if(state.seenIds.length!==state.partition.rootTotal)throw new IdentitySearchLimit();
              state.complete=true;state.total=state.partition.rootTotal;
            }else{state.offset=0;state.total=null;state.pagination={pass:0,changes:0,blocked:false};}
          }
          for(const c of state.candidates){Object.assign(c.ranking!,{seen:state.seenIds.length,total:state.partition?.rootTotal??body.count,complete:state.complete,boundaryScore:state.boundaryScore});
            c.corroboration!.comparisonComplete=state.complete;c.corroboration!.documents=[...state.documents];}
          if(state.candidates.length>500){state.reason='candidate-budget';throw new IdentitySearchLimit();}
          // Persist before another HTTP operation. Cancellation/deadline/crash on
          // the next page or detail request must not discard this valid window.
          state.reason='page-received';await checkpoint();
          const decision=resolveArtistIdentity(request.artist,state.candidates,request.identityCatalog);
          if(decision.status==='confirmed'){state.reason=decision.support;break;}
          state.reason=state.complete?'search-complete':'continuation';
        }
      }
      if(!known&&state.complete&&state.candidates.length&&resolveArtistIdentity(request.artist,state.candidates,request.identityCatalog).status==='pending'){
        const catalog=request.identityCatalog??[];
        const search=new IdentityCatalogSearch(get,this.progress,document);
        state.catalog??={cursor:0,blocked:false};
        if(!state.catalog.blocked)while(state.catalog.cursor<catalog.length){
          try{await search.track(catalog[state.catalog.cursor]!,state.candidates,request);}
          catch(error){if(error instanceof IdentitySearchLimit){state.catalog.blocked=true;state.reason='comparison-limit';break;}throw error;}
          state.catalog.cursor++;await checkpoint();
          const current=resolveArtistIdentity(request.artist,state.candidates,catalog);
          if(current.status==='confirmed'||current.reason==='conflicting-evidence')break;
        }
        if(state.catalog.cursor===catalog.length)for(const c of state.candidates){
          c.corroboration!.catalog??={checkedTrackIds:[],matches:[],exhausted:true};c.corroboration!.catalog.exhausted=true;
        }
      }
      if(state.catalog?.blocked||state.pagination?.blocked){await checkpoint();return [{capability:'identity',result:{status:'unresolved',reason:'incomplete'}}];}
      const decision=resolveArtistIdentity(request.artist,state.candidates,request.identityCatalog);
      if(decision.status==='confirmed')state.reason=decision.support;
      else if(state.complete)state.reason=decision.reason;
      if(!known&&decision.status==='confirmed'){
        const chosen=decision.candidate;
        const parsed=detail.safeParse(await get(new URL(`https://musicbrainz.org/ws/2/artist/${chosen.reference.id}?inc=aliases+url-rels&fmt=json`),'identity-relations'));
        if(!parsed.success||parsed.data.id!==chosen.reference.id)throw new MetadataRequestError('invalid_response');
        await this.reciprocal(parsed.data,chosen,get,links,request);
      }
      for(const c of state.candidates)c.corroboration!.documents=[...state.documents];
      if(decision.status==='confirmed'||state.complete&&state.candidates.length)
        result=[{capability:'identity',result:{status:'found',value:state.candidates.slice(0,500),provenance:provenance()}}];
      else if(state.complete&&!state.candidates.length)result=[{capability:'identity',result:{status:'empty',provenance:provenance()}}];
      else result=[{capability:'identity',result:{status:'unresolved',reason:'incomplete',...(state.offset<2000?{retryAt:Date.now()+1000}:{})}}];
    }catch(error){
      request.signal?.throwIfAborted();
      if(error instanceof IdentitySearchBudget){state.reason='budget';await checkpoint();return [{capability:'identity',result:{status:'unresolved',reason:'incomplete',retryAt:Date.now()+1000}}];}
      if(error instanceof IdentitySearchLimit){state.reason='comparison-limit';await checkpoint();return [{capability:'identity',result:{status:'unresolved',reason:'incomplete'}}];}
      if(!(error instanceof MetadataRequestError))throw error;
      state.reason=error.reason;result=[{capability:'identity',result:{status:'failed',reason:error.reason,retryAt:error.retryAt}}];
    }
    await checkpoint();
    return result;
  }
  private async reciprocal(data:z.infer<typeof detail>,candidate:IdentityCandidate,get:(url:URL,operation:string)=>Promise<unknown>,
    notes:string[],request:EnrichmentRequest){
    const qids=new Set(data.relations.filter(r=>r.type==='wikidata').flatMap(r=>{
      try{const u=new URL(r.url?.resource??'');return u.protocol==='https:'&&u.hostname==='www.wikidata.org'&&!u.username&&!u.password&&!u.port&&!u.search&&!u.hash
        &&/^\/wiki\/Q[1-9]\d*$/.test(u.pathname)?[u.pathname.slice(6)]:[];}catch{return [];}
    }));
    if(qids.size!==1)return;
    try{
      const qid=[...qids][0]!,body=await get(new URL(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`),'identity-reciprocal');
      const verified=verifyWikidataArtistLink(body,qid,{id:candidate.reference.id,name:data.name});
      notes.push(`${wikidataArtistLinkPolicy}:${verified.reason}`);
      if(verified.accepted)candidate.corroboration!.reciprocalReferences=[{namespace:'wikidata',kind:'artist',id:qid}];
    }catch(error){
      request.signal?.throwIfAborted();if(!(error instanceof MetadataRequestError))throw error;
      notes.push(`wikidata-pending:${error.reason}`);
    }
  }
}
