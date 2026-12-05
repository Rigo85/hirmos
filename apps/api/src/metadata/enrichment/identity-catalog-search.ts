import {z} from 'zod';
import type {EnrichmentRequest,IdentityCandidate,IdentityCatalogMatch,IdentityLocalTrack} from './contracts.js';
import type {ArtistSearchProgress} from './artist-search-progress.js';
import {identityTitle,identityPlaceholder,identityAlbum,matchLevel} from './identity-catalog-policy.js';
import {MetadataRequestError} from './metadata-http.js';
import {createHash} from 'node:crypto';

export class IdentitySearchBudget extends Error {}
export class IdentitySearchLimit extends Error {}
const uuid=z.string().uuid(),text=z.string().min(1).max(4000);
const credits=z.array(z.object({name:z.string().optional(),artist:z.object({id:uuid,name:text})})).max(100);
const recording=z.object({id:uuid,title:text,length:z.number().nonnegative().nullable().optional(),
 disambiguation:z.string().optional(),'artist-credit':credits});
const releaseSearch=z.object({count:z.number().int().nonnegative(),offset:z.number().int().nonnegative(),releases:z.array(z.object({id:uuid,title:text})).max(100)});
const recordingSearch=z.object({count:z.number().int().nonnegative(),offset:z.number().int().nonnegative(),recordings:z.array(recording).max(100)});
const release=z.object({id:uuid,title:text,date:z.string().optional(),'artist-credit':credits,
 media:z.array(z.object({position:z.number().int().positive(),'track-count':z.number().int().nonnegative(),
 tracks:z.array(z.object({id:uuid,title:text,position:z.number().int().positive(),length:z.number().nonnegative().nullable().optional(),
 'artist-credit':credits.optional(),recording:recording.omit({'artist-credit':true}).extend({'artist-credit':credits.optional()})})).max(2000)})).max(100)});
const quote=(s:string)=>`"${s.replace(/[+\-!(){}\[\]^"~*?:\\/|&]/g,'\\$&')}"`;
export interface CatalogSearchState {cursor:number;blocked:boolean}
/** Fetches complete comparisons, retaining intermediate pages in a shared durable
 * query cache. Cursor advances only after all candidate batches for a track finish. */
export class IdentityCatalogSearch {
 private requests=0;
 private readonly localCache=new Map<string,unknown>();
 constructor(private readonly get:(url:URL,operation:string)=>Promise<unknown>,private readonly progress?:ArtistSearchProgress,private readonly document?:(url:URL,body:unknown)=>void){}
 private async read<T>(url:URL,schema:z.ZodType<T>,request:EnrichmentRequest):Promise<T>{
  request.signal?.throwIfAborted();
  const key=createHash('sha256').update(url.href).digest('hex');
  const cached=await this.progress?.cached?.(key)??this.localCache.get(key);
  if(cached!==undefined&&cached!==null){const parsed=schema.safeParse(cached);if(parsed.success){this.document?.(url,cached);return parsed.data;}}
  if(this.requests>=8||Date.now()>request.deadlineAt-1500)throw new IdentitySearchBudget();
  this.requests++;
  const raw=await this.get(url,'identity-catalog'),parsed=schema.safeParse(raw);
  if(!parsed.success)throw new MetadataRequestError('invalid_response');
  this.document?.(url,raw);await this.progress?.cache?.(key,raw);this.localCache.set(key,raw);
  return parsed.data;
 }
 private async pages<T extends {id:string}>(path:string,query:string,schema:z.ZodType<{count:number;offset:number}>,field:string,request:EnrichmentRequest,prefix=''):Promise<T[]>{
  const rows=new Map<string,T>();let total:number|null=null,offset=0,pass=0;const keys:string[]=[];
  while(pass<3){
   const url=new URL(`https://musicbrainz.org/ws/2/${path}/`);
   url.search=new URLSearchParams({query:prefix?`(${query}) AND ${path==='recording'?'rid':'reid'}:${prefix}*`:query,fmt:'json',limit:String(Math.min(100,500-offset)),offset:String(offset)}).toString();
   keys.push(createHash('sha256').update(url.href).digest('hex'));
   const body=await this.read(url,schema,request),page=(body as unknown as Record<string,unknown>)[field] as T[];
   if(total!==null&&total!==body.count){
    // A changing dataset is incomplete evidence. Invalidate this snapshot and
    // leave it for semantic reevaluation, never an endless one-minute retry.
    await this.progress?.evict?.(keys);for(const key of keys)this.localCache.delete(key);throw new IdentitySearchLimit();
   }
   if(body.offset!==offset||!page.length&&body.count>offset)throw new MetadataRequestError('invalid_response');
   total=body.count;
   if(total>2000||prefix.length>2)throw new IdentitySearchLimit();
   if(prefix&&page.some(r=>!r.id.startsWith(prefix)))throw new MetadataRequestError('invalid_response');
   if(total>500){
    if(prefix.length>=2)throw new IdentitySearchLimit();
    for(const digit of '0123456789abcdef')for(const row of await this.pages<T>(path,query,schema,field,request,prefix+digit))rows.set(row.id,row);
    if(rows.size!==total)throw new IdentitySearchLimit();
    return [...rows.values()];
   }
   if(new Set(page.map(r=>r.id)).size!==page.length)throw new MetadataRequestError('invalid_response');
   for(const r of page)rows.set(r.id,r);
   const end=offset+page.length;
   if(end>total||rows.size>total)throw new MetadataRequestError('invalid_response');
   if(end===total){
    if(rows.size===total)return [...rows.values()];
    pass++;offset=0;
   }else offset=pass>0?Math.max(offset+1,end-20*pass):end;
  }
  throw new IdentitySearchLimit();
 }

 async track(local:IdentityLocalTrack,candidates:IdentityCandidate[],request:EnrichmentRequest):Promise<void>{
  const found=new Map(candidates.map(c=>[c.reference.id,[] as IdentityCatalogMatch[]]));
  const base=identityTitle(local.title).base;
  const add=(creditIds:string[],match:IdentityCatalogMatch)=>{
   if(identityTitle(match.title,match.description??'').base!==base)return;
   for(const id of new Set(creditIds))found.get(id)?.push(match);
  };
  if(!base)return;
  // Fixed batches bound URL length. Every batch must finish before a negative
  // for any rival is usable. Cached pages allow resuming mid-batch after restart.
  const ids=[...found.keys()].sort();
  for(let i=0;i<ids.length;i+=20){
   const query=`recording:${quote(base)} AND (${ids.slice(i,i+20).map(id=>`arid:${id}`).join(' OR ')})`;
   const rows=await this.pages<z.infer<typeof recording>>('recording',query,recordingSearch,'recordings',request);
   for(const r of rows)add(r['artist-credit'].map(c=>c.artist.id),{
    localTrackId:local.id,recordingId:r.id,title:r.title,description:r.disambiguation??null,durationMs:r.length??null});
  }
  // Prefer the cheaper complete recording comparison. Edition lookup is needed
  // only when the evidence collected so far cannot discriminate. Never infer a
  // rival's absence from a partial query, and preserve earlier conflicting proofs.
  const levels=candidates.map(c=>Math.max(0,...(found.get(c.reference.id)??[]).map(m=>matchLevel(local,m)),
    ...(c.corroboration?.catalog?.matches??[]).map(m=>{const t=request.identityCatalog?.find(t=>t.id===m.localTrackId);return t?matchLevel(t,m):0;}))).sort((a,b)=>b-a);
  const recordingDiscriminates=levels[0]!>=2&&levels[0]!>(levels[1]??0);
  // A release query is independent of the artist's name and therefore reusable
  // by every artist credited on the same compilation. Year is not a hard filter.
  if(!recordingDiscriminates&&local.album&&!identityPlaceholder(local.album)){
   const releases=await this.pages<z.infer<typeof releaseSearch>['releases'][number]>('release',`release:${quote(identityAlbum(local.album))}`,releaseSearch,'releases',request);
   for(const r of releases.filter(r=>identityAlbum(r.title)===identityAlbum(local.album))){
    const data=await this.read(new URL(`https://musicbrainz.org/ws/2/release/${r.id}?inc=recordings+artist-credits&fmt=json`),release,request);
    if(data.id!==r.id||data.media.some(m=>m.tracks.length!==m['track-count']))throw new MetadataRequestError('invalid_response');
    for(const medium of data.media)for(const t of medium.tracks){
     add((t['artist-credit']??t.recording['artist-credit']??[]).map(c=>c.artist.id),{
      localTrackId:local.id,recordingId:t.recording.id,title:t.title,description:t.recording.disambiguation??null,durationMs:t.length??t.recording.length??null,
      release:{id:data.id,title:data.title,date:data.date??null,position:t.position,medium:medium.position,mediumCount:data.media.length,
       trackCount:data.media.reduce((n,m)=>n+m['track-count'],0),artistNames:data['artist-credit'].map(c=>c.name??c.artist.name)}});
    }
   }
  }
  for(const c of candidates){
   const evidence=c.corroboration!.catalog??={checkedTrackIds:[],matches:[],exhausted:false};
   if(!evidence.checkedTrackIds.includes(local.id)){
    const matches=found.get(c.reference.id)!;
    if(evidence.matches.length+matches.length>500)throw new IdentitySearchLimit();
   }
  }
  // Commit this comparison in memory atomically, after all queries validate.
  for(const c of candidates){
   const evidence=c.corroboration!.catalog!;
   if(!evidence.checkedTrackIds.includes(local.id)){
    evidence.checkedTrackIds.push(local.id);evidence.matches.push(...found.get(c.reference.id)!);
   }
  }
 }
}
