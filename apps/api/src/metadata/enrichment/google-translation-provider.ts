import {createHash} from 'node:crypto';
import {z} from 'zod';
import {fetchWithRetry,isRetryableStatus,parseRetryAfter,type ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import {MetadataRequestError} from './metadata-http.js';
import type {TextTranslationProvider} from './biography-translation.js';

// Wikipedia editions with a directly supported Google language code. Fixed and
// auditable: no arbitrary hosts, automatic detection or model routing.
const languages=new Set('af ar az be bg bn bs ca cs cy da de el eo es et eu fa fi fr ga gl gu he hi hr hu hy id is it ja ka kk km kn ko la lo lt lv mk ml mn mr ms mt ne nl no pa pl pt ro ru si sk sl sq sr sv sw ta te th tr uk ur uz vi zh zu'.split(' '));
const responseSchema=z.object({data:z.object({translations:z.array(z.object({translatedText:z.string().trim().min(1).max(200000),
  model:z.literal('nmt').optional()})).length(1)})});

export class GoogleTranslationProvider implements TextTranslationProvider {
  readonly id='google-translate';readonly revision='basic-v2-nmt-text-v1';readonly name='Google Translate';
  readonly url='https://translate.google.com/';readonly credentialRevision:string;
  constructor(private readonly key:string,private readonly fetcher:typeof fetch=fetch,private readonly telemetry?:ThirdPartyTelemetry){
    if(!/^[A-Za-z0-9_-]{30,200}$/.test(key))throw Error('Invalid translation credential file');
    this.credentialRevision=createHash('sha256').update(key).digest('hex').slice(0,24);
  }
  supportsLanguage(language:string){return language==='nb'||languages.has(language);}
  async translate(text:string,source:string,target:'en',options:Parameters<TextTranslationProvider['translate']>[3]):Promise<string>{
    options.signal?.throwIfAborted();
    if(!this.supportsLanguage(source)||target!=='en')throw new MetadataRequestError('configuration',null,'translation_language');
    const remaining=Math.min(12000,options.deadlineAt-Date.now());
    if(remaining<=0)throw new MetadataRequestError('temporary');
    try{
      const response=await fetchWithRetry(async(input,init)=>{
        await options.beforeAttempt();init?.signal?.throwIfAborted();
        const result=await this.fetcher(input,init);
        if(result.status>=300&&result.status<400){await result.body?.cancel();throw new MetadataRequestError('invalid_response',null,'translation_redirect');}
        const max=result.ok?1024*1024:16384;
        const length=result.headers.get('content-length');
        if(length!==null&&(!/^\d+$/.test(length)||Number(length)>max)){
          await result.body?.cancel();throw new MetadataRequestError('invalid_response',null,'translation_body_limit');
        }
        const reader=result.body?.getReader(),chunks:Uint8Array[]=[];let size=0;
        const abort=()=>{void reader?.cancel().catch(()=>undefined);};init?.signal?.addEventListener('abort',abort,{once:true});
        try{if(reader)while(true){init?.signal?.throwIfAborted();const part=await reader.read();if(part.done)break;
          size+=part.value.length;if(size>max)throw new MetadataRequestError('invalid_response',null,'translation_body_limit');chunks.push(part.value);}
        }finally{init?.signal?.removeEventListener('abort',abort);await reader?.cancel().catch(()=>undefined);}
        init?.signal?.throwIfAborted();
        return new Response(Buffer.concat(chunks),{status:result.status,headers:result.headers});
      },new URL('https://translation.googleapis.com/language/translate/v2'),{
        method:'POST',redirect:'manual',headers:{'content-type':'application/json','x-goog-api-key':this.key,accept:'application/json'},
        // Basic NMT uses "no"; durable source provenance keeps Wikipedia's "nb".
        body:JSON.stringify({q:[text],source:source==='nb'?'no':source,target,format:'text',model:'nmt'}),
      },{provider:this.id,operation:'translate-biography',attemptTimeoutMs:Math.min(5000,remaining),totalTimeoutMs:remaining,
        maxAttempts:2,readOnlyPost:true,signal:options.signal,telemetry:this.telemetry});
      const body=await response.text();let json:unknown;
      try{json=JSON.parse(body);}catch{throw new MetadataRequestError('invalid_response',null,'translation_json');}
      if(!response.ok){
        const errors=z.object({error:z.object({errors:z.array(z.object({reason:z.string()})).optional()})}).safeParse(json);
        const reasons=errors.success?errors.data.error.errors?.map(e=>e.reason)??[]:[];
        const quota=reasons.some(r=>['dailyLimitExceeded','userRateLimitExceeded','rateLimitExceeded'].includes(r));
        const delay=parseRetryAfter(response.headers.get('retry-after'));
        throw new MetadataRequestError(quota||response.status===429?'rate_limited':response.status===401||response.status===403?'authorization'
          :isRetryableStatus(response.status)?'temporary':'permanent',delay===null?null:Date.now()+delay,
          reasons.includes('dailyLimitExceeded')?'translation_daily_quota':quota?'translation_rate_quota':'translation_http');
      }
      if(response.status!==200||response.headers.has('content-range'))throw new MetadataRequestError('invalid_response',null,'translation_status');
      const parsed=responseSchema.safeParse(json);
      if(!parsed.success)throw new MetadataRequestError('invalid_response',null,'translation_schema');
      return parsed.data.data.translations[0]!.translatedText;
    }catch(error){
      options.signal?.throwIfAborted();
      const failure=error instanceof MetadataRequestError?error:new MetadataRequestError('temporary',null,'translation_transport');
      this.telemetry?.record({provider:this.id,operation:'translate-biography-result',attempt:1,maxAttempts:1,elapsedMs:0,outcome:'failure',diagnostic:failure.diagnostic});
      throw failure;
    }
  }
}
