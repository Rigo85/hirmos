import {randomUUID,createHash} from 'node:crypto';
import type {Database} from '../../db/database.js';
import type {MailProvider} from '../../mail/mail-provider.js';
import {readFile} from 'node:fs/promises';
import {z} from 'zod';

export async function configuredReportDelivery(path:string|undefined,mail:MailProvider|null):Promise<ReportDelivery|undefined>{
 if(!path)return undefined;
 const value=z.object({enabled:z.boolean(),sourceId:z.uuid(),channel:z.enum(['email','telegram']),destination:z.string().min(1).max(320),tokenFile:z.string().optional(),startAt:z.iso.datetime().optional()}).strict()
  .parse(JSON.parse(await readFile(path,'utf8')));
 if(!value.enabled)return undefined;
 if(!value.startAt)throw Error('Report activation requires an explicit startAt to avoid historical sends');
 if(value.channel==='email'){if(!mail)throw Error('Report email requires configured SMTP');return {...emailReportDelivery(value.sourceId,value.destination,mail),startAt:value.startAt};}
 if(!value.tokenFile)throw Error('Report Telegram requires a private token file');
 return {...telegramReportDelivery(value.sourceId,value.destination,(await readFile(value.tokenFile,'utf8')).trim()),startAt:value.startAt};
}

export class ReportDeliveryError extends Error {
 constructor(readonly outcome:'retry'|'failed'|'uncertain',readonly retryAfterMs=0){super(`Metadata report delivery ${outcome}`);}
}
export interface ReportDelivery {
 sourceId:string;channel:'email'|'telegram';destinationKey:string;startAt?:string;
 send(text:string,deliveryId:string,attempt:number):Promise<void>;
}
export function emailReportDelivery(sourceId:string,to:string,mail:MailProvider):ReportDelivery{
 if(!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to))throw Error('Invalid report recipient');
 return {sourceId,channel:'email',destinationKey:to,send:async(text,deliveryId,attempt)=>{
  try{await mail.send({deliveryId,attempt,to,subject:'Hirmos: revisión de metadatos',text,html:'<pre>'+text.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]!))+'</pre>'});}
  catch(error){const e=error as {responseCode?:number;code?:string};
   if(e.responseCode)throw new ReportDeliveryError(e.responseCode>=400&&e.responseCode<500?'retry':'failed');
   if(['ECONNREFUSED','EHOSTUNREACH','ENETUNREACH','ENOTFOUND','EAI_AGAIN'].includes(e.code??''))throw new ReportDeliveryError('retry');
   throw new ReportDeliveryError(e.code==='EAUTH'?'failed':'uncertain');}
 }};
}
export function telegramReportDelivery(sourceId:string,chat:string,token:string,fetcher:typeof fetch=fetch):ReportDelivery{
 if(!/^-?\d+$/.test(chat)||!/^\d+:[A-Za-z0-9_-]+$/.test(token))throw Error('Invalid Telegram report configuration');
 return {sourceId,channel:'telegram',destinationKey:chat,send:async text=>{
  let response:Response;
  try{response=await fetcher(`https://api.telegram.org/bot${token}/sendMessage`,{method:'POST',redirect:'error',
   headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:chat,text}),signal:AbortSignal.timeout(15000)});}
  catch{throw new ReportDeliveryError('uncertain');}
  if(response.status===429){const body=await response.json().catch(()=>null) as {parameters?:{retry_after?:number}}|null;
   const retry=Number(body?.parameters?.retry_after??response.headers.get('retry-after')??0);
   throw new ReportDeliveryError('retry',Number.isFinite(retry)&&retry>0?retry*1000:0);}
   if(response.status>=500)throw new ReportDeliveryError('uncertain');
  if(!response.ok)throw new ReportDeliveryError('failed');
  const body=await response.json().catch(()=>null) as {ok?:boolean}|null;if(body?.ok!==true)throw new ReportDeliveryError('uncertain');
 }};
}

/** Independent from enrichment. Missing configuration means no worker/no sends.
 * Stable intention + lease recover a restart; ambiguous sends require review,
 * since SMTP/Telegram do not promise an idempotent delivery API. */
export class ReviewNotificationWorker {
 private timer:NodeJS.Timeout|null=null;private active:Promise<void>|null=null;private stopped=true;
 constructor(private readonly db:Database,private readonly delivery:ReportDelivery,
  private readonly observe:(event:object)=>void=()=>{}){}
 start(){if(!this.stopped)return;this.stopped=false;this.schedule();}
 async stop(){this.stopped=true;if(this.timer)clearTimeout(this.timer);await this.active;}
 private schedule(){if(this.stopped)return;this.timer=setTimeout(()=>{this.active=this.tick().catch(()=>this.emit({outcome:'report_dispatch_failed'}))
  .finally(()=>{this.active=null;this.schedule();});},15000);this.timer.unref();}
 async tick():Promise<void>{
  const d=this.delivery,key=createHash('sha256').update(d.destinationKey).digest('hex'),lease=randomUUID();
  const row=await this.db.transaction!(async tx=>{
   // Only this explicitly configured source/destination. Old sends are not
   // redirected to a new recipient by changing configuration.
   await tx.query(`INSERT INTO metadata_review_deliveries(pass_id,channel,destination_hash)
    SELECT p.id,$2,$3 FROM metadata_review_passes p JOIN music_sources s ON s.id=p.source_id AND s.enabled
     WHERE p.source_id=$1 AND p.state<>'running' AND p.closed_at >= $4::timestamptz
     AND COALESCE((p.summary->>'new')::int,0)+COALESCE((p.summary->>'changed')::int,0)+COALESCE((p.summary->>'resolved')::int,0)+COALESCE((p.summary->>'reopened')::int,0)>0
     AND NOT EXISTS(SELECT 1 FROM metadata_review_deliveries e WHERE e.pass_id=p.id AND e.channel=$2) ON CONFLICT DO NOTHING`,[d.sourceId,d.channel,key,d.startAt??'1970-01-01T00:00:00Z']);
   await tx.query(`UPDATE metadata_review_deliveries SET state='uncertain',last_error='lease_expired_after_send',lease_id=NULL,lease_until=NULL
    WHERE state='sending' AND lease_until<=clock_timestamp() AND channel=$1 AND destination_hash=$2
    AND pass_id IN (SELECT id FROM metadata_review_passes WHERE source_id=$3)`,[d.channel,key,d.sourceId]);
   return (await tx.query<{id:string;pass_id:string;attempts:number;summary:Record<string,number>;state:string}>(`WITH chosen AS (
     SELECT e.id FROM metadata_review_deliveries e JOIN metadata_review_passes p ON p.id=e.pass_id JOIN music_sources s ON s.id=p.source_id AND s.enabled
     WHERE p.source_id=$1 AND p.closed_at >= $5::timestamptz AND e.channel=$2 AND e.destination_hash=$3 AND e.state='pending' AND e.available_at<=clock_timestamp()
     ORDER BY p.closed_at,e.id FOR UPDATE OF e SKIP LOCKED LIMIT 1)
    UPDATE metadata_review_deliveries e SET state='sending',attempts=attempts+1,lease_id=$4,lease_until=clock_timestamp()+interval '90 seconds'
     FROM chosen c,metadata_review_passes p WHERE e.id=c.id AND p.id=e.pass_id RETURNING e.id,e.pass_id,e.attempts,p.summary,p.state`,[d.sourceId,d.channel,key,lease,d.startAt??'1970-01-01T00:00:00Z'])).rows[0];
  });
  if(!row)return;
  const s=row.summary,text=`Hirmos — revisión de metadatos (${row.state==='partial'?'parcial':'completa'}).\nPase: ${row.pass_id}\n`+
   `Total: ${s.total??0}. Nuevos: ${s.new??0}; modificados: ${s.changed??0}; resueltos: ${s.resolved??0}; reabiertos: ${s.reopened??0}; sin cambios: ${s.unchanged??0}.\n`+
   `Revisión de datos: ${s.data??0}. Fallos técnicos: ${s.technical??0}. Incompletos: ${s.incomplete??0}.\nConsulta el informe administrativo local para ver artistas y evidencia.`;
  let state='sent',at:Date|null=null,reason:string|null=null;
  try{await d.send(text,row.id,row.attempts);}catch(error){const e=error instanceof ReportDeliveryError?error:new ReportDeliveryError('uncertain');
   state=e.outcome==='retry'&&row.attempts<5?'pending':e.outcome==='uncertain'?'uncertain':'failed';reason=e.outcome;
   if(state==='pending')at=new Date(Date.now()+Math.max(e.retryAfterMs,60000*2**(row.attempts-1)*(1+Math.random()*0.25)));}
  await this.db.query(`UPDATE metadata_review_deliveries SET state=$3,available_at=COALESCE($4,available_at),last_error=$5,
    sent_at=CASE WHEN $3='sent' THEN clock_timestamp() ELSE sent_at END,lease_id=NULL,lease_until=NULL
    WHERE id=$1 AND state='sending' AND lease_id=$2 AND lease_until>clock_timestamp()`,[row.id,lease,state,at,reason]);
  this.emit({outcome:'report_delivery',state,attempt:row.attempts});
 }
 private emit(event:object){try{this.observe(event);}catch{/* No message bodies/tokens in telemetry. */}}
}
