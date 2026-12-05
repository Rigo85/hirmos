import {describe,it,expect,vi} from 'vitest';
import {MusicBrainzIdentityProvider} from '../src/metadata/enrichment/musicbrainz-identity-provider.js';
import {resolveArtistIdentity,artistRankPolicy} from '../src/metadata/enrichment/artist-identity-resolution.js';
import {MusicBrainzResolvedProvider} from '../src/metadata/enrichment/musicbrainz-resolved-provider.js';
import {MusicBrainzLinksProvider} from '../src/metadata/enrichment/musicbrainz-links-provider.js';
import {validateObservation} from '../src/metadata/enrichment/evidence-validation.js';
import type {EnrichmentRequest,IdentityCandidate} from '../src/metadata/enrichment/contracts.js';
import type {ArtistSearchProgress,ArtistSearchCheckpoint} from '../src/metadata/enrichment/artist-search-progress.js';
const id='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
const gate={fetch:(f:typeof fetch,input:RequestInfo|URL,init?:RequestInit)=>f(input,init)};
const req=():EnrichmentRequest=>({artist:{sourceId:id,requestedId:'local',preferredId:'local',memberIds:['local'],name:'Example',aliases:[],
  identityRevision:'a'.repeat(64),catalogRevision:'1',selectionRevision:'test',confirmedIdentities:[]},capabilities:['identity'],languages:['en'],region:'US',
  providerRevision:'2',deadlineAt:Date.now()+20000});
function known(){const r=req();r.artist.confirmedIdentities=[{reference:{namespace:'musicbrainz',kind:'artist',id},identityRevision:r.artist.identityRevision,evidenceIds:['review']}];return r;}
function candidate(score:number|null,position:number,reference=id):IdentityCandidate{return {reference:{namespace:'musicbrainz',kind:'artist',id:reference},name:'Example',aliases:[],
  ranking:{strategy:artistRankPolicy.strategy,queryKey:'query',position,score,total:918,seen:100,complete:false,boundaryScore:30},
  corroboration:{comparisonComplete:false,recordings:[],reciprocalReferences:[],documents:[{url:'https://musicbrainz.org',sha256:'b'.repeat(64)}]}};}
describe('ranked artist windows',()=>{
  it('never confirms a candidate by score margin in an incomplete window',()=>{
    expect(resolveArtistIdentity(req().artist,[candidate(96,2),candidate(66,43,other)])).toMatchObject({status:'pending',reason:'incomplete_comparison'});
  });
  it.each(['tie','close','missing','different-query','different-strategy','boundary'])('keeps %s reviewable',mode=>{
    const a=candidate(100,1),b=candidate(70,2,other);
    if(mode==='tie')b.ranking!.score=100;if(mode==='close')b.ranking!.score=92;if(mode==='missing')a.ranking!.score=null;
    if(mode==='different-query')b.ranking!.queryKey='other';if(mode==='different-strategy')b.ranking!.strategy='another';if(mode==='boundary')a.ranking!.boundaryScore=99;
    expect(resolveArtistIdentity(req().artist,[a,b]).status).toBe('pending');
  });
  it('does not demote a valid international alias below a literal main name',()=>{
    const a=candidate(100,1),b=candidate(70,2,other);a.name='Παράδειγμα';a.aliases=['Example'];
    a.aliasDetails=[{name:'Example',type:'Artist name',locale:'en',primary:true}];
    expect(resolveArtistIdentity(req().artist,[a,b]).status).toBe('pending');
    a.corroboration!.comparisonComplete=true;expect(resolveArtistIdentity(req().artist,[a])).toMatchObject({status:'confirmed',candidate:{reference:{id}}});
  });
  it('reuses a confirmed ID with no Wikidata instead of searching names',async()=>{
    const f=vi.fn<typeof fetch>(async target=>{expect(new URL(String(target)).pathname).toBe(`/ws/2/artist/${id}`);return Response.json({id,name:'New official spelling',relations:[]});});
    const [o]=await new MusicBrainzIdentityProvider(f,undefined,gate).observe(known());expect(f).toHaveBeenCalledTimes(1);
    expect(o?.result).toMatchObject({status:'found',value:[{reference:{id}}]});
  });
  it('keeps the selected MBID when optional Wikidata fails',async()=>{
    const f=vi.fn<typeof fetch>(async target=>new URL(String(target)).hostname==='musicbrainz.org'
      ?Response.json({id,name:'Example',relations:[{type:'wikidata',url:{resource:'https://www.wikidata.org/wiki/Q1'}}]})
      :new Response('',{status:403}));
    const [o]=await new MusicBrainzIdentityProvider(f,undefined,gate).observe(known());
    expect(o?.result).toMatchObject({status:'found',value:[{corroboration:{reciprocalReferences:[]}}]});
  });
  it('continues beyond a convincing first page instead of trusting its margin',async()=>{
    const offsets:number[]=[];
    const f=vi.fn<typeof fetch>(async target=>{
      const offset=Number(new URL(String(target)).searchParams.get('offset'));offsets.push(offset);
      return Response.json({count:499,offset,artists:Array.from({length:100},(_,i)=>({
        id:offset+i===0?id:`00000000-0000-4000-8000-${String(offset+i).padStart(12,'0')}`,
        name:offset+i===0?'Example':`Unrelated ${offset+i}`,score:offset+i===0?100:30}))});
    });
    const [o]=await new MusicBrainzIdentityProvider(f,undefined,gate).observe(req());
    expect(offsets).toEqual([0,100]);expect(o?.result).toMatchObject({status:'unresolved',reason:'incomplete'});
  });
  it('persists bounded progress across instances and does not turn an unfinished search into empty',async()=>{
    let checkpoint:ArtistSearchCheckpoint|null=null;
    const progress:ArtistSearchProgress={load:async()=>checkpoint,save:async(_s,_a,_k,state,revision)=>{
      expect(revision).toBe(checkpoint?.revision??null);checkpoint={revision:String(Number(revision??0)+1),state:structuredClone(state)};}};
    const offsets:number[]=[];
    const f:typeof fetch=async target=>{const offset=Number(new URL(String(target)).searchParams.get('offset'));offsets.push(offset);
      return Response.json({offset,count:500,artists:Array.from({length:100},(_,i)=>({id:`00000000-0000-4000-8000-${String(offset+i).padStart(12,'0')}`,name:`Other ${offset+i}`,score:20}))});};
    for(let i=0;i<2;i++){const [o]=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());expect(o?.result).toMatchObject({status:'unresolved',reason:'incomplete',retryAt:expect.any(Number)});}
    expect(offsets).toEqual([0,100,200,300]);
  });
  it('repairs cross-page duplicates without treating the missing rival as absent',async()=>{
    let checkpoint:ArtistSearchCheckpoint|null=null;
    const progress:ArtistSearchProgress={load:async()=>checkpoint,save:async(_s,_a,_k,state,revision)=>{
      checkpoint={revision:String(Number(revision??0)+1),state:structuredClone(state)};}};
    const offsets:number[]=[];
    const f:typeof fetch=async target=>{
      const offset=Number(new URL(String(target)).searchParams.get('offset'));offsets.push(offset);
      const start=offset===100?99:offset,length=Math.min(100,201-offset);
      return Response.json({offset,count:201,artists:Array.from({length},(_,i)=>{
        const n=start+i;return {id:`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`,name:n===0||n===199?'Example':`Other ${n}`,score:50};})});
    };
    const first=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    expect(first[0]?.result.status).toBe('unresolved');
    const second=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    expect(second[0]?.result.status).toBe('unresolved');
    const [last]=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    expect(offsets).toEqual([0,100,200,0,80,160]);
    expect(last?.result.status).toBe('found');
    if(last?.result.status==='found'){
      expect(last.result.value).toHaveLength(2);
      expect(resolveArtistIdentity(req().artist,last.result.value).status).toBe('pending');
    }
  });
  it('bounds unstable pagination instead of retrying forever or publishing an incomplete singleton',async()=>{
    let checkpoint:ArtistSearchCheckpoint|null=null;
    const progress:ArtistSearchProgress={load:async()=>checkpoint,save:async(_s,_a,_k,state,revision)=>{
      checkpoint={revision:String(Number(revision??0)+1),state:structuredClone(state)};}};
    let calls=0;
    const f:typeof fetch=async target=>{
      calls++;const offset=Number(new URL(String(target)).searchParams.get('offset'));
      return Response.json({offset,count:200,artists:Array.from({length:Math.min(100,200-offset)},(_,i)=>{
        const n=(offset+i)%199;return {id:`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`,name:n===0?'Example':`Other ${n}`,score:50};})});
    };
    let result;
    for(let i=0;i<4;i++)[result]=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    expect(result?.result).toEqual({status:'unresolved',reason:'incomplete'});
    const before=calls;
    [result]=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    expect(calls).toBe(before);expect(result?.result).toEqual({status:'unresolved',reason:'incomplete'});
  });
  it('bounds repeated changes to the reported result count',async()=>{
    let checkpoint:ArtistSearchCheckpoint|null=null;
    const progress:ArtistSearchProgress={load:async()=>checkpoint,save:async(_s,_a,_k,state,revision)=>{
      checkpoint={revision:String(Number(revision??0)+1),state:structuredClone(state)};}};
    let calls=0;
    const f:typeof fetch=async target=>{
      const offset=Number(new URL(String(target)).searchParams.get('offset'));calls++;
      return Response.json({offset,count:200+calls,artists:Array.from({length:100},(_,i)=>({
        id:`00000000-0000-4000-8000-${String(offset+i).padStart(12,'0')}`,name:`Other ${i}`,score:50}))});
    };
    await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    const [last]=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    expect(last?.result).toEqual({status:'unresolved',reason:'incomplete'});expect(calls).toBe(4);
  });
  it('covers all ID prefixes when the server exposes at most 500 results per query',async()=>{
    let checkpoint:ArtistSearchCheckpoint|null=null;
    const progress:ArtistSearchProgress={load:async()=>checkpoint,save:async(_s,_a,_k,state,revision)=>{
      checkpoint={revision:String(Number(revision??0)+1),state:structuredClone(state)};}};
    const prefixes:string[]=[];
    const f:typeof fetch=async target=>{
      const url=new URL(String(target)),prefix=url.searchParams.get('query')?.match(/arid:([0-9a-f]+)\*$/)?.[1];
      expect(Number(url.searchParams.get('offset'))).toBeLessThan(500);
      if(prefix)prefixes.push(prefix);
      return Response.json({offset:0,count:prefix?32:512,artists:Array.from({length:prefix?32:100},(_,i)=>({
        id:`${prefix??'0'}0000000-0000-4000-8000-${String(i).padStart(12,'0')}`,
        name:(!prefix||prefix==='0')&&i===0||prefix==='f'&&i===31?'Example':`Unrelated ${i}`,score:50}))});
    };
    let observation;
    for(let cycle=0;cycle<9;cycle++){
      [observation]=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
      if(cycle<8)expect(observation?.result.status).toBe('unresolved');
    }
    expect(prefixes).toEqual('0123456789abcdef'.split(''));
    expect(observation?.result.status).toBe('found');
    if(observation?.result.status==='found'){
      expect(observation.result.value).toHaveLength(2);
      expect(resolveArtistIdentity(req().artist,observation.result.value).status).toBe('pending');
    }
  });
  it('makes an oversized comparison reviewable without an endless checkpoint failure',async()=>{
    let checkpoint:ArtistSearchCheckpoint|null=null;
    const progress:ArtistSearchProgress={load:async()=>checkpoint,save:async(_s,_a,_k,state,revision)=>{
      expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThan(2*1024*1024);
      checkpoint={revision:String(Number(revision??0)+1),state:structuredClone(state)};}};
    let calls=0;
    const f:typeof fetch=async()=>{calls++;return Response.json({count:1,offset:0,artists:[{id,name:'Example',
      aliases:Array.from({length:600},()=>({name:'x'.repeat(3990)}))}]});};
    const [first]=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    expect(first?.result).toEqual({status:'unresolved',reason:'incomplete'});expect(calls).toBe(1);
    const [second]=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    expect(second?.result).toEqual({status:'unresolved',reason:'incomplete'});expect(calls).toBe(1);
  });
  it('does not certify a truncated set of canonical aliases',async()=>{
    const r=req();r.artist.aliases=Array.from({length:21},(_,i)=>`Alias ${i}`);
    const f=vi.fn<typeof fetch>();
    expect((await new MusicBrainzIdentityProvider(f,undefined,gate).observe(r))[0]?.result).toEqual({status:'unresolved',reason:'incomplete'});
    expect(f).not.toHaveBeenCalled();
  });
  it('retains a completed page when the next request is interrupted and resumes after a new instance',async()=>{
    let checkpoint:ArtistSearchCheckpoint|null=null;
    const progress:ArtistSearchProgress={load:async()=>checkpoint,save:async(_s,_a,_k,state,revision)=>{
      expect(revision).toBe(checkpoint?.revision??null);checkpoint={revision:String(Number(revision??0)+1),state:structuredClone(state)};}};
    const controller=new AbortController(),offsets:number[]=[];
    const f:typeof fetch=async target=>{
      const offset=Number(new URL(String(target)).searchParams.get('offset'));offsets.push(offset);
      if(offset===100&&!controller.signal.aborted){controller.abort();throw controller.signal.reason;}
      return Response.json({offset,count:500,artists:Array.from({length:100},(_,i)=>({
        id:`00000000-0000-4000-8000-${String(offset+i).padStart(12,'0')}`,name:`Other ${offset+i}`,score:20}))});
    };
    await expect(new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe({...req(),signal:controller.signal})).rejects.toThrow();
    expect((checkpoint as ArtistSearchCheckpoint|null)?.state.offset).toBe(100);
    const [result]=await new MusicBrainzIdentityProvider(f,undefined,gate,progress).observe(req());
    expect(result?.result).toMatchObject({status:'unresolved',reason:'incomplete'});
    expect(offsets).toEqual([0,100,100,200]);
  });
});
describe('resolved metadata and public relationship fallback',()=>{
  it('consumes the real outer contracts and sanitizes biography HTML',async()=>{
    const r=known();r.capabilities=['biography','image'];const f:typeof fetch=async target=>String(target).endsWith('commons-image')
      ?Response.json({image:{thumb_url:'//upload.wikimedia.org/wikipedia/commons/a/example.jpg',page_url:'https://commons.wikimedia.org/wiki/File:Example.jpg'}})
      :Response.json({wikipediaExtract:{content:'<p>Example <b>band</b>.</p><script>bad()</script><p>More.</p>',language:'en',url:'https://en.wikipedia.org/wiki/Example'}});
    const results=await new MusicBrainzResolvedProvider(f,undefined,gate).observe(r);results.forEach(o=>validateObservation(o,'musicbrainz-resolved'));
    expect(results[0]?.result).toMatchObject({status:'found',value:{text:'Example band. More.',language:'en'}});
    expect(results[1]?.result).toMatchObject({status:'found',value:{locator:{url:'https://upload.wikimedia.org/wikipedia/commons/a/example.jpg'}}});
  });
  it('does not turn an HTTP 200 browser challenge into empty metadata',async()=>{
    const r=known();r.capabilities=['image'];const [o]=await new MusicBrainzResolvedProvider(async()=>new Response('<title>Verifying your browser</title>'),undefined,gate).observe(r);
    expect(o?.result).toMatchObject({status:'failed',reason:'invalid_response'});
  });
  it('rejects Spanish fallback without relabelling it as English',async()=>{
    const r=known();r.capabilities=['biography'];const [o]=await new MusicBrainzResolvedProvider(async()=>Response.json({wikipediaExtract:{content:'<p>Texto</p>',language:'es',url:'https://es.wikipedia.org/wiki/Example'}}),undefined,gate).observe(r);
    expect(o?.result).toMatchObject({status:'unresolved'});
  });
  it('uses an explicit English Wikipedia relation without a Wikidata link',async()=>{
    const r=known();r.capabilities=['biography'];const calls:string[]=[];const f:typeof fetch=async target=>{
      calls.push(new URL(String(target)).hostname);
      return Response.json({type:'standard',lang:'en',extract:'Example biography.',title:'Example',revision:'123'});};
    const links=async()=>({generation:'test-snapshot',links:[{type:'wikipedia',ended:false,url:{resource:'https://en.wikipedia.org/wiki/Example'}}]});
    const [o]=await new MusicBrainzLinksProvider(f,undefined,links).observe(r);validateObservation(o!,'musicbrainz-links');
    expect(o?.result).toMatchObject({status:'found',value:{text:'Example biography.'},provenance:{origin:{evidence:expect.arrayContaining(['musicbrainz-sql:test-snapshot'])}}});
    expect(calls).toEqual(['en.wikipedia.org']);
  });
  it('never falls back to MB HTTP when the captured SQL relation bundle is missing',async()=>{
    const r=known();r.capabilities=['biography','image'];let calls=0;
    for(const lookup of [undefined,async()=>null]){
      const results=await new MusicBrainzLinksProvider(async()=>{calls++;throw Error('unexpected network');},undefined,lookup).observe(r);
      expect(results).toHaveLength(2);expect(results.every(o=>o.result.status==='unresolved')).toBe(true);
    }expect(calls).toBe(0);
  });
});
