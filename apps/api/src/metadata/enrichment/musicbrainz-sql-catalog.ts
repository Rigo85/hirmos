import {IdentityDiagnostics} from './identity-diagnostics.js';
import {indexedArtistNames} from './artist-name-normalization.js';
import {createHash} from 'node:crypto';
import {setImmediate as yieldEventLoop} from 'node:timers/promises';
import type {EnrichmentRequest,IdentityCandidate,IdentityCatalogMatch,IdentityLocalTrack} from './contracts.js';
import {identityTitle,identityAlbum,identityPlaceholder,normalizeIdentityText,matchLevel} from './identity-catalog-policy.js';
import {resolveArtistIdentity} from './artist-identity-resolution.js';
import {MusicBrainzSqlError,type MusicBrainzSqlSession,snapshotKey} from './musicbrainz-sql-session.js';

type Credit={artist:number;artist_credit:number;name:string;position:number};
type Recording={id:number;gid:string;name:string;comment:string|null;length:number|null;artist_credit:number};
type Track=Recording&{recording_gid:string;medium:number;position:number;recording_name:string;release_gid:string;medium_position:number};
type Artist={id:number;gid:string;name:string;comment:string|null;type:string|null;country:string|null;begin:string|null;end:string|null};
export interface MusicBrainzArtistRelation {artistId:string;type:string;url:string;ended:boolean}
export interface SqlArtistEvidence {candidates:IdentityCandidate[];relations:MusicBrainzArtistRelation[];generation:string;rowsRead:number}
const batchSize=256,pageSize=1000,rowBudget=500000;
const chunks=<T>(items:readonly T[],size=batchSize):T[][]=>Array.from({length:Math.ceil(items.length/size)},(_,i)=>items.slice(i*size,(i+1)*size));

/** SQL only. No domain writes and no HTTP. Complete retrieval or an explicit
 * resource failure; accumulated matches are never returned as a complete prefix. */
export async function readArtistEvidence(session:MusicBrainzSqlSession,request:EnrichmentRequest):Promise<SqlArtistEvidence>{
 const catalog=request.identityCatalog??[],rawNames=[...new Set([request.artist.name,...request.artist.aliases])];
 const indexedNames=indexedArtistNames(rawNames);
 const names=new Set(rawNames.map(normalizeIdentityText)),byBase=new Map<string,IdentityLocalTrack[]>();
 for(const t of catalog){const base=identityTitle(t.title).base;if(base)byBase.set(base,[...(byBase.get(base)??[]),t]);}
 const diagnostics=new IdentityDiagnostics(catalog);
 let rowsRead=0,lastQueryAt=Date.now(),lastYieldAt=Date.now();
 // Large repertoires may spend seconds comparing a page locally. Give lease
 // renewal/cancellation a turn and keep the owned snapshot alive while doing
 // useful CPU work. This neither clips candidates nor restarts the transaction.
 const cooperate=async()=>{
  await yieldEventLoop();request.signal?.throwIfAborted();lastYieldAt=Date.now();
  if(Date.now()-lastQueryAt>=2000){await session.query('SELECT 1 AS hirmos_evaluation_progress');lastQueryAt=Date.now();}
 };
 const digest=createHash('sha256');
 const query=async<T extends Record<string,unknown>>(sql:string,values?:readonly unknown[]):Promise<T[]>=>{
  request.signal?.throwIfAborted();
  // One excess row proves exhaustion of the budget without transferring an
  // unbounded name/credit result. It is always a failure, never a clipped pool.
  const rows=await session.query<T>(`SELECT * FROM (${sql}) hirmos_bounded_rows LIMIT ${rowBudget-rowsRead+1}`,values);
  lastQueryAt=Date.now();
  rowsRead+=rows.length;if(rowsRead>rowBudget)throw new MusicBrainzSqlError('limit');
  digest.update(JSON.stringify(rows));return rows;
 };
 const candidateIds=new Set<number>(),candidatesById=new Map<number,string>(),credits=new Map<number,Credit[]>(),discovery=new Map<number,NonNullable<IdentityCandidate['discovery']>[number][]>();
 const discoveryKeys=new Map<number,Set<string>>();
 const matches=new Map<number,Map<string,IdentityCatalogMatch>>();
 const put=(artist:number,local:IdentityLocalTrack,match:IdentityCatalogMatch,anchor=false)=>{
  const map=matches.get(artist)??new Map<string,IdentityCatalogMatch>();
  // One representative per level/track is enough for the resolver, including
  // level-1 same-title rivals. Count/provenance is retained in the document hash.
  const key=`${local.id}:${anchor?'credit':matchLevel(local,match)}`;
  const old=map.get(key);if(!old||JSON.stringify(match)<JSON.stringify(old))map.set(key,match);matches.set(artist,map);
 };
 const addCredit=(c:Credit)=>{const list=credits.get(c.artist_credit)??[];
  if(!list.some(v=>v.artist===c.artist&&v.position===c.position))list.push(c);credits.set(c.artist_credit,list);};
 const named=await query<{id:number;name:string;alias:string|null}>(`WITH keys AS MATERIALIZED
  (SELECT DISTINCT hirmos_mb_search.key_v1(n) k FROM unnest($1::text[]) n)
  SELECT a.id,a.name,NULL::text alias FROM keys k JOIN musicbrainz.artist a ON hirmos_mb_search.key_v1(a.name)=k.k
  UNION ALL SELECT a.id,a.name,al.name alias FROM keys k JOIN musicbrainz.artist_alias al ON hirmos_mb_search.key_v1(al.name)=k.k
    JOIN musicbrainz.artist a ON a.id=al.artist`,[indexedNames]);
 for(const a of named)if(names.has(normalizeIdentityText(a.alias??a.name)))candidateIds.add(a.id);
 const known=request.artist.confirmedIdentities.filter(i=>i.reference.namespace==='musicbrainz'&&i.identityRevision===request.artist.identityRevision&&i.evidenceIds.length).map(i=>i.reference.id);
 if(known.length)for(const a of await query<{id:number}>('SELECT id FROM musicbrainz.artist WHERE gid=ANY($1::uuid[])',[known]))candidateIds.add(a.id);
 const credited=await query<Credit>(`SELECT c.artist,c.artist_credit,c.name,c.position FROM musicbrainz.artist_credit_name c
  WHERE hirmos_mb_search.key_v1(c.name)=ANY(ARRAY(SELECT hirmos_mb_search.key_v1(n) FROM unnest($1::text[]) n))
  ORDER BY c.artist_credit,c.position`,[indexedNames]);
 for(const c of credited)if(names.has(normalizeIdentityText(c.name)))addCredit(c);
 const seenRecordings=new Set<number>(),seenTracks=new Set<number>();
 const trackMatches:{track:Track;locals:IdentityLocalTrack[];credits:Credit[]}[]=[];
 const process=(row:Recording|Track,kind:'recording'|'track',discover:boolean)=>{
  const local=byBase.get(identityTitle(row.name,row.comment??'').base);
  const cs=credits.get(row.artist_credit)??[];
  const recordingId=kind==='track'?(row as Track).recording_gid:row.gid;
  if(!discover)for(const credit of cs)if(candidateIds.has(credit.artist))diagnostics.consider(credit.artist,
    {recordingId,title:row.name,description:row.comment,durationMs:row.length});
  if(!local)return;
  for(const credit of cs){
   if(discover&&names.has(normalizeIdentityText(credit.name))){
    candidateIds.add(credit.artist);const list=discovery.get(credit.artist)??[];
    const keys=discoveryKeys.get(credit.artist)??new Set<string>();discoveryKeys.set(credit.artist,keys);
    for(const t of local){const evidence={kind:'credit' as const,creditedAs:credit.name,localTrackId:t.id,recordingId,
      creditPosition:credit.position,creditId:credit.artist_credit,
      ...(kind==='track'?{trackId:row.gid,releaseId:(row as Track).release_gid,trackPosition:(row as Track).position,mediumPosition:(row as Track).medium_position}:{})};
     const key=JSON.stringify([t.id,recordingId,credit.name,credit.position,credit.artist_credit,evidence.trackId??null]);
     if(!keys.has(key)){keys.add(key);list.push(evidence);}
     put(credit.artist,t,{localTrackId:t.id,recordingId,title:row.name,description:row.comment,durationMs:row.length},true);}
    discovery.set(credit.artist,list);
   }
   if(!candidateIds.has(credit.artist))continue;
   for(const t of local)put(credit.artist,t,{localTrackId:t.id,recordingId,title:row.name,description:row.comment,durationMs:row.length});
  }
  if(kind==='track')trackMatches.push({track:row as Track,locals:local,credits:cs});
 };
 // Each artist-credit uses the existing artist_credit indexes, not a global
 // title scan of recording/track. Keyset pages bound transfer and memory.
 const readCredits=async(ids:number[],discover:boolean)=>{
  for(const batch of chunks(ids.sort((a,b)=>a-b)))for(const kind of ['recording','track'] as const){
   let creditAfter=-1,idAfter=-1;
   for(;;){
    const track=kind==='track';
    const rows=await query<Recording&Partial<Track>>(`SELECT x.id,x.gid::text,x.name,x.length,x.artist_credit,
      ${track?'r.comment,r.gid::text recording_gid,r.name recording_name,x.medium,x.position,rel.gid::text release_gid,m.position medium_position':'x.comment'}
      FROM unnest($1::int[]) c(id) CROSS JOIN LATERAL (
       SELECT * FROM musicbrainz.${kind} v WHERE v.artist_credit=c.id
        AND v.id>CASE WHEN c.id=$2 THEN $3 ELSE -1 END OFFSET 0) x
      ${track?'JOIN musicbrainz.recording r ON r.id=x.recording JOIN musicbrainz.medium m ON m.id=x.medium JOIN musicbrainz.release rel ON rel.id=m.release':''}
      WHERE c.id>=$2 ORDER BY c.id,x.id LIMIT ${pageSize}`,[batch,creditAfter,idAfter]);
    for(const row of rows){const seen=track?seenTracks:seenRecordings;
     if(!seen.has(row.id)){process(row as Recording|Track,kind,discover);seen.add(row.id);}
     if(Date.now()-lastYieldAt>=50)await cooperate();}
    if(rows.length<pageSize)break;
    const last=rows.at(-1)!;if(last.artist_credit<creditAfter||last.artist_credit===creditAfter&&last.id<=idAfter)throw new MusicBrainzSqlError('invalid-data');
    creditAfter=last.artist_credit;idAfter=last.id;
   }
  }
 };
 await readCredits([...credits.keys()],true);
 // The pool is now closed over every compatible credited name/song. Expand
 // repertoire for ALL candidates; collaborators with other names are not added.
 for(const batch of chunks([...candidateIds]))for(const credit of await query<Credit>(
  'SELECT artist,artist_credit,name,position FROM musicbrainz.artist_credit_name WHERE artist=ANY($1::int[]) ORDER BY artist_credit,position',[batch]))addCredit(credit);
 // Re-read shared credits after the artist list expands, otherwise the first
 // visit could have omitted a collaborator who is also a legitimate homonym.
 seenRecordings.clear();seenTracks.clear();trackMatches.length=0;
 await readCredits([...credits.keys()],false);
 const candidates:IdentityCandidate[]=[];
 for(const batch of chunks([...candidateIds])){
  const artists=await query<Artist>(`SELECT a.id,a.gid::text,a.name,a.comment,t.name type,ar.name country,
    a.begin_date_year::text begin,a.end_date_year::text "end" FROM musicbrainz.artist a
    LEFT JOIN musicbrainz.artist_type t ON t.id=a.type LEFT JOIN musicbrainz.area ar ON ar.id=a.area WHERE a.id=ANY($1::int[]) ORDER BY a.id`,[batch]);
  const aliases=await query<{artist:number;name:string;type:string|null;locale:string|null;primary:boolean|null}>(`SELECT al.artist,al.name,t.name type,al.locale,al.primary_for_locale "primary"
    FROM musicbrainz.artist_alias al LEFT JOIN musicbrainz.artist_alias_type t ON t.id=al.type WHERE al.artist=ANY($1::int[]) ORDER BY al.artist,al.id`,[batch]);
  if(artists.length!==batch.length)throw new MusicBrainzSqlError('invalid-data');
  for(const a of artists){candidatesById.set(a.id,a.gid);const detail=aliases.filter(v=>v.artist===a.id).map(({artist:_,...v})=>v);
   candidates.push({reference:{namespace:'musicbrainz',kind:'artist',id:a.gid},name:a.name,aliases:detail.map(v=>v.name),aliasDetails:detail,
    attributes:{type:a.type||null,country:a.country||null,description:a.comment?.trim()||null,begin:a.begin,end:a.end},
    ...(discovery.has(a.id)?{discovery:discovery.get(a.id)!}:{}),
    diagnosticSuggestions:diagnostics.forArtist(a.id),
    corroboration:{comparisonComplete:true,recordings:[],documents:[{url:`https://musicbrainz.org/artist/${a.gid}`,sha256:'0'.repeat(64)}],
     reciprocalReferences:[],catalog:{checkedTrackIds:catalog.map(t=>t.id),matches:[...(matches.get(a.id)?.values()??[])],exhausted:true}}});}
 }
 // Recording comparisons can suffice; otherwise corroborate matching edition
 // names. Every retrieved edition's individual track credit has already been read.
 if(resolveArtistIdentity(request.artist,candidates,catalog).status==='pending'){
  const albumNames=[...new Set(catalog.map(t=>t.album).filter(a=>!identityPlaceholder(a)))];
  const releases=new Set<number>();
  for(const batch of chunks(albumNames))for(const r of await query<{id:number;name:string}>(`SELECT id,name FROM musicbrainz.release
    WHERE hirmos_mb_search.album_key_v1(name)=ANY(ARRAY(SELECT hirmos_mb_search.album_key_v1(n) FROM unnest($1::text[]) n)) ORDER BY id`,[batch]))
   if(albumNames.some(n=>identityAlbum(n)===identityAlbum(r.name)))releases.add(r.id);
  const media=new Map<number,{release_id:number;gid:string;title:string;position:number;medium_count:number;track_count:number;artist_names:string[]}>();
  for(const batch of chunks([...new Set(trackMatches.map(v=>v.track.medium))])){
   const rows=await query<{id:number;release_id:number;gid:string;title:string;position:number;medium_count:number;track_count:number;artist_names:string[]}>(`SELECT m.id,r.id release_id,r.gid::text,r.name title,m.position,
    (SELECT count(*)::int FROM musicbrainz.medium WHERE release=r.id) medium_count,
    (SELECT COALESCE(sum(track_count),0)::int FROM musicbrainz.medium WHERE release=r.id) track_count,
    ARRAY(SELECT name FROM musicbrainz.artist_credit_name WHERE artist_credit=r.artist_credit ORDER BY position) artist_names
    FROM musicbrainz.medium m JOIN musicbrainz.release r ON r.id=m.release WHERE m.id=ANY($1::int[]) AND r.id=ANY($2::int[])`,[batch,[...releases]]);
   for(const row of rows)media.set(row.id,row);
  }
  for(const entry of trackMatches){const release=media.get(entry.track.medium);if(!release)continue;
   for(const credit of entry.credits)if(candidateIds.has(credit.artist))for(const local of entry.locals)
    put(credit.artist,local,{localTrackId:local.id,recordingId:entry.track.recording_gid,title:entry.track.name,description:entry.track.comment,durationMs:entry.track.length,
     release:{id:release.gid,title:release.title,date:null,position:entry.track.position,medium:release.position,
      mediumCount:release.medium_count,trackCount:release.track_count,artistNames:release.artist_names}});
  }
  for(const candidate of candidates){const numeric=[...candidateIds].find(id=>candidatesById.get(id)===candidate.reference.id);
   if(numeric!==undefined)candidate.corroboration!.catalog!.matches=[...(matches.get(numeric)?.values()??[])];}
 }
 const generation=snapshotKey(session.snapshot),sha=digest.digest('hex');
 for(const c of candidates){
  c.corroboration!.documents=[{url:`https://musicbrainz.org/artist/${c.reference.id}`,sha256:sha}];
  // Compact credits together with matches: a dropped recording must not leave
  // the only discovery proof pointing outside the retained factual evidence.
  if(c.discovery){
   const retained=new Set(c.corroboration!.catalog!.matches.map(m=>JSON.stringify([m.localTrackId,m.recordingId])));
   c.discovery=c.discovery.filter(d=>retained.has(JSON.stringify([d.localTrackId,d.recordingId])));
  }
 }
 const decision=resolveArtistIdentity(request.artist,candidates,catalog);
 const manual=request.artist.confirmedIdentities.find(i=>i.authority==='manual'&&i.reference.namespace==='musicbrainz'&&i.identityRevision===request.artist.identityRevision);
 const relationId=manual?.reference.id??(decision.status==='confirmed'?decision.candidate.reference.id:null);
 const relations=relationId?await readArtistRelations(session,relationId):[];
 if(Buffer.byteLength(JSON.stringify(candidates))>7*1024*1024)throw new MusicBrainzSqlError('limit');
 return {candidates,relations,generation,rowsRead};
}

export async function readArtistRelations(session:MusicBrainzSqlSession,artistId:string):Promise<MusicBrainzArtistRelation[]>{
 const links=await session.query<MusicBrainzArtistRelation>(`SELECT a.gid::text "artistId",lt.name type,u.url,l.ended FROM musicbrainz.artist a
  JOIN musicbrainz.l_artist_url rel ON rel.entity0=a.id JOIN musicbrainz.link l ON l.id=rel.link
  JOIN musicbrainz.link_type lt ON lt.id=l.link_type JOIN musicbrainz.url u ON u.id=rel.entity1
  WHERE a.gid=$1::uuid ORDER BY rel.id LIMIT 1001`,[artistId]);
 if(links.length>1000)throw new MusicBrainzSqlError('limit');
 return links;
}
