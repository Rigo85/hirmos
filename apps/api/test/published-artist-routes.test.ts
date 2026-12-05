import {afterEach,expect,it,vi} from 'vitest';
import type {FastifyInstance} from 'fastify';
import {buildApp} from '../src/app.js';
import {loadConfig} from '../src/config.js';
import type {AuthService} from '../src/auth/auth-service.js';
import type {MusicSourceService} from '../src/music-source/music-source-service.js';
import {publicMetadataUrl} from '../src/metadata/enrichment/published-artist-reader.js';

let app:FastifyInstance;
afterEach(async()=>{await app?.close();});
const url='/api/library/artists/local-reference/image';
const headers={cookie:'hirmos_session=reader-test'};
async function setup(image=vi.fn()){
  app=await buildApp({config:loadConfig({NODE_ENV:'test'}),musicSourceService:{artistImage:image} as unknown as MusicSourceService,
    authService:{authenticate:async(token:string)=>token==='reader-test'?{id:'session',response:{user:{id:'real-owner',role:'user',
      email:'owner@example.test',displayName:'Owner'},expiresAt:new Date(Date.now()+60000).toISOString()}}:null} as unknown as AuthService});
  return image;
}
it('does not inspect images without authentication or trust an owner supplied by the client',async()=>{
  const image=await setup(vi.fn(async()=>null));
  expect((await app.inject(url)).statusCode).toBe(401);expect(image).not.toHaveBeenCalled();
  const result=await app.inject({url:`${url}?userId=other`,headers:{...headers,'x-hirmos-account-id':'other'}});
  expect(result.statusCode).toBe(404);expect(result.headers['x-hirmos-account-id']).toBe('real-owner');
  expect(result.headers['cache-control']).toBe('private, no-store');
});
it('never turns a failed image inspection into a cacheable absence or exposes internal errors',async()=>{
  await setup(vi.fn(async()=>{throw Error('private/path secret');}));
  const result=await app.inject({url,headers});expect(result.statusCode).toBe(502);
  expect(result.headers['cache-control']).toBe('private, no-store');expect(result.body).not.toMatch(/secret|private\/path/);
});
it('revalidates only after authentication and releases the unused media body for a 304',async()=>{
  const cancel=vi.fn();await setup(vi.fn(async()=>({status:200,body:new ReadableStream({cancel}),etag:'"verified-image"',
    contentType:'image/png',contentLength:'3',contentRange:null,acceptRanges:null})));
  const result=await app.inject({url,headers:{...headers,'if-none-match':'"verified-image"'}});
  expect(result.statusCode).toBe(304);expect(result.body).toBe('');expect(cancel).toHaveBeenCalledOnce();
  expect(result.headers['cache-control']).toBe('private, no-cache');expect(result.headers['x-hirmos-account-id']).toBe('real-owner');
});
it('only exposes ordinary attribution links without embedded credentials',()=>{
  for(const value of [null,'javascript:alert(1)','data:text/html,text','https://name:password@example.test','broken'])
    expect(publicMetadataUrl(value)).toBeNull();
  expect(publicMetadataUrl('https://example.test/artist')).toBe('https://example.test/artist');
});
