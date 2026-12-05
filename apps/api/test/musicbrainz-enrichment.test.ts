import {afterEach,describe,expect,it,vi} from 'vitest';
import {MusicBrainzMetadataProvider,MusicBrainzRateGate} from '../src/metadata/enrichment/musicbrainz-provider.js';
import type {EnrichmentRequest} from '../src/metadata/enrichment/contracts.js';
import {validateObservation} from '../src/metadata/enrichment/evidence-validation.js';
const id='11111111-1111-4111-8111-111111111111';
const other='22222222-2222-4222-8222-222222222222';
const request=():EnrichmentRequest=>({artist:{sourceId:'11111111-1111-4111-8111-111111111110',requestedId:'local',preferredId:'local',memberIds:['local'],
  name:'Example',aliases:[],identityRevision:'identity',catalogRevision:'catalog',selectionRevision:'policy',confirmedIdentities:[
    {reference:{namespace:'musicbrainz',kind:'artist',id},identityRevision:'identity',evidenceIds:['reviewed']} ]},
  capabilities:['genres'],languages:['es','en'],region:'US',providerRevision:'v1',deadlineAt:Date.now()+4000});
const body=()=>({id,genres:[{name:'hard rock',count:6},{name:'pop',count:0},{name:'noise',count:-2}]});
const provider=(fetcher:typeof fetch)=>new MusicBrainzMetadataProvider(fetcher,undefined,new MusicBrainzRateGate());
afterEach(()=>vi.useRealTimers());
describe('reviewed MusicBrainz genres',()=>{
  it('looks up only the reviewed ID, retaining votes and attribution as evidence',async()=>{
    const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      expect(String(input)).toBe(`https://musicbrainz.org/ws/2/artist/${id}?inc=genres&fmt=json`);
      expect(init?.redirect).toBe('manual');expect(init?.headers).toHaveProperty('user-agent');return Response.json(body());
    });
    const [result]=await provider(fetcher).observe(request());validateObservation(result!,'musicbrainz');
    expect(result).toMatchObject({result:{status:'found',value:[{name:'hard rock',score:6}],
      provenance:{attribution:[{license:'CC-BY-NC-SA-3.0'}],origin:{providers:['musicbrainz']}}}});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(['missing','stale','ambiguous'])('does not fall back to a name when identity is %s',async mode=>{
    const r=request();r.artist.confirmedIdentities=mode==='missing'?[]:mode==='stale'
      ?[{...r.artist.confirmedIdentities[0]!,identityRevision:'old'}]
      :[...r.artist.confirmedIdentities,{...r.artist.confirmedIdentities[0]!,reference:{namespace:'musicbrainz',kind:'artist',id:other}}];
    const fetcher=vi.fn();expect(await provider(fetcher).observe(r)).toMatchObject([{result:{status:'unresolved',reason:'identity_required'}}]);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([{}, {id}, {...body(),id:other}, {...body(),genres:[{name:'Rock'}]},
    {...body(),genres:[{name:'Rock',count:2},{name:'rock',count:4}]}, {error:'private error'}])('rejects malformed/inconsistent evidence %#',async b=>{
    const fetcher=vi.fn(async()=>Response.json(b));expect(await provider(fetcher).observe(request()))
      .toMatchObject([{result:{status:'failed',reason:'invalid_response'}}]);expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('distinguishes a real empty list from missing genres',async()=>{
    expect(await provider(async()=>Response.json({id,genres:[]})).observe(request())).toMatchObject([{result:{status:'empty'}}]);
  });
  it('respects Retry-After and rejects redirects without repeated calls',async()=>{
    const limited=vi.fn(async()=>new Response(null,{status:429,headers:{'retry-after':'60'}}));
    expect(await provider(limited).observe(request())).toMatchObject([{result:{status:'failed',reason:'rate_limited',retryAt:expect.any(Number)}}]);
    expect(limited).toHaveBeenCalledTimes(1);
    const redirect=vi.fn(async()=>new Response(null,{status:302,headers:{location:'https://example.invalid/'}}));
    expect(await provider(redirect).observe(request())).toMatchObject([{result:{status:'failed',reason:'permanent'}}]);
    expect(redirect).toHaveBeenCalledTimes(1);
  });
  it('shares start spacing across instances and does not fetch a cancelled queued request',async()=>{
    const gate=new MusicBrainzRateGate(),starts:number[]=[];
    const fetcher:typeof fetch=async()=>{starts.push(Date.now());return Response.json(body());};
    const a=new MusicBrainzMetadataProvider(fetcher,undefined,gate),b=new MusicBrainzMetadataProvider(fetcher,undefined,gate);
    await a.observe(request());
    const controller=new AbortController();const cancelled=b.observe({...request(),signal:controller.signal});
    controller.abort(new Error('cancelled'));await expect(cancelled).rejects.toThrow('cancelled');
    const result=await b.observe(request());expect(result[0]?.result.status).toBe('found');
    expect(starts).toHaveLength(2);expect(starts[1]!-starts[0]!).toBeGreaterThanOrEqual(1500);
  });
  it('does not run an unsupported capability',async()=>{
    const fetcher=vi.fn();expect(await provider(fetcher).observe({...request(),capabilities:['popular']})).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
