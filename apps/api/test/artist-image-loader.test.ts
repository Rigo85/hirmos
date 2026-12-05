import {afterEach,describe,expect,it,vi} from 'vitest';
import {artistImageLoader,pinnedImageFetch} from '../src/metadata/enrichment/artist-image-loader.js';
import type {SourceMedia} from '../src/music-source/music-source-adapter.js';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
vi.mock('node:dns/promises',()=>({lookup:vi.fn()}));
vi.mock('node:https',()=>({request:vi.fn()}));
import {lookup} from 'node:dns/promises';
import {request as httpsRequest} from 'node:https';

afterEach(()=>vi.clearAllMocks());
const hosts=new Map([['example-images',['images.example.test']]]);
const locator=(url='https://images.example.test/artist.webp')=>({kind:'remote-image' as const,url});
const sourceId='00000000-0000-4000-8000-000000000001';
describe('bounded artist image loader',()=>{
  it('routes source covers only to their authorized source and rejects internal references',async()=>{
    const source=vi.fn(async()=>({status:200}) as SourceMedia),remote=vi.fn();
    const load=artistImageLoader(source,hosts,undefined,remote);
    await load(sourceId,'example-images',{kind:'source-cover',sourceId,coverArtId:'cover'},AbortSignal.timeout(500));
    expect(source).toHaveBeenCalledWith(sourceId,'cover',640,expect.any(AbortSignal));
    await expect(load(sourceId,'example-images',{kind:'source-cover',sourceId:'other',coverArtId:'cover'},AbortSignal.timeout(500))).rejects.toMatchObject({reason:'configuration'});
    await expect(load(sourceId,'example-images',{kind:'source-cover',sourceId,coverArtId:'hirmos-meta:artist-image:x'},AbortSignal.timeout(500))).rejects.toMatchObject({reason:'configuration'});
    expect(remote).not.toHaveBeenCalled();expect(source).toHaveBeenCalledTimes(1);
  });
  it.each(['http://images.example.test/a','https://images.example.test:444/a','https://user:secret@images.example.test/a',
    'https://images.example.test.evil.test/a','https://other.example.test/a','https://images.example.test/a#fragment','https://127.0.0.1/a'])
  ('rejects unapproved image address %s before transport',async url=>{
    const remote=vi.fn();await expect(artistImageLoader(vi.fn(),hosts,undefined,remote)(sourceId,'example-images',locator(url),AbortSignal.timeout(500)))
      .rejects.toMatchObject({reason:'configuration'});expect(remote).not.toHaveBeenCalled();
  });
  it('uses a manual redirect policy and never carries source authorization or cookies',async()=>{
    const remote=vi.fn(async()=>new Response(new Uint8Array([1]),{headers:{'content-type':'image/webp'}}));
    const result=await artistImageLoader(vi.fn(),hosts,undefined,remote)(sourceId,'example-images',locator(),AbortSignal.timeout(500));
    expect(result.contentType).toBe('image/webp');const args=remote.mock.calls[0] as unknown as [URL,RequestInit];
    expect(args[1].redirect).toBe('manual');expect(new Headers(args[1].headers).has('authorization')).toBe(false);
    expect(new Headers(args[1].headers).has('cookie')).toBe(false);
  });
  it.each([[302,'configuration'],[403,'authorization'],[404,'invalid_response']])('does not retry HTTP %s',async(status,reason)=>{
    const remote=vi.fn(async()=>new Response(null,{status:status as number,headers:{location:'https://other.example.test/private'}}));
    await expect(artistImageLoader(vi.fn(),hosts,undefined,remote)(sourceId,'example-images',locator(),AbortSignal.timeout(500))).rejects.toMatchObject({reason});
    expect(remote).toHaveBeenCalledTimes(1);
  });
  it('preserves Retry-After when the service requests a wait beyond the shared budget',async()=>{
    const remote=vi.fn(async()=>new Response(null,{status:429,headers:{'retry-after':'90'}})),now=Date.now();
    try{await artistImageLoader(vi.fn(),hosts,undefined,remote)(sourceId,'example-images',locator(),AbortSignal.timeout(500));throw Error('expected refusal');}
    catch(e){expect(e).toMatchObject({reason:'rate_limited'});expect((e as {retryAt:number}).retryAt).toBeGreaterThanOrEqual(now+90000);}
    expect(remote).toHaveBeenCalledTimes(1);
  });
  it.each(['127.0.0.1','10.2.3.4','169.254.169.254','192.168.1.1','172.16.0.3','100.64.0.1','0.0.0.1','224.1.2.3'])
  ('rejects a DNS answer into private/reserved range %s before opening a socket',async address=>{
    vi.mocked(lookup).mockResolvedValue([{address,family:4}] as never);
    await expect(pinnedImageFetch('https://images.example.test/a',{signal:AbortSignal.timeout(500)})).rejects.toMatchObject({reason:'configuration'});
  });
  it('rejects a mixed public/private DNS answer and does not outlive cancellation',async()=>{
    vi.mocked(lookup).mockResolvedValue([{address:'93.184.216.34',family:4},{address:'127.0.0.1',family:4}] as never);
    await expect(pinnedImageFetch('https://images.example.test/a')).rejects.toMatchObject({reason:'configuration'});
    vi.mocked(lookup).mockReturnValue(new Promise(()=>{}));const abort=new AbortController();
    const pending=pinnedImageFetch('https://images.example.test/a',{signal:abort.signal});abort.abort();
    await expect(pending).rejects.toMatchObject({name:'AbortError'});
  });
  function socket(status:number,headers:Record<string,string>,chunks:Buffer[]){
    vi.mocked(lookup).mockResolvedValue([{address:'93.184.216.34',family:4}] as never);
    vi.mocked(httpsRequest).mockImplementation(((_url:URL,_options:unknown,callback:(r:Readable)=>void)=>{
      const response=Object.assign(Readable.from(chunks),{statusCode:status,headers});
      return Object.assign(new EventEmitter(),{end(){callback(response);}});
    }) as never);
  }
  it('pins the verified DNS address into the socket and reads the body before returning',async()=>{
    socket(200,{'content-type':'image/png','content-length':'3'},[Buffer.from([1,2]),Buffer.from([3])]);
    const response=await pinnedImageFetch('https://images.example.test/a');expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1,2,3]));
    const options=vi.mocked(httpsRequest).mock.calls[0]![1] as unknown as {family:number;agent:boolean;lookup:Function};
    const result=vi.fn();options.lookup('images.example.test',{},result);expect(result).toHaveBeenCalledWith(null,'93.184.216.34',4);
    expect(options.family).toBe(4);expect(options.agent).toBe(false);
  });
  it.each([{'content-type':'text/html'},{'content-type':'image/png','content-range':'bytes 0-2/3'},
    {'content-type':'image/png','content-length':String(13*1024*1024)}])('rejects invalid headers before reading image body',async headers=>{
    socket(200,headers as Record<string,string>,[]);await expect(pinnedImageFetch('https://images.example.test/a')).rejects.toMatchObject({reason:'invalid_response'});
  });
  it('rejects an oversized body without trusting a missing length header',async()=>{
    socket(200,{'content-type':'image/png'},[Buffer.alloc(12*1024*1024),Buffer.alloc(1)]);
    await expect(pinnedImageFetch('https://images.example.test/a')).rejects.toMatchObject({reason:'invalid_response'});
  });
  it('returns redirect headers without following them or reading their body',async()=>{
    socket(302,{location:'http://127.0.0.1/private'},[]);const response=await pinnedImageFetch('https://images.example.test/a');
    expect(response.status).toBe(302);expect(httpsRequest).toHaveBeenCalledTimes(1);expect(await response.text()).toBe('');
  });
});
