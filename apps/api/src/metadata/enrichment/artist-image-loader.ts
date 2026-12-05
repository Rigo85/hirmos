import {lookup} from 'node:dns/promises';
import {request as httpsRequest} from 'node:https';
import {BlockList,isIP} from 'node:net';
import type {SourceMedia} from '../../music-source/music-source-adapter.js';
import {fetchWithRetry,isRetryableStatus,parseRetryAfter,type ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import type {ArtistImageLoader} from './artist-image-repository.js';
import {MetadataRequestError} from './metadata-http.js';
import {settleWithSignal} from './provider-registry.js';

const MAX_BYTES=12*1024*1024;
const blocked=new BlockList();
for(const [address,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],
  ['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]] as const)blocked.addSubnet(address,prefix,'ipv4');

/** Exact operator-owned CDN hosts, no cookies/authentication or redirect following.
 * DNS is checked and pinned on the actual socket. IPv6-only hosts are not enabled
 * by this transport; they fail rather than silently bypassing address checks.
 */
export function artistImageLoader(sourceCover:(sourceId:string,coverId:string,size:number,signal:AbortSignal)=>Promise<SourceMedia>,
  allowedHosts:ReadonlyMap<string,readonly string[]>,telemetry?:ThirdPartyTelemetry,
  transport:typeof fetch=pinnedImageFetch):ArtistImageLoader {
  const hosts=new Map([...allowedHosts].map(([provider,names])=>[provider,new Set(names.map(name=>{
    const parsed=new URL(`https://${name}`);
    if(parsed.hostname!==name||parsed.port||parsed.username||parsed.password||parsed.pathname!=='/'||parsed.search||parsed.hash
      ||isIP(name)||!name.includes('.'))throw Error('Invalid image host policy');return name;
  }))]));
  return async(sourceId,provider,locator,signal)=>{
    signal.throwIfAborted();
    if(locator.kind==='source-cover'){
      if(locator.sourceId!==sourceId||locator.coverArtId.startsWith('hirmos-meta:'))throw new MetadataRequestError('configuration');
      return sourceCover(sourceId,locator.coverArtId,640,signal);
    }
    let url:URL;try{url=new URL(locator.url);}catch{throw new MetadataRequestError('configuration');}
    if(url.protocol!=='https:'||url.username||url.password||url.hash||url.port||!hosts.get(provider)?.has(url.hostname))
      throw new MetadataRequestError('configuration');
    let response:Response;
    try{response=await fetchWithRetry(transport,url,{method:'GET',redirect:'manual',
      headers:{accept:'image/*','user-agent':'Hirmos/0.1 (https://github.com/Rigo85/hirmos)'}},
    {provider,operation:'artist-image',signal,maxAttempts:2,attemptTimeoutMs:4000,totalTimeoutMs:8000,telemetry});}
    catch(error){signal.throwIfAborted();if(error instanceof MetadataRequestError)throw error;throw new MetadataRequestError('temporary');}
    if(response.status!==200){
      await response.body?.cancel().catch(()=>undefined);
      const delay=parseRetryAfter(response.headers.get('retry-after'));
      throw new MetadataRequestError(response.status===401||response.status===403?'authorization':response.status===429?'rate_limited'
        :isRetryableStatus(response.status)?'temporary':response.status>=300&&response.status<400?'configuration':'invalid_response',
      delay===null?null:Date.now()+delay);
    }
    if(!response.body)throw new MetadataRequestError('invalid_response');
    return {status:200,body:response.body,contentType:response.headers.get('content-type'),contentLength:response.headers.get('content-length'),
      contentRange:response.headers.get('content-range'),acceptRanges:null,etag:null};
  };
}

/** Exported for protocol/security tests; not an endpoint or a client URL proxy. */
export const pinnedImageFetch:typeof fetch=async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:String(input)),signal=init?.signal??AbortSignal.timeout(4000);
  signal.throwIfAborted();
  if(url.protocol!=='https:'||url.port||url.username||url.password||isIP(url.hostname))throw new MetadataRequestError('configuration');
  const addresses=await settleWithSignal(lookup(url.hostname,{all:true,family:4}),signal);
  if(!addresses.length||addresses.some(a=>a.family!==4||blocked.check(a.address,'ipv4')))throw new MetadataRequestError('configuration');
  const pinned=addresses[0]!.address;
  return new Promise<Response>((resolve,reject)=>{
    const req=httpsRequest(url,{method:'GET',agent:false,family:4,signal,
      headers:{accept:'image/*','user-agent':'Hirmos/0.1 (https://github.com/Rigo85/hirmos)'},
      lookup:(_host,_options,callback)=>callback(null,pinned,4)},response=>{
      const headers=new Headers();for(const [key,value] of Object.entries(response.headers))if(value!==undefined)
        headers.set(key,Array.isArray(value)?value.join(', '):value);
      const status=response.statusCode??502;
      if(status!==200){response.destroy();resolve(new Response(null,{status,headers}));return;}
      const declared=headers.get('content-length');
      if(headers.has('content-range')||!headers.get('content-type')?.toLowerCase().startsWith('image/')
        ||declared!==null&&(!/^\d+$/.test(declared)||Number(declared)>MAX_BYTES)){
        response.destroy();reject(new MetadataRequestError('invalid_response'));return;
      }
      const chunks:Buffer[]=[];let length=0;
      response.on('data',(chunk:Buffer)=>{length+=chunk.length;if(length>MAX_BYTES){reject(new MetadataRequestError('invalid_response'));response.destroy();}
        else chunks.push(chunk);});
      response.once('error',reject);
      response.once('aborted',()=>reject(new MetadataRequestError('temporary')));
      response.once('end',()=>resolve(new Response(Buffer.concat(chunks),{status,headers})));
    });req.once('error',reject);req.end();
  });
};
