import {readTaggedRecordings,applyTaggedRecording} from './tagged-recording.js';
import {readCompleteEditions} from './musicbrainz-complete-editions.js';
import {cleanedCorrespondenceTitle} from './correspondence-title-normalization.js';
import {setImmediate} from 'node:timers/promises';
import type {MusicBrainzSqlReader} from './musicbrainz-sql-session.js';
import {snapshotKey,MusicBrainzSqlError} from './musicbrainz-sql-session.js';
import {recordingConsensus,recordingCorrespondencePolicy,type CorrespondenceTrack,type RecordingObservation} from './recording-correspondence-policy.js';
import {correspondenceTitle} from './release-correspondence.js';
import {songTitle} from './popular-song-policy.js';
import {resolveMusicBrainzGids} from './musicbrainz-gid-resolution.js';
export async function discoverRecordingCorrespondences(reader:MusicBrainzSqlReader,artistId:string,tracks:CorrespondenceTrack[],signal?:AbortSignal,onProgress?:()=>void,reviewedIds:readonly string[]=[],reviewedWorks:readonly string[]=[],albumTracks:CorrespondenceTrack[]=[]){
 const result=await reader.read(Infinity,signal,async session=>{
  const resolution=(await resolveMusicBrainzGids(session,'artist',[artistId])).get(artistId.toLowerCase())!;
  if(resolution.rowId===null||!resolution.current)throw new MusicBrainzSqlError('identity-review');
  const artist={id:resolution.rowId};
  const listenGidExceptions:Record<string,string|null>={};
  const workGidExceptions:Record<string,string|null>={};
  for(const [entity,references,exceptions] of [['recording',reviewedIds,listenGidExceptions],['work',reviewedWorks,workGidExceptions]] as const)
  for(let i=0;i<references.length;i+=256){
   signal?.throwIfAborted();
   const ids=references.slice(i,i+256).filter(id=>/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id));
   const proofs=await resolveMusicBrainzGids(session,entity,ids);
   for(const proof of proofs.values())if(proof.outcome!=='current')exceptions[proof.original]=proof.current;
  }
  const aliases=await session.query<{gid:string}>(`SELECT r.gid::text FROM musicbrainz.artist_gid_redirect r
   WHERE r.new_id=$1 ORDER BY r.gid LIMIT 257`,[artist.id]);
  if(aliases.length>256)throw new MusicBrainzSqlError('identity-review');
  const artistEquivalence=aliases.length?{...resolution,aliases:aliases.map(a=>a.gid)}:null;
  const credits=(await session.query<{artist_credit:number}>('SELECT DISTINCT artist_credit FROM musicbrainz.artist_credit_name WHERE artist=$1 ORDER BY artist_credit',[artist.id])).map(c=>c.artist_credit);
  const creditRows=await session.query<{credit:number;name:string}>('SELECT artist_credit credit,name FROM musicbrainz.artist_credit_name WHERE artist_credit=ANY($1::int[])',[credits]);
  const creditNames=new Map<number,string[]>();for(const r of creditRows)creditNames.set(r.credit,[...(creditNames.get(r.credit)??[]),r.name]);
  const names=new Set(tracks.map(t=>correspondenceTitle(t.title).base)),observations:RecordingObservation[]=[];
  const normalizedNames=new Map<number,Set<string>>();
  const secondaryNames=(credit:number)=>{let names=normalizedNames.get(credit);if(!names){names=new Set(tracks.map(t=>correspondenceTitle(cleanedCorrespondenceTitle(t.title,{...t,creditNames:creditNames.get(credit)??[]}).title).base));normalizedNames.set(credit,names);}return names;};
  const songNames=new Map<number,Set<string>>(),songObservations:RecordingObservation[]=[];
  const popularNames=(credit:number)=>{let n=songNames.get(credit);if(!n){n=new Set(tracks.map(t=>songTitle(t.title,{...t,creditNames:creditNames.get(credit)??[]}).key));songNames.set(credit,n);}return n;};
  let read=0,lastYield=Date.now();
  for(let b=0;b<credits.length;b+=128)for(const kind of ['recording','track'] as const){
   const batch=credits.slice(b,b+128),isTrack=kind==='track';let afterCredit=-1,afterId=-1;
   for(;;){
    const rows=await session.query<{id:number;artist_credit:number;gid:string;name:string;length:number|null;comment:string;recording_name:string;release_gid:string|null;release_title:string|null;track_gid:string|null;medium_id:number|null;medium_title:string|null;disc:number;position:number;credited:boolean}>(`SELECT x.id,x.artist_credit,x.name,x.length,
     ${isTrack?'r.gid::text,r.comment,r.name recording_name,rel.gid::text release_gid,rel.name release_title,x.gid::text track_gid,m.id medium_id,m.name medium_title,m.position disc,x.position,EXISTS(SELECT 1 FROM musicbrainz.artist_credit_name a WHERE a.artist_credit=r.artist_credit AND a.artist=$4) credited':"x.gid::text,x.comment,x.name recording_name,NULL::text release_gid,NULL::text release_title,NULL::text track_gid,NULL::int medium_id,NULL::text medium_title,0 disc,0 position,true credited"}
     FROM unnest($1::int[]) c(id) CROSS JOIN LATERAL
      (SELECT * FROM musicbrainz.${kind} v WHERE v.artist_credit=c.id AND v.id>CASE WHEN c.id=$2 THEN $3 ELSE -1 END OFFSET 0) x
     ${isTrack?'JOIN musicbrainz.recording r ON r.id=x.recording JOIN musicbrainz.medium m ON m.id=x.medium JOIN musicbrainz.release rel ON rel.id=m.release':''}
     WHERE c.id>=$2 ORDER BY c.id,x.id LIMIT 1000`,isTrack?[batch,afterCredit,afterId,artist.id]:[batch,afterCredit,afterId]);
    read+=rows.length;if(read>1000000)throw new MusicBrainzSqlError('limit'); // fail explicitly; never publish a prefix
    for(const r of rows){
     const namesInCredit=creditNames.get(r.artist_credit)??[];
     const exact=r.credited&&(names.has(correspondenceTitle(r.name).base)||secondaryNames(r.artist_credit).has(correspondenceTitle(cleanedCorrespondenceTitle(r.name,{creditNames:namesInCredit}).title).base));
     const popular=r.credited&&popularNames(r.artist_credit).has(songTitle(r.name,{creditNames:namesInCredit}).key);
     if(exact||popular)(exact?observations:songObservations).push({recordingId:r.gid,title:r.name,
      creditNames:namesInCredit,durationMs:r.length??0,version:[r.comment,correspondenceTitle(r.recording_name).detail].filter(Boolean).join(' '),
      edition:r.release_gid&&r.disc>0&&r.position>0?{id:r.release_gid,trackId:r.track_gid!,disc:r.disc,position:r.position,title:r.release_title??undefined,
       mediumId:r.medium_id??undefined,mediumTitle:r.medium_title??undefined}:null});
     if(Date.now()-lastYield>50){await setImmediate();signal?.throwIfAborted();onProgress?.();lastYield=Date.now();}
    }
    if(rows.length<1000)break;const last=rows.at(-1)!;
    if(last.artist_credit<afterCredit||last.artist_credit===afterCredit&&last.id<=afterId)throw new MusicBrainzSqlError('invalid-data');
    afterCredit=last.artist_credit;afterId=last.id;
   }
  }
  // Release-group identity and type are loaded separately, once per release.
  // No provider HTTP and no inference from words such as "Alive" in an album.
  const releases=[...new Set([...observations,...songObservations].flatMap(o=>o.edition?[o.edition.id]:[]))];
  const releaseFacts=new Map<string,{groupId:string;live:boolean}>();
  for(let i=0;i<releases.length;i+=256)for(const r of await session.query<{id:string;group_id:string;live:boolean}>(`SELECT r.gid::text id,g.gid::text group_id,
   EXISTS(SELECT 1 FROM musicbrainz.release_group_secondary_type_join j JOIN musicbrainz.release_group_secondary_type t ON t.id=j.secondary_type WHERE j.release_group=g.id AND t.name='Live') live
   FROM musicbrainz.release r JOIN musicbrainz.release_group g ON g.id=r.release_group WHERE r.gid=ANY($1::uuid[])`,[releases.slice(i,i+256)]))releaseFacts.set(r.id,{groupId:r.group_id,live:r.live});
  for(const o of [...observations,...songObservations])if(o.edition){const facts=releaseFacts.get(o.edition.id);if(!facts)throw new MusicBrainzSqlError('invalid-data');Object.assign(o.edition,facts);}
  const taggedRecordings=await readTaggedRecordings(session,artist.id,tracks);
  const recordings=[...new Set([...observations,...songObservations,...taggedRecordings.flatMap(p=>p.observations)].map(o=>o.recordingId))],works=[],isrcs=new Map<string,string[]>();
  for(let i=0;i<recordings.length;i+=256)for(const row of await session.query<{id:string;isrc:string}>('SELECT r.gid::text id,i.isrc FROM musicbrainz.recording r JOIN musicbrainz.isrc i ON i.recording=r.id WHERE r.gid=ANY($1::uuid[])',[recordings.slice(i,i+256)]))isrcs.set(row.id,[...(isrcs.get(row.id)??[]),row.isrc]);
  for(const o of observations)o.isrcs=[...new Set(isrcs.get(o.recordingId)??[])].sort();
  for(let i=0;i<recordings.length;i+=256){
   const rows=await session.query<{recording:string;work:string;title:string;partial:boolean;medley:boolean}>(`SELECT r.gid::text recording,w.gid::text work,w.name title,
    EXISTS(SELECT 1 FROM musicbrainz.link_attribute a JOIN musicbrainz.link_attribute_type t ON t.id=a.attribute_type
      WHERE a.link=l.id AND t.name IN ('partial','medley')) partial,
    EXISTS(SELECT 1 FROM musicbrainz.link_attribute a JOIN musicbrainz.link_attribute_type t ON t.id=a.attribute_type WHERE a.link=l.id AND t.name='medley') medley
    FROM musicbrainz.recording r JOIN musicbrainz.l_recording_work rw ON rw.entity0=r.id
    JOIN musicbrainz.link l ON l.id=rw.link JOIN musicbrainz.link_type lt ON lt.id=l.link_type
    JOIN musicbrainz.work w ON w.id=rw.entity1 WHERE r.gid=ANY($1::uuid[]) AND lt.name='performance'`,[recordings.slice(i,i+256)]);
   works.push(...rows);
  }
  const completeEditions=await readCompleteEditions(session,artist.id,albumTracks,observations);
  return {taggedRecordings,completeEditions,albumTracks,policy:recordingCorrespondencePolicy,popularFactsVersion:4,generation:snapshotKey(session.snapshot),artistId,listenGidExceptions,
   ...(Object.keys(workGidExceptions).length?{workGidExceptions}:{}),
   ...(artistEquivalence?{artistEquivalence}:{}),tracks,observations,songObservations,works,rowsRead:read};
 },onProgress);
 // CPU matching is outside the read transaction, so large repertoires do not
 // hold an idle SQL snapshot while normalizing/comparing candidate evidence.
 signal?.throwIfAborted();await setImmediate();onProgress?.();
 const decisions=recordingConsensus(tracks,result.observations,result.albumTracks,result.completeEditions);
 const taggedById=new Map(result.taggedRecordings.map(p=>[p.original,p]));
 let lastTagYield=Date.now();
 for(let i=0;i<decisions.length;i++){
  const track=tracks[i]!;
  decisions[i]=applyTaggedRecording(track,decisions[i]!,taggedById.get(track.recordingId?.trim().toLowerCase()??''),result.observations);
  if(Date.now()-lastTagYield>=50){await setImmediate();signal?.throwIfAborted();onProgress?.();lastTagYield=Date.now();}
 }
 for(const d of decisions)if(d.sharedIsrc){const linked=result.works.filter(w=>d.candidates.includes(w.recording));if(new Set(linked.map(w=>w.work)).size>1||linked.some(w=>w.partial)){d.recordingId=null;d.observation=null;d.sharedIsrc=null;d.equivalentRecordings=[];d.reason='ambiguous_recording';}}
 signal?.throwIfAborted();onProgress?.();return {...result,decisions};
}
