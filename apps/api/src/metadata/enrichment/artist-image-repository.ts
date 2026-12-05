import {createHash} from 'node:crypto';
import type {Database} from '../../db/database.js';
import {CacheRepository,type CachedObjectEntry,type ImageVersion} from '../../cache/cache-repository.js';
import {ImageCacheService,imageKey,type PreparedImage} from '../../cache/image-cache-service.js';
import {InvalidCachedImageError} from '../../cache/image-validator.js';
import {ObjectStore} from '../../cache/object-store.js';
import {IMAGE_REVALIDATE_MS} from '../../cache/image-refresh-policy.js';
import type {SourceMedia} from '../../music-source/music-source-adapter.js';
import type {MetadataObservation,MetadataValues,Provenance} from './contracts.js';
import {validateObservation} from './evidence-validation.js';
import {catalogTransaction,CatalogContextChanged,transactionDatabase,type PreparedArtist} from './catalog-context.js';
import {eligible} from './enrichment-repository.js';
import {MetadataRequestError} from './metadata-http.js';

type Tx=Pick<Database,'query'>;
type ImagePositive={value:MetadataValues['image'];provenance:Provenance};
type ImageObservation=Extract<MetadataObservation,{capability:'image'}>;
export type ArtistImageLoader=(sourceId:string,provider:string,locator:MetadataValues['image']['locator'],signal:AbortSignal)=>Promise<SourceMedia>;
export type ImagePublication='published'|'validated'|'retained'|'paused';
export interface ArtistImageSelection {
  remoteId:string;value:ImageVersion;validatedAt:string|null;
  provenance:Omit<Provenance,'observedAt'>&{observedAt:string|null};
}
interface SelectionRow {revision:string;identity_hash:string;selected:ArtistImageSelection;previous:ArtistImageSelection|null;
  previous_identity_hash:string|null;previous_until:Date|null;publication_paused:boolean}
interface TargetRow {revision:string;identity_hash:string;image_reference:string}
interface Verified {selection:ArtistImageSelection;image:PreparedImage}
interface Snapshot {target:TargetRow;remoteId:string;cache:CachedObjectEntry|null;selection:SelectionRow|undefined;
  current:Verified|null;backup:Verified|null;legacy:Verified|null}
export interface StagedArtistImage {provider:string;fingerprint:string;image:PreparedImage;snapshot:Snapshot;observation:ImageObservation}
const SIZE=640;
const remoteId=(reference:string)=>`hirmos-meta:artist-image:${reference}`;

/** One canonical object (original bytes) serves all requested display sizes.
 * ImageCacheService validates candidates; this publisher coordinates the cache
 * pointer with identity/provenance. Its readers never fetch from a provider.
 */
export class ArtistImageRepository {
  private readonly cache:ImageCacheService;
  public constructor(private readonly db:Database,private readonly store:ObjectStore,private readonly allowLegacy=false){
    this.cache=new ImageCacheService(new CacheRepository(db),store);
  }

  public async stage(p:PreparedArtist,observation:ImageObservation,load:ArtistImageLoader,signal:AbortSignal):Promise<StagedArtistImage>{
    if(observation.result.status!=='found')throw Error('An image candidate is required');
    const {provenance,value}=observation.result;validateObservation(observation,provenance.provider);
    if(value.locator.kind==='source-cover'&&(value.locator.sourceId!==p.sourceId||value.locator.coverArtId.startsWith('hirmos-meta:')))
      throw Error('Invalid source image reference');
    const snapshot=await this.snapshot(p);signal.throwIfAborted();
    const candidates=[{locator:value.locator,provenance},...(value.alternatives??[])];
    let lastInvalid=new InvalidCachedImageError('No valid image candidate in the bounded set');
    for(const candidate of candidates){
      signal.throwIfAborted();
      if(candidate.provenance.provider!==provenance.provider||candidate.provenance.persistence!==provenance.persistence
        ||candidate.provenance.origin.providers.some(origin=>!provenance.origin.providers.includes(origin)))continue;
      try{
        const image=await this.cache.prepareCandidate(s=>load(p.sourceId,provenance.provider,candidate.locator,s),signal);
        if(!snapshot.selection?.publication_paused&&snapshot.cache?.rejectedImageHash===image.hash
          &&snapshot.cache.rejectedImageUntil&&snapshot.cache.rejectedImageUntil.getTime()>Date.now())
          throw new InvalidCachedImageError('Image candidate was rejected after rollback');
        const selected={value:{locator:candidate.locator},provenance:candidate.provenance};
        return {provider:provenance.provider,fingerprint:fingerprint(selected),image,snapshot,
          observation:{capability:'image',result:{status:'found',...selected}}};
      }catch(error){
        signal.throwIfAborted();
        if(error instanceof InvalidCachedImageError)lastInvalid=error;
        if(!(error instanceof InvalidCachedImageError)&&!(error instanceof MetadataRequestError
          &&['invalid_response','permanent','configuration'].includes(error.reason)))throw error;
      }
    }
    throw lastInvalid;
  }

  public async adoptLegacy(p:PreparedArtist):Promise<boolean>{
    if(!this.allowLegacy)return false;
    const snap=await this.snapshot(p);if(snap.selection||!snap.legacy)return false;
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p),current=await selected(tx,p);
      if(current||target.image_reference!==snap.target.image_reference)return false;
      const adopted=snap.legacy!;
      // The original entry remains a reference; adopt verified bytes without copying.
      const cache=new CacheRepository(transactionDatabase(tx));
      const published=await cache.publishImage(imageKey(p.sourceId,snap.remoteId,SIZE),snap.cache?.revision??null,async locked=>{
        await this.store.read(adopted.selection.value.relativePath,adopted.image.hash);
        await putPointer(tx,locked,p,adopted.selection,false);
        await saveSelection(tx,p,target.identity_hash,adopted.selection,null,null);
        return true;
      });return published.value===true;
    });
  }

  public async publish(p:PreparedArtist,key:string,stage:StagedArtistImage,order:readonly string[]):Promise<ImagePublication>{
    if(!/^[a-f0-9]{64}$/.test(key)||!order.length||order.length>32||new Set(order).size!==order.length)throw Error('Invalid image policy');
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      await tx.query('SELECT provider FROM metadata_enrichment_providers WHERE source_id=$1 ORDER BY provider FOR UPDATE',[p.sourceId]);
      const target=await currentTarget(tx,p),current=await selected(tx,p),snap=stage.snapshot;
      if(target.image_reference!==snap.target.image_reference||target.identity_hash!==snap.target.identity_hash
        ||(current?.revision??null)!==(snap.selection?.revision??null))return 'retained';
      if(current?.identity_hash===target.identity_hash&&current.publication_paused)return 'paused';
      const rows=(await tx.query<{provider:string;positive:ImagePositive;last_success_at:Date;allowed_origins:string[]}>(`
        SELECT e.provider,e.positive,e.last_success_at,p.allowed_origins FROM metadata_enrichment_evidence e
        JOIN metadata_enrichment_providers p USING(source_id,provider)
        WHERE e.source_id=$1 AND e.remote_artist_id=$2 AND e.capability='image' AND e.context_key=$3
          AND e.last_outcome='found' AND e.positive IS NOT NULL AND e.positive_identity_hash=$4
          AND e.positive_expires_at>clock_timestamp() AND e.attempt_target_revision=$5::bigint
          AND e.attempt_provider_revision=p.revision AND 'image'=ANY(p.capabilities)`,
      [p.sourceId,p.artistId,key,target.identity_hash,p.revision])).rows;
      const candidate=order.map(id=>rows.find(r=>r.provider===id&&eligible(r.positive.provenance,r.allowed_origins))).find(Boolean);
      if(!candidate||candidate.provider!==stage.provider||fingerprint(candidate.positive)!==stage.fingerprint)return 'retained';
      const sameIdentity=current?.identity_hash===target.identity_hash;
      const next:ArtistImageSelection={remoteId:snap.remoteId,value:{contentHash:stage.image.hash,contentType:stage.image.contentType,
        byteLength:stage.image.bytes.byteLength,relativePath:objectPath(stage.image.hash),fetchedAt:candidate.last_success_at.toISOString()},
      validatedAt:candidate.last_success_at.toISOString(),provenance:candidate.positive.provenance};
      if(sameIdentity&&canonical(next)===canonical(current.selected)&&snap.current)return 'retained';
      const unchanged=!!sameIdentity&&content(next)===content(current.selected)&&!!snap.current;
      const cache=new CacheRepository(transactionDatabase(tx));
      const publication=await cache.publishImage(imageKey(p.sourceId,snap.remoteId,SIZE),snap.cache?.revision??null,async locked=>{
        const actual=await locked.get('image',imageKey(p.sourceId,snap.remoteId,SIZE));
        if(actual?.rejectedImageHash===stage.image.hash&&actual.rejectedImageUntil&&actual.rejectedImageUntil.getTime()>Date.now())return 'retained' as const;
        // Lifecycle lock prevents GC racing a newly written or reused object.
        const object=await this.store.put(stage.image.bytes);
        if(object.hash!==stage.image.hash)throw Error('Prepared image changed');
        await putPointer(tx,locked,p,next,true);
        if(unchanged){
          await tx.query(`UPDATE metadata_enrichment_selections SET selected=$3,revision=revision+1
            WHERE source_id=$1 AND remote_artist_id=$2 AND capability='image'`,[p.sourceId,p.artistId,JSON.stringify(next)]);
          return 'validated' as const;
        }
        const previous=snap.current??snap.backup??(!current?snap.legacy:null);
        if(previous&&previous.image.hash!==stage.image.hash){
          await this.store.read(previous.selection.value.relativePath,previous.image.hash);
          await locked.retainPreviousImage(imageKey(p.sourceId,snap.remoteId,SIZE),entry(previous.selection));
        }
        await saveSelection(tx,p,target.identity_hash,next,previous?.selection??null,
          previous?(snap.current?current!.identity_hash:snap.backup?current!.previous_identity_hash:target.identity_hash):null);
        return 'published' as const;
      });return publication.value??'retained';
    });
  }

  public async read(p:PreparedArtist){
    let snap=await this.snapshot(p);
    if(snap.selection&&snap.selection.identity_hash!==snap.target.identity_hash)return null;
    if(snap.selection&&!snap.current&&snap.backup){
      await this.restoreSnapshot(p,snap,false);snap=await this.snapshot(p);
    }
    const valid=snap.selection?snap.current:snap.legacy;if(!valid)return null;
    await catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p),latest=await selected(tx,p);
      if(target.identity_hash!==snap.target.identity_hash||(latest?.revision??null)!==(snap.selection?.revision??null))throw new CatalogContextChanged();
    });
    return {kind:snap.selection?'selected' as const:'legacy' as const,revision:snap.selection?.revision??null,
      selection:valid.selection,media:media(valid.image)};
  }

  public async restore(p:PreparedArtist,expectedRevision:string):Promise<boolean>{
    const snap=await this.snapshot(p);
    if(snap.selection?.revision!==expectedRevision)return false;
    return this.restoreSnapshot(p,snap,true);
  }
  public async resume(p:PreparedArtist,revision:string):Promise<boolean>{
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p);
      return !!(await tx.query(`UPDATE metadata_enrichment_selections SET publication_paused=false,revision=revision+1
        WHERE source_id=$1 AND remote_artist_id=$2 AND capability='image' AND revision=$3::bigint AND identity_hash=$4 RETURNING 1`,
      [p.sourceId,p.artistId,revision,target.identity_hash])).rowCount;
    });
  }

  private async restoreSnapshot(p:PreparedArtist,snap:Snapshot,manual:boolean):Promise<boolean>{
    const backup=snap.backup;if(!backup)return false;
    return catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p),current=await selected(tx,p);
      if(!current||current.revision!==snap.selection?.revision||current.previous_identity_hash!==target.identity_hash
        ||!current.previous_until||current.previous_until.getTime()<=Date.now())return false;
      const published=await new CacheRepository(transactionDatabase(tx)).publishImage(
        imageKey(p.sourceId,snap.remoteId,SIZE),snap.cache?.revision??null,async cache=>{
          if(current.previous_until!.getTime()<=Date.now())return false;
          await this.store.read(backup.selection.value.relativePath,backup.image.hash);
          await putPointer(tx,cache,p,backup.selection,false);
          if(snap.current&&snap.current.image.hash!==backup.image.hash){
            await this.store.read(snap.current.selection.value.relativePath,snap.current.image.hash);
            await cache.retainPreviousImage(imageKey(p.sourceId,snap.remoteId,SIZE),entry(snap.current.selection));
          }else await tx.query("UPDATE cache_entries SET previous_image=NULL,previous_image_expires_at=NULL WHERE namespace='image' AND cache_key=$1",
            [imageKey(p.sourceId,snap.remoteId,SIZE)]);
          if(manual&&current.selected.value.contentHash!==backup.image.hash)await tx.query(`UPDATE cache_entries
            SET rejected_image_hash=$2,rejected_image_until=clock_timestamp()+interval '30 days'
            WHERE namespace='image' AND cache_key=$1`,[imageKey(p.sourceId,snap.remoteId,SIZE),current.selected.value.contentHash]);
          await saveSelection(tx,p,target.identity_hash,backup.selection,snap.current?.selection??null,
            snap.current?current.identity_hash:null,manual);
          if(!manual)await tx.query(`UPDATE metadata_enrichment_evidence SET next_attempt_at=clock_timestamp()+interval '30 seconds'
            WHERE source_id=$1 AND remote_artist_id=$2 AND capability='image'`,[p.sourceId,p.artistId]);
          return true;
        });return published.value===true;
    });
  }

  private async snapshot(p:PreparedArtist):Promise<Snapshot>{
    const captured=await catalogTransaction(this.db,p.sourceId,p.epoch,async tx=>{
      const target=await currentTarget(tx,p),selection=await selected(tx,p);
      const id=selection?.identity_hash===target.identity_hash?selection.selected.remoteId:remoteId(target.image_reference);
      const cache=await new CacheRepository(transactionDatabase(tx)).get('image',imageKey(p.sourceId,id,SIZE));
      // A catalog sync or an old client can repopulate source-cover entries.
      // Their presence is not independent artist-image provenance.
      const legacy=selection||!this.allowLegacy?[]:(await tx.query<{cache_key:string}>(`SELECT e.cache_key FROM catalog_artists a JOIN cache_entries e
        ON e.source_id=a.source_id AND e.remote_entity_id=a.cover_art_id AND e.namespace='image'
        WHERE a.source_id=$1 AND a.remote_artist_id=$2 AND e.variant IN ('128','320','640')
        ORDER BY e.variant::integer DESC`,[p.sourceId,p.artistId])).rows;
      const legacyEntries:Array<CachedObjectEntry|null>=[];
      for(const r of legacy)legacyEntries.push(await new CacheRepository(transactionDatabase(tx)).get('image',r.cache_key));
      return {target,remoteId:id,selection,cache,legacyEntries};
    });
    const verified=async(s:ArtistImageSelection|null|undefined):Promise<Verified|null>=>{
      if(!s)return null;
      try{return {selection:s,image:await this.cache.inspectObject(s.value)};}catch{return null;}
    };
    const {selection,cache,target}=captured;
    const current=cache&&selection?.selected.value.contentHash===cache.contentHash?await verified(selection.selected):null;
    const backup=selection?.previous_identity_hash===target.identity_hash&&selection.previous_until&&selection.previous_until.getTime()>Date.now()
      ?await verified(selection.previous):null;
    let legacy:Verified|null=null;
    for(const old of captured.legacyEntries){if(!old)continue;
      const versions=[version(old),...(old.previousImage&&old.previousImageExpiresAt&&old.previousImageExpiresAt.getTime()>Date.now()?[old.previousImage]:[])];
      for(const value of versions){
        if(!value.fetchedAt)continue;
        legacy=await verified({remoteId:captured.remoteId,value,validatedAt:null,
        provenance:{provider:'legacy-opensubsonic',observedAt:value.fetchedAt,
          origin:{certainty:'unknown',providers:[],evidence:['existing-cached-artist-image']},
          attribution:[{name:'OpenSubsonic',url:null,license:null}],persistence:'review_required'}});
        if(legacy)break;
      }
      if(legacy)break;
    }
    return {...captured,current,backup,legacy};
  }
}
async function currentTarget(tx:Tx,p:PreparedArtist){const r=(await tx.query<TargetRow>(
  'SELECT revision::text,identity_hash,image_reference::text FROM metadata_enrichment_targets WHERE source_id=$1 AND remote_artist_id=$2 FOR UPDATE',
  [p.sourceId,p.artistId])).rows[0];if(!r||r.revision!==p.revision)throw new CatalogContextChanged();return r;}
async function selected(tx:Tx,p:PreparedArtist){return (await tx.query<SelectionRow>(`SELECT revision::text,identity_hash,selected,previous,
  previous_identity_hash,previous_until,publication_paused FROM metadata_enrichment_selections
  WHERE source_id=$1 AND remote_artist_id=$2 AND capability='image' FOR UPDATE`,[p.sourceId,p.artistId])).rows[0];}
async function saveSelection(tx:Tx,p:PreparedArtist,identity:string,next:ArtistImageSelection,previous:ArtistImageSelection|null,previousIdentity:string|null,paused=false){
  await tx.query(`INSERT INTO metadata_enrichment_selections
    (source_id,remote_artist_id,capability,identity_hash,selected,previous,previous_identity_hash,previous_until,publication_paused)
    VALUES ($1,$2,'image',$3,$4,$5,$6,CASE WHEN $5::jsonb IS NULL THEN NULL ELSE clock_timestamp()+interval '30 days' END,$7)
    ON CONFLICT(source_id,remote_artist_id,capability) DO UPDATE SET revision=metadata_enrichment_selections.revision+1,
      identity_hash=EXCLUDED.identity_hash,selected=EXCLUDED.selected,previous=EXCLUDED.previous,
      previous_identity_hash=EXCLUDED.previous_identity_hash,previous_until=EXCLUDED.previous_until,
      publication_paused=EXCLUDED.publication_paused,published_at=clock_timestamp()`,
  [p.sourceId,p.artistId,identity,JSON.stringify(next),previous?JSON.stringify(previous):null,previousIdentity,paused]);
}
async function putPointer(tx:Tx,cache:CacheRepository,p:PreparedArtist,s:ArtistImageSelection,fresh:boolean){
  const key=imageKey(p.sourceId,s.remoteId,SIZE);
  await cache.put({namespace:'image',key,sourceId:p.sourceId,entityType:'artist',remoteEntityId:s.remoteId,imageOwnerArtistId:p.artistId,
    variant:String(SIZE),objectHash:s.value.contentHash,relativePath:s.value.relativePath,byteLength:s.value.byteLength,contentType:s.value.contentType});
  if(fresh)await cache.recordImageAttempt(key,'image',0,IMAGE_REVALIDATE_MS);
  // Adoption/restore preserves source dates; verification of bytes is not a new upstream success.
  if(!s.value.fetchedAt)throw Error('Image observation date is required');
  await tx.query(`UPDATE cache_entries SET fetched_at=$2::timestamptz,validated_at=$2::timestamptz,
    image_last_result='image' WHERE namespace='image' AND cache_key=$1`,[key,s.value.fetchedAt??null]);
}
function version(e:CachedObjectEntry):ImageVersion{return {relativePath:e.relativePath,contentHash:e.contentHash,contentType:e.contentType,
  byteLength:e.byteLength,...(e.fetchedAt?{fetchedAt:e.fetchedAt.toISOString()}:{})};}
function entry(s:ArtistImageSelection):CachedObjectEntry{return {...s.value,fetchedAt:s.value.fetchedAt?new Date(s.value.fetchedAt):undefined};}
function objectPath(hash:string){return `objects/sha256/${hash.slice(0,2)}/${hash.slice(2,4)}/${hash}`;}
function canonical(v:unknown):string{const sort=(x:unknown):unknown=>Array.isArray(x)?x.map(sort):x&&typeof x==='object'
  ?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,sort(v)])):x;return JSON.stringify(sort(v));}
function fingerprint(p:ImagePositive){return createHash('sha256').update(canonical(p)).digest('hex');}
function content(s:ArtistImageSelection){const {fetchedAt:_,...value}=s.value,{observedAt:__,...provenance}=s.provenance;
  return canonical([s.remoteId,value,provenance]);}
function media(image:PreparedImage):SourceMedia{return {status:200,contentType:image.contentType,contentLength:String(image.bytes.byteLength),contentRange:null,
  acceptRanges:null,etag:`"sha256-${image.hash}"`,body:new ReadableStream({start(c){c.enqueue(image.bytes);c.close();}})};}
