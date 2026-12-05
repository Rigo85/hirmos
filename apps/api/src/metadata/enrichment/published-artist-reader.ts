import type {ArtistGenreTag,MetadataAttribution} from '@hirmos/contracts';
import type {Database} from '../../db/database.js';
import {CatalogRepository} from '../../activity/catalog-repository.js';
import type {ObjectStore} from '../../cache/object-store.js';
import {KNOWN_IMAGE_PLACEHOLDERS} from '../../cache/image-refresh-policy.js';
import type {SourceAlbum,SourceArtist,SourceMedia,SourceTrack} from '../../music-source/music-source-adapter.js';
import {catalogTransaction,CatalogContextChanged,prepareArtist,transactionDatabase} from './catalog-context.js';
import {EnrichmentRepository} from './enrichment-repository.js';
import {ArtistImageRepository} from './artist-image-repository.js';
import {PopularRepository} from './popular-repository.js';
import {RelatedRepository} from './related-repository.js';
import {GenreRepository} from './genre-repository.js';
import type {Provenance} from './contracts.js';

export interface PublishedArtistData {
  artist:SourceArtist;albums:SourceAlbum[];songCount:number|null;genres:ArtistGenreTag[];
  biography:string|null;externalUrl:string|null;similarArtists:SourceArtist[];topTracks:SourceTrack[];
  hasImage:boolean;metadataAttribution:MetadataAttribution[];
}
export interface PublishedArtistAccess {
  detail(sourceId:string,requestedId:string):Promise<PublishedArtistData>;
  genres(sourceId:string,requestedId:string):Promise<{genres:ArtistGenreTag[];metadataAttribution:MetadataAttribution[]}>;
  image(sourceId:string,requestedId:string,signal?:AbortSignal):Promise<SourceMedia|null>;
  imageReferences(sourceId:string,requestedIds:readonly string[]):Promise<ReadonlySet<string>>;
}

/** Local reads only. No provider, fetcher or legacy writer is reachable here.
 * Preparation uses confirmed aliases; a short transaction keeps SQL fields
 * coherent. Image inspection/decoding runs before that transaction. */
export class PublishedArtistReader implements PublishedArtistAccess {
  public constructor(private readonly db:Database,private readonly store:ObjectStore,private readonly policyRevision:string){}

  /** Batch presence hint for cards, not permission to serve bytes. The image
   * route still verifies current identity, the object and its checksum. No HTTP,
   * decoding every portrait or new enrichment work while listing the library. */
  public async imageReferences(sourceId:string,requestedIds:readonly string[]):Promise<ReadonlySet<string>>{
    if(!requestedIds.length)return new Set();
    const rows=await this.db.query<{requested_id:string}>(`WITH requested AS MATERIALIZED (
      SELECT n.remote_artist_id requested_id,n.preferred_id artist_id FROM hirmos_artist_navigation n
      WHERE n.source_id=$1 AND n.remote_artist_id=ANY($2::text[]) AND n.preferred_id IS NOT NULL
    ) SELECT r.requested_id FROM requested r JOIN catalog_artists a ON a.source_id=$1 AND a.remote_artist_id=r.artist_id
      LEFT JOIN metadata_enrichment_targets t ON t.source_id=$1 AND t.remote_artist_id=r.artist_id
      LEFT JOIN metadata_enrichment_selections s ON s.source_id=$1 AND s.remote_artist_id=r.artist_id AND s.capability='image'
      WHERE a.missing_since IS NULL AND EXISTS(SELECT 1 FROM cache_entries c WHERE c.source_id=$1 AND c.namespace='image'
        AND c.content_hash<>ALL($3::text[]) AND (
        (s.identity_hash=t.identity_hash AND c.remote_entity_id=s.selected->>'remoteId'
          AND c.content_hash=s.selected->'value'->>'contentHash')
        OR EXISTS(SELECT 1 FROM hirmos_preserved_artist_metadata pm WHERE pm.source_id=$1 AND pm.preferred_id=r.artist_id AND pm.capability='image' AND pm.selected->>'remoteId'=c.remote_entity_id AND pm.selected->'value'->>'contentHash'=c.content_hash)
        OR (s.remote_artist_id IS NULL AND a.cover_art_id IS NOT NULL AND c.remote_entity_id=a.cover_art_id
          AND c.variant IN ('128','320','640'))))`,[sourceId,[...new Set(requestedIds)],[...KNOWN_IMAGE_PLACEHOLDERS]]);
    return new Set(rows.rows.map(r=>r.requested_id));
  }

  public detail(sourceId:string,requestedId:string):Promise<PublishedArtistData>{
    return retryContext(async()=>{
      const p=await prepareArtist(this.db,sourceId,requestedId,this.policyRevision);
      const image=await new ArtistImageRepository(this.db,this.store).read(p);
      await image?.media.body.cancel();
      return catalogTransaction(this.db,sourceId,p.epoch,async tx=>{
        const target=(await tx.query<{revision:string}>(`SELECT revision::text FROM metadata_enrichment_targets
          WHERE source_id=$1 AND remote_artist_id=$2 FOR UPDATE`,[sourceId,p.artistId])).rows[0];
        if(target?.revision!==p.revision)throw new CatalogContextChanged();
        const imageRevision=(await tx.query<{revision:string}>(`SELECT revision::text FROM metadata_enrichment_selections
          WHERE source_id=$1 AND remote_artist_id=$2 AND capability='image'`,[sourceId,p.artistId])).rows[0]?.revision??null;
        if(image&&imageRevision!==image.revision)throw new CatalogContextChanged();
        const db=transactionDatabase(tx),catalog=new CatalogRepository(db);
        const artist=(await summaries(db,sourceId,[p.artistId]))[0];if(!artist)throw new CatalogContextChanged();
        const library=await catalog.artistLibrary(sourceId,[...p.context.memberIds]);
        const biography=await new EnrichmentRepository(db).biographyView(p);
        const popular=await new PopularRepository(db).read(p);
        const related=await new RelatedRepository(db).read(p);
        const genres=await new GenreRepository(db).read(p);
        const tracks=popular?(await catalog.tracksByIds(sourceId,popular.selection.value.trackIds)).map(track=>{
          const label=popular.selection.value.entries.find(e=>e.trackId===track.id)?.choice?.versionLabel;
          return label?{...track,versionLabel:label}:track;
        }):[];
        const similar=related?await summaries(db,sourceId,related.selection.value.entries.map(e=>e.remoteArtistId)):[];
        const credits:MetadataAttribution[]=[];
        if(biography)credits.push(credit('biography',biography.kind==='legacy',[biography.provenance]));
        if(image)credits.push(credit('image',image.kind==='legacy',[image.selection.provenance]));
        if(popular)credits.push(credit('popular',popular.kind==='legacy',[popular.selection.provenance]));
        if(related)credits.push(credit('related',related.kind==='legacy',[related.selection.provenance]));
        if(genres)credits.push(credit('genres',genres.kind==='legacy',genres.selection.sources.flatMap(s=>s.provenance?[s.provenance]:[])));
        return {artist,albums:library?.albums??[],songCount:library?.songCount??null,genres:genres?.tags??[],
          biography:biography?.value.text??null,externalUrl:publicMetadataUrl(biography?.value.url??null),
          similarArtists:similar,topTracks:tracks,hasImage:!!image,metadataAttribution:credits.filter(c=>c.sources.length>0)};
      });
    });
  }

  public genres(sourceId:string,requestedId:string){return retryContext(async()=>{
    const p=await prepareArtist(this.db,sourceId,requestedId,this.policyRevision);
    const genres=await new GenreRepository(this.db).read(p);
    const attribution=genres?credit('genres',genres.kind==='legacy',genres.selection.sources.flatMap(s=>s.provenance?[s.provenance]:[])):null;
    return {genres:genres?.tags??[],metadataAttribution:attribution?.sources.length?[attribution]:[]};
  });}

  public image(sourceId:string,requestedId:string,signal?:AbortSignal){return retryContext(async()=>{
    signal?.throwIfAborted();
    const p=await prepareArtist(this.db,sourceId,requestedId,this.policyRevision);
    const found=await new ArtistImageRepository(this.db,this.store).read(p);
    if(signal?.aborted){await found?.media.body.cancel();signal.throwIfAborted();}
    return found?.media??null;
  });}
}

async function summaries(db:Database,sourceId:string,ids:string[]):Promise<SourceArtist[]>{
  if(!ids.length)return [];
  const rows=(await db.query<{remote_artist_id:string;name:string;cover_art_id:string|null;album_count:number;musicbrainz_artist_id:string|null}>(`
    SELECT remote_artist_id,name,cover_art_id,album_count,musicbrainz_artist_id FROM catalog_artists
    WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) AND missing_since IS NULL`,[sourceId,ids])).rows;
  const byId=new Map(rows.map(r=>[r.remote_artist_id,r]));
  return [...new Set(ids)].flatMap(id=>{const r=byId.get(id);return r?[{id,name:r.name,coverArtId:r.cover_art_id,
    albumCount:r.album_count,musicBrainzId:r.musicbrainz_artist_id,favorite:false}]:[];});
}
function credit(field:MetadataAttribution['field'],historical:boolean,provenances:Array<Pick<Provenance,'attribution'>>):MetadataAttribution{
  const unique=new Map<string,MetadataAttribution['sources'][number]>();
  for(const p of provenances)for(const a of p.attribution){const item={name:a.name,url:publicMetadataUrl(a.url),license:a.license};
    unique.set(JSON.stringify(item),item);}
  return {field,historical,sources:[...unique.values()]};
}
export function publicMetadataUrl(value:string|null):string|null{
  if(!value)return null;
  try{const u=new URL(value);return ['https:','http:'].includes(u.protocol)&&!u.username&&!u.password?u.href:null;}catch{return null;}
}
async function retryContext<T>(operation:()=>Promise<T>):Promise<T>{
  try{return await operation();}catch(e){if(!(e instanceof CatalogContextChanged))throw e;return operation();}
}
