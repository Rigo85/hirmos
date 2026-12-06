import {createHash,randomUUID} from 'node:crypto';
import type {Database} from '../../db/database.js';
import {MetadataRequestError} from './metadata-http.js';

export interface BiographyDocument {
  entityId:string; language:string; title:string; revision:string; url:string; text:string;
}
export interface BiographyTranslationInfo {
  provider:string; providerName:string; providerUrl:string; sourceLanguage:string;
  targetLanguage:'en'; translatedAt:string; sourceHash:string;
}
export interface TextTranslationProvider {
  readonly id:string; readonly revision:string; readonly name:string; readonly url:string;
  readonly credentialRevision:string;
  supportsLanguage(language:string):boolean;
  translate(text:string,source:string,target:'en',options:{deadlineAt:number;signal?:AbortSignal;beforeAttempt:()=>Promise<void>}):Promise<string>;
}
export interface BiographyTranslator {
  supportsLanguage(language:string):boolean;
  translate(document:BiographyDocument,options:{deadlineAt:number;signal?:AbortSignal}):Promise<{text:string;translation:BiographyTranslationInfo}>;
}
type CacheRow={translated_text:string|null;translated_at:Date|null;lease_until:Date|null;
  last_failure:string|null;retry_at:Date;credential_revision:string|null};

/** Independent of artist publication and replaceable translation vendors. No
 * network I/O inside a transaction. Revisions with identical text reuse a result. */
export class CachedBiographyTranslator implements BiographyTranslator {
  constructor(private readonly db:Database,private readonly provider:TextTranslationProvider,private readonly dailyLimit=10000){
    if(!Number.isSafeInteger(dailyLimit)||dailyLimit<1||dailyLimit>10000)throw Error('Invalid translation daily limit');
  }
  supportsLanguage(language:string){return language!=='en'&&this.provider.supportsLanguage(language);}
  async translate(document:BiographyDocument,options:{deadlineAt:number;signal?:AbortSignal}){
    options.signal?.throwIfAborted();
    if(!this.db.transaction)throw Error('Translation requires PostgreSQL transactions');
    const size=[...document.text].length;
    if(!/^Q[1-9][0-9]*$/.test(document.entityId)||!this.supportsLanguage(document.language)||!size||size>this.dailyLimit)
      throw new MetadataRequestError('permanent',null,'translation_input_limit');
    const hash=createHash('sha256').update(document.text).digest('hex');
    const key=createHash('sha256').update(JSON.stringify([this.provider.id,this.provider.revision,document.entityId,document.language,'en',hash])).digest('hex');
    const owner=randomUUID();
    const ready=await this.db.transaction(async tx=>{
      await tx.query("SET LOCAL lock_timeout='2s'");
      await tx.query(`INSERT INTO metadata_biography_translations(cache_key,provider,provider_revision,source_document,source_hash,source_language,target_language)
        VALUES($1,$2,$3,$4,$5,$6,'en') ON CONFLICT DO NOTHING`,[key,this.provider.id,this.provider.revision,JSON.stringify(document),hash,document.language]);
      const row=(await tx.query<CacheRow>(`SELECT translated_text,translated_at,lease_until,last_failure,retry_at,credential_revision
        FROM metadata_biography_translations WHERE cache_key=$1 FOR UPDATE`,[key])).rows[0]!;
      if(row.translated_text&&row.translated_at)return {text:row.translated_text,at:row.translated_at.toISOString()};
      if(row.lease_until&&row.lease_until.getTime()>Date.now())throw new MetadataRequestError('temporary',row.lease_until.getTime(),'translation_in_progress');
      if(row.last_failure&&row.credential_revision===this.provider.credentialRevision){
        if(['authorization','configuration'].includes(row.last_failure))throw new MetadataRequestError('authorization',null,'translation_credential');
        if(row.retry_at.getTime()>Date.now())throw new MetadataRequestError(row.last_failure as MetadataRequestError['reason'],row.retry_at.getTime(),'translation_deferred');
      }
      await tx.query(`UPDATE metadata_biography_translations SET lease_owner=$2,lease_until=clock_timestamp()+interval '60 seconds',
        source_document=$3,credential_revision=$4 WHERE cache_key=$1`,[key,owner,JSON.stringify(document),this.provider.credentialRevision]);
      return null;
    });
    let result=ready;
    if(!result)try{
      options.signal?.throwIfAborted();
      const translated=await this.provider.translate(document.text,document.language,'en',{...options,beforeAttempt:async()=>{
        options.signal?.throwIfAborted();
        const budget=await this.db.query<{reserved_characters:number}>(`INSERT INTO metadata_translation_usage(provider,usage_day,reserved_characters,attempts)
          SELECT $1,(clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date,$2,1
          WHERE EXISTS(SELECT 1 FROM metadata_biography_translations WHERE cache_key=$4 AND lease_owner=$5 AND lease_until>clock_timestamp())
          ON CONFLICT(provider,usage_day) DO UPDATE SET reserved_characters=metadata_translation_usage.reserved_characters+$2,
            attempts=metadata_translation_usage.attempts+1
          WHERE metadata_translation_usage.reserved_characters+$2<=$3 RETURNING reserved_characters`,[this.provider.id,size,this.dailyLimit,key,owner]);
        if(!budget.rowCount){
          const reset=(await this.db.query<{at:Date}>(`SELECT ((clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date+1)::timestamp
            AT TIME ZONE 'America/Los_Angeles' AS at`)).rows[0]!.at;
          throw new MetadataRequestError('rate_limited',reset.getTime()+60000,'translation_daily_quota');
        }
      }});
      if(!translated.trim()||translated.length>200000)throw new MetadataRequestError('invalid_response',null,'translation_text');
      const row=(await this.db.query<{translated_at:Date}>(`UPDATE metadata_biography_translations SET translated_text=$3,
        translated_at=clock_timestamp(),lease_owner=NULL,lease_until=NULL,last_failure=NULL,retry_at='-infinity'
        WHERE cache_key=$1 AND lease_owner=$2 AND lease_until>clock_timestamp() RETURNING translated_at`,[key,owner,translated])).rows[0];
      if(!row)throw new MetadataRequestError('temporary',null,'translation_lease_lost');
      result={text:translated,at:row.translated_at.toISOString()};
    }catch(error){
      const failure=error instanceof MetadataRequestError?error:new MetadataRequestError('temporary');
      const next=failure.retryAt??Date.now()+(failure.reason==='temporary'?60000:failure.reason==='rate_limited'?3600000:86400000);
      await this.db.query(`UPDATE metadata_biography_translations SET lease_owner=NULL,lease_until=NULL,last_failure=$3,retry_at=$4
        WHERE cache_key=$1 AND lease_owner=$2`,[key,owner,failure.reason,new Date(next)]);
      options.signal?.throwIfAborted();throw failure;
    }
    return {text:result.text,translation:{provider:this.provider.id,providerName:this.provider.name,providerUrl:this.provider.url,
      sourceLanguage:document.language,targetLanguage:'en' as const,translatedAt:result.at,sourceHash:hash}};
  }
}
