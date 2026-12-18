import type {MusicBrainzSqlSession} from './musicbrainz-sql-session.js';
import {resolveMusicBrainzGids,type GidResolution} from './musicbrainz-gid-resolution.js';
import type {CorrespondenceTrack,RecordingObservation,recordingConsensus} from './recording-correspondence-policy.js';
import {correspondenceTitle,corroboratingTitle} from './release-correspondence.js';
import {titleAnnotations,versionHints} from './performance-version.js';
import {compatibleDuration} from './edition-duration.js';
import {assessLocalEdition,localAlbumKey,localAlbumParts} from './local-edition-evidence.js';
import {taggedTitle,taggedVersion,compatibleTaggedDates} from './tagged-recording-title.js';

export interface TaggedRecordingEvidence {
 original:string;resolution:GidResolution|null;credited:boolean;observations:RecordingObservation[];
}
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Lookup explicit identifiers in the same snapshot as the artist-wide search.
 * Names never discover a replacement for a missing or contradictory tag. */
export async function readTaggedRecordings(s:MusicBrainzSqlSession,artist:number,tracks:readonly CorrespondenceTrack[]):Promise<TaggedRecordingEvidence[]> {
 const tags=[...new Set(tracks.flatMap(t=>t.recordingId?.trim()?[t.recordingId.trim().toLowerCase()]:[]))];
 const resolutions=await resolveMusicBrainzGids(s,'recording',tags.filter(id=>uuid.test(id)));
 const result=tags.map(original=>({original,resolution:resolutions.get(original)??null,credited:false,observations:[] as RecordingObservation[]}));
 const ids=[...new Set(result.flatMap(t=>t.resolution?.rowId?[t.resolution.rowId]:[]))];
 for(let offset=0;offset<ids.length;offset+=256){
  const batch=ids.slice(offset,offset+256);
  const rows=await s.query<{id:number;gid:string;name:string;comment:string;length:number|null;credited:boolean;names:string[]}>(`SELECT r.id,r.gid::text,r.name,r.comment,r.length,
   EXISTS(SELECT 1 FROM musicbrainz.artist_credit_name n WHERE n.artist_credit=r.artist_credit AND n.artist=$2) credited,
   ARRAY(SELECT n.name FROM musicbrainz.artist_credit_name n WHERE n.artist_credit=r.artist_credit ORDER BY n.position) names
   FROM musicbrainz.recording r WHERE r.id=ANY($1::int[]) ORDER BY r.id`,[batch,artist]);
  // Release-track titles are explicit names of this recording, not fuzzy aliases.
  const titles=await s.query<{recording:number;name:string;length:number|null;release_id:string;release_title:string;group_id:string;live:boolean;track_id:string;disc:number;position:number;medium_id:number;medium_title:string}>(`SELECT t.recording,t.name,t.length,
   rel.gid::text release_id,rel.name release_title,g.gid::text group_id,t.gid::text track_id,m.position disc,t.position,m.id medium_id,m.name medium_title,
   EXISTS(SELECT 1 FROM musicbrainz.release_group_secondary_type_join j JOIN musicbrainz.release_group_secondary_type st ON st.id=j.secondary_type WHERE j.release_group=g.id AND st.name='Live') live
   FROM musicbrainz.track t JOIN musicbrainz.medium m ON m.id=t.medium
   JOIN musicbrainz.release rel ON rel.id=m.release JOIN musicbrainz.release_group g ON g.id=rel.release_group
   WHERE t.recording=ANY($1::int[]) AND EXISTS(
    SELECT 1 FROM musicbrainz.artist_credit_name n WHERE n.artist_credit=t.artist_credit AND n.artist=$2)
   ORDER BY t.recording,t.id`,[batch,artist]);
  for(const row of rows)for(const target of result.filter(t=>t.resolution?.rowId===row.id)){
   target.credited=row.credited;
   target.observations=[{name:row.name,length:row.length},...titles.filter(t=>t.recording===row.id)].map(t=>({
    recordingId:row.gid,title:t.name,durationMs:t.length??0,creditNames:row.names,
    version:[row.comment,correspondenceTitle(row.name).detail].filter(Boolean).join(' '),
    edition:'release_id' in t?{id:t.release_id,title:t.release_title,groupId:t.group_id,live:t.live,trackId:t.track_id,disc:t.disc,position:t.position,mediumId:t.medium_id,mediumTitle:t.medium_title}:null,
   }));
  }
 }
 return result;
}

// Discovery arrays are immutable during evaluation. Index once per snapshot;
// avoid normalizing the artist's entire discography again for every tagged file.
const albumIndex=new WeakMap<readonly RecordingObservation[],Map<string,RecordingObservation[]>>();
function observationsForAlbum(observations:readonly RecordingObservation[],album:string):readonly RecordingObservation[]{
 let index=albumIndex.get(observations);
 if(!index){index=new Map();for(const o of observations)if(o.edition){const key=localAlbumKey(o.edition.title??'');const rows=index.get(key)??[];rows.push(o);index.set(key,rows);}albumIndex.set(observations,index);}
 return index.get(localAlbumParts(album).albumKey)??[];
}

/** Explicit source tags are corroborated evidence, never unconditional authority.
 * Missing duration can be accepted; a known contradictory duration cannot. */
export function applyTaggedRecording(t:CorrespondenceTrack,d:ReturnType<typeof recordingConsensus>[number],proof:TaggedRecordingEvidence|undefined,
 observations:readonly RecordingObservation[]):ReturnType<typeof recordingConsensus>[number]{
 if(!t.recordingId?.trim())return d;
 const original=t.recordingId.trim().toLowerCase();
 const taggedRecording={original,current:proof?.resolution?.current??null,outcome:proof?.resolution?.outcome??'invalid'};
 const reject=(reason:string)=>({...d,recordingId:null,observation:null,candidates:[],sharedIsrc:null,equivalentRecordings:[],albumConsensus:null,reason,taggedRecording});
 if(!uuid.test(original))return reject('tag_invalid');
 if(!proof?.resolution?.current)return reject(proof?.resolution?.outcome==='conflict'?'tag_redirect_conflict':'tag_missing');
 if(!proof.credited)return reject('tag_artist_conflict');
 const id=proof.resolution.current;
 const all=[...proof.observations,...observations.filter(o=>o.recordingId===id)];
 const titles=(o:RecordingObservation)=>({local:taggedTitle(t.title,{...t,creditNames:o.creditNames}),remote:taggedTitle(o.title,{creditNames:o.creditNames})});
 const matches=(o:RecordingObservation)=>{const {local,remote}=titles(o);return correspondenceTitle(local.title).base===correspondenceTitle(remote.title).base;};
 const named=all.filter(matches);
 if(!named.length)return reject('tag_title_conflict');
 // Retain other candidates when assessing an edition; the tag alone must not
 // turn mixed versions or homonymous albums into unanimous evidence.
 const edition=assessLocalEdition(t,[...observationsForAlbum(observations,t.album??''),...proof.observations].map(o=>({...o,version:taggedVersion(o.version)})),
  title=>matches({...named[0]!,title}),compatibleDuration);
 const own=(o:RecordingObservation)=>!!o.edition&&edition.state==='known'&&edition.observations.some(e=>e.recordingId===o.recordingId&&e.edition?.trackId===o.edition?.trackId);
 const localHints=[...new Set(titleAnnotations(t.title).flatMap(v=>versionHints(taggedVersion(v))))].sort();
 const version=named.filter(o=>{
  const {local,remote}=titles(o),description=taggedVersion(o.version);
  const remoteHints=[...new Set([description,...titleAnnotations(o.title)].flatMap(v=>versionHints(taggedVersion(v))))].sort();
  if(!compatibleTaggedDates(local,remote,o.version))return false;
  // Removing session/date annotations needs actual album position and duration,
  // not merely a compatible duration from an unrelated compilation.
  if((local.contextChanged||remote.contextChanged)&&(!own(o)||!t.trackNumber||!t.discNumber))return false;
  const exactHints=JSON.stringify(localHints)===JSON.stringify(remoteHints);
  const ownLive=own(o)&&localHints.every(h=>remoteHints.includes(h))&&remoteHints.every(h=>h==='live'||localHints.includes(h));
  return exactHints&&corroboratingTitle(local.title,remote.title,description)||ownLive;
 });
 if(!version.length)return reject('tag_version_conflict');
 // If this recording occurs at the local album position, its durations take
 // precedence. A foreign compilation cannot rescue a contradictory local one.
 const parts=localAlbumParts(t.album??'');
 const atPosition=named.filter(o=>o.edition&&parts.albumKey&&localAlbumKey(o.edition.title??'')===parts.albumKey
  &&(!t.trackNumber||o.edition.position===t.trackNumber)&&(!t.discNumber||o.edition.disc===t.discNumber));
 const preferred=atPosition.length?version.filter(o=>atPosition.includes(o)):version;
 const known=(atPosition.length?atPosition:preferred).filter(o=>o.durationMs>0),compatible=preferred.filter(o=>compatibleDuration(t.durationMs,o.durationMs));
 if(known.length&&!compatible.length)return reject('tag_duration_conflict');
 if(!preferred.length)return reject('tag_edition_conflict');
 const chosen=(compatible.length?compatible:preferred).slice().sort((a,b)=>
  Number(b.edition!==null)-Number(a.edition!==null)||JSON.stringify(a).localeCompare(JSON.stringify(b)))[0]!;
 // Preserve the local-album proof when it contradicts the explicit tag.
 if(d.albumConsensus&&(d.albumConsensus.conflict||d.albumConsensus.observations.length&&!d.albumConsensus.observations.some(o=>o.recordingId===id)))return reject('tag_edition_conflict');
 if(d.localEdition.state==='version_only'||d.localEdition.state==='known'&&!d.localEdition.recordingIds.includes(id))return reject('tag_edition_conflict');
 return {...d,recordingId:id,observation:chosen,candidates:[id],sharedIsrc:null,equivalentRecordings:[],albumConsensus:null,
  reason:'tag_confirmed',taggedRecording:{...taggedRecording,corroboration:{localTitle:titles(chosen).local.title,remoteTitle:titles(chosen).remote.title,
   contextNormalized:titles(chosen).local.contextChanged||titles(chosen).remote.contextChanged,localEdition:edition.reason,releaseTrackId:chosen.edition?.trackId??null}}};
}
