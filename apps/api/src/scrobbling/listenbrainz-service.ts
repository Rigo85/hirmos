import {LocalWorkError,databaseFailure} from '../integrations/local-work-error.js';
import {SourceCredentialCipher} from '../music-source/source-credential-cipher.js';
import {ListenBrainzError,type ListenBrainzApi} from './listenbrainz-client.js';
import {ListenBrainzRepository,type Delivery} from './listenbrainz-repository.js';

export class ListenBrainzService {
  private readonly acknowledgements=new Map<string,Delivery>();
  constructor(public readonly repository:ListenBrainzRepository,private readonly cipher:SourceCredentialCipher,private readonly client:ListenBrainzApi){}
  async connect(userId:string,token:string):Promise<void>{
    const username=await this.client.validate(token);
    const encrypted=this.cipher.encrypt({username,password:token});
    await this.repository.connect(userId,username,encrypted.ciphertext,encrypted.keyVersion);
  }
  async renew(userId:string,token:string,requestId:string):Promise<void>{
    const username=await this.client.validate(token),encrypted=this.cipher.encrypt({username,password:token});
    await this.repository.renewCredential(userId,username,encrypted.ciphertext,encrypted.keyVersion,requestId);
  }
  async deliver(signal?:AbortSignal):Promise<boolean>{
    // An accepted response is retried locally, not sent again because PG was busy.
    for(const [key,row] of this.acknowledgements){await this.repository.finish(row,{});this.acknowledgements.delete(key);}
    await this.client.maintain?.();
    const row=await this.repository.claim();if(!row)return false;
    if(!await this.repository.stillActive(row))return true;
    try{
      await this.repository.prepare(row);
      let secret;try{secret=this.cipher.decrypt(row.token_ciphertext,row.key_version);}catch{throw new ListenBrainzError('credential_unreadable');}
      if(secret.username!==row.username)throw new ListenBrainzError('credential_unreadable');
      signal?.throwIfAborted();await this.client.submit(secret.password,row.payload,signal,()=>this.repository.beginDispatch(row));
    }catch(error){
      if(signal?.aborted)return true;
      const sql=databaseFailure(error);
      if(error instanceof LocalWorkError||sql){
        await this.repository.deferLocal(row,error instanceof LocalWorkError?error.reason:sql!.reason,
          error instanceof LocalWorkError?error.retryAt:null);return true;
      }
      const failure=error instanceof ListenBrainzError?error:new ListenBrainzError('internal');
      const retryAt=failure.retryable&&row.attempts<8?new Date(Math.max(failure.retryAt??0,
        Date.now()+Math.min(3600000,30000*2**Math.max(0,row.attempts-1))*(0.8+Math.random()*0.4))):undefined;
      await this.repository.finish(row,{error:failure.code,...(retryAt?{retryAt}:{}),authorization:failure.code==='authorization',
        uncertain:['network','timeout','invalid_response'].includes(failure.code)&&row.attempts>0});
      return true;
    }
    this.acknowledgements.set(row.lease_owner,row);
    await this.repository.finish(row,{});this.acknowledgements.delete(row.lease_owner);
    return true;
  }
}

export class ListenBrainzWorker {
  private timer:ReturnType<typeof setTimeout>|null=null;
  private active:Promise<void>|null=null;
  private controller:AbortController|null=null;
  private stopped=true;
  constructor(private readonly service:ListenBrainzService,private readonly warn:()=>void=()=>{}){}
  start():void{if(!this.stopped)return;this.stopped=false;this.schedule(1000);}
  async stop():Promise<void>{this.stopped=true;if(this.timer)clearTimeout(this.timer);this.timer=null;this.controller?.abort();await this.active;}
  private schedule(ms:number):void{if(this.stopped)return;this.timer=setTimeout(()=>{
    this.timer=null;this.controller=new AbortController();
    this.active=this.run(this.controller.signal).finally(()=>{this.active=null;this.controller=null;});
  },ms);this.timer.unref();}
  private async run(signal:AbortSignal):Promise<void>{try{const worked=await this.service.deliver(signal);this.schedule(worked?1600:5000);}catch{this.warn();this.schedule(30000);}}
}
