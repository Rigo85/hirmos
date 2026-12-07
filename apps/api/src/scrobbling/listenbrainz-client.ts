import { isRetryableStatus, parseRetryAfter } from '../integrations/third-party-request.js';
import { MetadataRequestError } from '../metadata/enrichment/metadata-http.js';

export class ListenBrainzError extends Error {
  constructor(public readonly code:string,public readonly retryable=false,public readonly retryAt:number|null=null){super(code);}
}
export interface ListenBrainzApi {
  validate(token:string,signal?:AbortSignal):Promise<string>;
  submit(token:string,payload:unknown,signal?:AbortSignal):Promise<void>;
}
export class ListenBrainzClient implements ListenBrainzApi {
  constructor(private readonly fetcher:typeof fetch=fetch,private readonly observe:(event:object)=>void=()=>{}){}
  async validate(token:string,signal?:AbortSignal):Promise<string>{
    const body=await this.request('validate-token',token,undefined,signal);
    if(body['valid']===false)throw new ListenBrainzError('authorization');
    if(body['valid']!==true||typeof body['user_name']!=='string'||!body['user_name'].trim()||body['user_name'].length>256)throw new ListenBrainzError('invalid_response');
    return body['user_name'];
  }
  async submit(token:string,payload:unknown,signal?:AbortSignal):Promise<void>{
    const body=await this.request('submit-listens',token,payload,signal);
    if(body['status']!=='ok')throw new ListenBrainzError('invalid_response');
  }
  private async request(operation:string,token:string,payload?:unknown,outer?:AbortSignal):Promise<Record<string,unknown>>{
    const started=performance.now(),signal=AbortSignal.any([AbortSignal.timeout(6000),...(outer?[outer]:[])]);
    let outcome='success',status:number|undefined;
    try{
      const response=await this.fetcher('https://api.listenbrainz.org/1/'+operation,{
        method:payload===undefined?'GET':'POST',redirect:'manual',signal,
        headers:{Authorization:'Token '+token,'Content-Type':'application/json','User-Agent':'Hirmos/0.1'},
        ...(payload===undefined?{}:{body:JSON.stringify(payload)}),
      });status=response.status;
      if(!response.ok){await response.body?.cancel();const wait=parseRetryAfter(response.headers.get('retry-after'));
        throw new ListenBrainzError([401,403].includes(status)?'authorization':'http_'+status,isRetryableStatus(status),wait===null?null:Date.now()+wait);}
      if(status!==200||response.headers.has('content-range')){await response.body?.cancel();throw new ListenBrainzError('invalid_response');}
      const reader=response.body?.getReader(),chunks:Uint8Array[]=[];let size=0;
      const abort=()=>{void reader?.cancel().catch(()=>{});};signal.addEventListener('abort',abort,{once:true});
      try{if(reader)while(true){signal.throwIfAborted();const{done,value}=await reader.read();if(done)break;
        size+=value.length;if(size>16384)throw new ListenBrainzError('invalid_response');chunks.push(value);}
      }finally{signal.removeEventListener('abort',abort);await reader?.cancel().catch(()=>{});}
      signal.throwIfAborted();let body:unknown;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new ListenBrainzError('invalid_response');}
      if(!body||typeof body!=='object'||Array.isArray(body))throw new ListenBrainzError('invalid_response');
      const value=body as Record<string,unknown>;
      if(operation==='validate-token'){
        if(value['valid']===false)throw new ListenBrainzError('authorization');
        if(value['valid']!==true||typeof value['user_name']!=='string'||!value['user_name'].trim()||value['user_name'].length>256)
          throw new ListenBrainzError('invalid_response');
      }else if(value['status']!=='ok')throw new ListenBrainzError('invalid_response');
      return value;
    }catch(error){
      const mapped=error instanceof ListenBrainzError?error:error instanceof MetadataRequestError?
        new ListenBrainzError(error.reason,error.reason==='rate_limited'||error.reason==='temporary',error.retryAt):
        new ListenBrainzError(outer?.aborted?'cancelled':signal.aborted?'timeout':'network',!outer?.aborted);
      outcome=mapped.code;throw mapped;
    }finally{try{this.observe({provider:'listenbrainz',operation,elapsedMs:Math.round(performance.now()-started),outcome,status});}catch{/* telemetry is optional */}}
  }
}
