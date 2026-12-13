import {snapshotKey,MusicBrainzSqlError,type MusicBrainzSqlReader} from './musicbrainz-sql-session.js';
import {confirmedArtistId} from './contracts.js';
import {resolveMusicBrainzGids} from './musicbrainz-gid-resolution.js';
import type {Database} from '../../db/database.js';
import type {EnrichmentRequest} from './contracts.js';
import type {MusicBrainzArtistRelation} from './musicbrainz-sql-catalog.js';

/** Relations were captured in the same SQL transaction as identity evidence and
 * stored by the sole publicator. A missing relation bundle is not an HTTP fallback. */
export function localMusicBrainzLinks(db:Database){
 return async(request:EnrichmentRequest,id:string)=>{
  const authority=request.artist.confirmedIdentities.find(i=>i.reference.namespace==='musicbrainz'&&i.reference.id===id&&i.identityRevision===request.artist.identityRevision);
  if(!authority)return null;
  const row=(await db.query<{generation:string;links:MusicBrainzArtistRelation[]}>(`SELECT r.generation,r.links
   FROM metadata_artist_sql_relations r
   WHERE r.source_id=$1 AND r.remote_artist_id=$2 AND r.external_id=$3::uuid AND r.identity_revision=$4
    AND EXISTS(SELECT 1 FROM metadata_artist_identity_links l WHERE l.source_id=r.source_id AND l.external_id=$3::text AND l.namespace='musicbrainz' AND l.state='confirmed' AND l.effective_active AND l.review_id=ANY($5::uuid[]))`,
   [request.artist.sourceId,request.artist.preferredId,id,request.artist.identityRevision,authority.evidenceIds.filter(e=>e.startsWith('review:')).map(e=>e.slice(7))])).rows[0];
  if(!row)return null;
  return {generation:row.generation,links:row.links.filter(l=>l.artistId===id).map(l=>({type:l.type,ended:l.ended,url:{resource:l.url}}))};
 };
}

/** Missing related names are resolved by exact MBID in the identity snapshot. */
export function localMusicBrainzNames(db:Database,reader:MusicBrainzSqlReader|null){
 return async(request:EnrichmentRequest,ids:string[])=>{
  if(!reader)throw new MusicBrainzSqlError('not-ready');
  const id=confirmedArtistId(request.artist,'musicbrainz'),links=id?await localMusicBrainzLinks(db)(request,id):null;
  if(!links)throw new MusicBrainzSqlError('generation-changed');
  return reader.read(request.deadlineAt,request.signal,async s=>{
   const generation=snapshotKey(s.snapshot);if(generation!==links.generation)throw new MusicBrainzSqlError('generation-changed');
   const resolved=await resolveMusicBrainzGids(s,'artist',ids);
   const keys=[...new Set([...resolved.values()].flatMap(r=>r.rowId===null?[]:[r.rowId]))];
   const rows=keys.length?await s.query<{id:number;name:string}>('SELECT id,name FROM musicbrainz.artist WHERE id=ANY($1::int[])',[keys]):[];
   const names=new Map(rows.map(r=>[r.id,r.name]));
   return {generation,names:new Map([...resolved.values()].flatMap(r=>{
    const name=r.rowId===null?null:names.get(r.rowId);
    return name?[[r.original,name] as const]:[];
   }))};
  });
 };
}
