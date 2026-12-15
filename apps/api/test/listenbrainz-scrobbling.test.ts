import {afterEach,expect,it,vi} from 'vitest';
import {LocalWorkError} from '../src/integrations/local-work-error.js';
import {ListenBrainzClient,ListenBrainzError} from '../src/scrobbling/listenbrainz-client.js';
import {ListenBrainzService,ListenBrainzWorker} from '../src/scrobbling/listenbrainz-service.js';
import {ListenBrainzRepository} from '../src/scrobbling/listenbrainz-repository.js';
import {SourceCredentialCipher} from '../src/music-source/source-credential-cipher.js';
import {buildApp} from '../src/app.js';
import {loadConfig} from '../src/config.js';
import type {AuthService} from '../src/auth/auth-service.js';
import type {FastifyInstance} from 'fastify';
let app:FastifyInstance|undefined;
afterEach(async()=>{await app?.close();app=undefined;vi.useRealTimers();});
const token='synthetic-token-for-tests-only';
it('validates only through Authorization and never puts credentials in URL or telemetry',async()=>{
  const observe=vi.fn(),fetcher=vi.fn(async()=>new Response(JSON.stringify({valid:true,user_name:'example'})));
  expect(await new ListenBrainzClient(fetcher,observe).validate(token)).toBe('example');
  const call=(fetcher.mock.calls as unknown[][])[0]!;expect(call[0]).toBe('https://api.listenbrainz.org/1/validate-token');
  expect((call[1] as RequestInit).headers).toHaveProperty('Authorization','Token '+token);
  expect(JSON.stringify(observe.mock.calls)).not.toContain(token);
});
it.each([{valid:false},{valid:true,user_name:''},[],null])('rejects invalid validation response %j',async body=>{
  await expect(new ListenBrainzClient(async()=>new Response(JSON.stringify(body))).validate(token)).rejects.toBeInstanceOf(ListenBrainzError);
});
it.each([400,401,403,404,408,425,429,500,503])('classifies HTTP %i without retrying inside the client',async status=>{
  const fetcher=vi.fn(async()=>new Response('secret reflection',{status,headers:{'retry-after':'60'}}));
  const error=await new ListenBrainzClient(fetcher).submit(token,{}).catch(e=>e);
  expect(error.retryable).toBe([408,425,429,500,503].includes(status));expect(error.message).not.toContain('secret');expect(fetcher).toHaveBeenCalledOnce();
  expect(error.retryAt).toBeGreaterThan(Date.now()+59000);
});
it('holds malformed 200 responses and oversized bodies instead of borrowing the rankings retry exception',async()=>{
  for(const text of ['<html>Challenge</html>',JSON.stringify({status:'error'}),'x'.repeat(17000)])
    await expect(new ListenBrainzClient(async()=>new Response(text)).submit(token,{})).rejects.toMatchObject({code:'invalid_response',retryable:false});
});
it('keeps the POST body immutable and accepts an explicit acknowledgement',async()=>{
  const payload={listen_type:'single',payload:[{listened_at:1,track_metadata:{artist_name:'A',track_name:'B'}}]};
  const fetcher=vi.fn(async()=>new Response('{"status":"ok"}'));await new ListenBrainzClient(fetcher).submit(token,payload);
  expect(((fetcher.mock.calls as unknown[][])[0]![1] as RequestInit).body).toBe(JSON.stringify(payload));
});
it('explicit cancellation is not retryable',async()=>{
  const controller=new AbortController();controller.abort();
  const client=new ListenBrainzClient(async(_u,init)=>{init?.signal?.throwIfAborted();return new Response('{}');});
  await expect(client.submit(token,{},controller.signal)).rejects.toMatchObject({code:'cancelled',retryable:false});
});
function fixture(){
  const cipher=new SourceCredentialCipher(Buffer.alloc(32,1).toString('base64url')),encrypted=cipher.encrypt({username:'example',password:token});
  const row={connection_id:'c',origin:'online',execution_id:'e',payload:{listen_type:'single'},attempts:1,lease_owner:'lease',token_ciphertext:encrypted.ciphertext,key_version:encrypted.keyVersion,username:'example'};
  const repo={prepare:vi.fn(async()=>{}),beginDispatch:vi.fn(async()=>{}),deferLocal:vi.fn(async()=>{}),claim:vi.fn(async()=>row),stillActive:vi.fn(async()=>true),finish:vi.fn(async(..._args:unknown[])=>{}),connect:vi.fn(async(..._args:unknown[])=>{}),disconnect:vi.fn(async(..._args:unknown[])=>{}),status:vi.fn(async()=>({connected:false}))};
  const client={validate:vi.fn(async()=> 'example'),submit:vi.fn(async()=>{})};
  return{row,repo,client,service:new ListenBrainzService(repo as unknown as ListenBrainzRepository,cipher,client)};
}
it('encrypts credentials before persistence and does not connect invalid credentials',async()=>{
  const{service,repo,client}=fixture();await service.connect('owner',token);
  expect(repo.connect.mock.calls[0]?.[0]).toBe('owner');expect(JSON.stringify(repo.connect.mock.calls)).not.toContain(token);
  client.validate.mockRejectedValueOnce(new ListenBrainzError('authorization'));await expect(service.connect('owner',token)).rejects.toThrow();expect(repo.connect).toHaveBeenCalledOnce();
});
it('does not dispatch after opt-out, pauses authorization, retries recoverable errors with a bound',async()=>{
  const{service,repo,client,row}=fixture();repo.stillActive.mockResolvedValueOnce(false);await service.deliver();expect(client.submit).not.toHaveBeenCalled();
  client.submit.mockRejectedValueOnce(new ListenBrainzError('authorization'));await service.deliver();expect(repo.finish).toHaveBeenLastCalledWith(row,{error:'authorization',authorization:true,uncertain:false});
  client.submit.mockRejectedValueOnce(new ListenBrainzError('network',true));await service.deliver();expect(repo.finish.mock.calls.at(-1)?.[1]).toHaveProperty('retryAt');
  row.attempts=8;client.submit.mockRejectedValueOnce(new ListenBrainzError('network',true));await service.deliver();expect(repo.finish.mock.calls.at(-1)?.[1]).not.toHaveProperty('retryAt');
});
it('does not mark an acknowledged listen failed if persisting the acknowledgement fails',async()=>{
  const{service,repo}=fixture();repo.finish.mockRejectedValueOnce(Error('database'));await expect(service.deliver()).rejects.toThrow('database');expect(repo.finish).toHaveBeenCalledOnce();
});
it('keeps local failures out of the HTTP failure path',async()=>{
 const{service,repo,client,row}=fixture();client.submit.mockRejectedValueOnce(new LocalWorkError('gate_cooldown',12345));
 await service.deliver();expect(repo.finish).not.toHaveBeenCalled();expect(repo.deferLocal).toHaveBeenCalledWith(row,'gate_cooldown',12345);
});
it('recovery routes enforce session ownership, strict bodies and same origin',async()=>{
 const{service,repo}=fixture(),renew=vi.spyOn(service,'renew').mockResolvedValue();
 const retryHeld=vi.fn(async()=>2);Object.assign(repo,{retryHeld});
 const user='11111111-1111-4111-8111-111111111111',requestId='22222222-2222-4222-8222-222222222222';
 app=await buildApp({config:loadConfig({NODE_ENV:'test',PUBLIC_ORIGIN:'http://localhost:4200'}),listenBrainz:service,
  authService:{authenticate:async(value:string)=>value==='test'?{id:'session',response:{user:{id:user,email:'a@example.test',role:'user',displayName:'A'},expiresAt:new Date(Date.now()+60000).toISOString()}}:null} as unknown as AuthService});
 const headers={cookie:'hirmos_session=test',origin:'http://localhost:4200'};
 for(const endpoint of ['credential','retry']){
  const payload=endpoint==='credential'?{requestId,token}:{requestId};const url='/api/account/listenbrainz/'+endpoint;
  expect((await app.inject({method:'POST',url,payload})).statusCode).toBe(401);
  expect((await app.inject({method:'POST',url,headers,payload:{...payload,userId:'other'}})).statusCode).toBe(400);
  expect((await app.inject({method:'POST',url,headers:{...headers,origin:'https://other.example.test'},payload})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url,headers,payload})).statusCode).toBe(200);
 }
 expect(renew).toHaveBeenCalledWith(user,token,requestId);expect(retryHeld).toHaveBeenCalledWith(user,requestId);
 renew.mockRejectedValueOnce(Error('ACCOUNT_MISMATCH'));
 expect((await app.inject({method:'POST',url:'/api/account/listenbrainz/credential',headers,payload:{token,requestId}})).statusCode).toBe(409);
});
it('drains and cancels a pending request on shutdown',async()=>{
  vi.useFakeTimers();const deliver=vi.fn(async(signal:AbortSignal)=>new Promise<boolean>(resolve=>signal.addEventListener('abort',()=>resolve(true))));
  const worker=new ListenBrainzWorker({deliver} as unknown as ListenBrainzService);worker.start();await vi.advanceTimersByTimeAsync(1000);expect(deliver).toHaveBeenCalledOnce();await worker.stop();await vi.advanceTimersByTimeAsync(30000);expect(deliver).toHaveBeenCalledOnce();
});
it('account routes require consent, authentication and same origin, and derive the user from the session',async()=>{
  const{service,repo}=fixture();const user='11111111-1111-4111-8111-111111111111';
  app=await buildApp({config:loadConfig({NODE_ENV:'test',PUBLIC_ORIGIN:'http://localhost:4200'}),listenBrainz:service,
    authService:{authenticate:async(value:string)=>value==='test'?{id:'session',response:{user:{id:user,email:'a@example.test',role:'user',displayName:'A'},expiresAt:new Date(Date.now()+60000).toISOString()}}:null} as unknown as AuthService});
  expect((await app.inject('/api/account/listenbrainz')).statusCode).toBe(401);
  const headers={cookie:'hirmos_session=test',origin:'http://localhost:4200'};
  for(const payload of [{token},{token,consent:true,userId:'other'}])expect((await app.inject({method:'POST',url:'/api/account/listenbrainz',headers,payload})).statusCode).toBe(400);
  expect((await app.inject({method:'POST',url:'/api/account/listenbrainz',headers:{...headers,origin:'https://other.example.test'},payload:{token,consent:true}})).statusCode).toBe(403);
  const response=await app.inject({method:'POST',url:'/api/account/listenbrainz',headers,payload:{token,consent:true}});expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');expect(repo.connect.mock.calls[0]?.[0]).toBe(user);
  await app.inject({method:'DELETE',url:'/api/account/listenbrainz?userId=other',headers});expect(repo.disconnect).toHaveBeenCalledWith(user);
});
