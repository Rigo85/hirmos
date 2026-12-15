import type {MusicBrainzSqlSession} from './musicbrainz-sql-session.js';
import {resolveMusicBrainzGids,type GidResolution} from './musicbrainz-gid-resolution.js';
import type {CorrespondenceTrack,RecordingObservation,recordingConsensus} from './recording-correspondence-policy.js';
import {correspondenceTitle,corroboratingTitle} from './release-correspondence.js';
import {cleanedCorrespondenceTitle} from './correspondence-title-normalization.js';
import {titleAnnotations,versionHints} from './performance-version.js';
import {compatibleDuration} from './edition-duration.js';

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
  const titles=await s.query<{recording:number;name:string;length:number|null}>(`SELECT DISTINCT t.recording,t.name,t.length
   FROM musicbrainz.track t WHERE t.recording=ANY($1::int[]) AND EXISTS(
    SELECT 1 FROM musicbrainz.artist_credit_name n WHERE n.artist_credit=t.artist_credit AND n.artist=$2)
   ORDER BY t.recording,t.name,t.length`,[batch,artist]);
  for(const row of rows)for(const target of result.filter(t=>t.resolution?.rowId===row.id)){
   target.credited=row.credited;
   target.observations=[{name:row.name,length:row.length},...titles.filter(t=>t.recording===row.id)].map(t=>({
    recordingId:row.gid,title:t.name,durationMs:t.length??0,creditNames:row.names,
    version:[row.comment,correspondenceTitle(row.name).detail].filter(Boolean).join(' '),edition:null,
   }));
  }
 }
 return result;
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
 const matches=(o:RecordingObservation)=>correspondenceTitle(cleanedCorrespondenceTitle(t.title,{...t,creditNames:o.creditNames}).title).base===
  correspondenceTitle(cleanedCorrespondenceTitle(o.title,{creditNames:o.creditNames}).title).base;
 const named=[...proof.observations,...observations.filter(o=>o.recordingId===id)].filter(matches);
 if(!named.length)return reject('tag_title_conflict');
 const localHints=[...new Set(titleAnnotations(t.title).flatMap(versionHints))].sort();
 const version=named.filter(o=>{
  const remoteHints=[...new Set([o.version,...titleAnnotations(o.title)].flatMap(versionHints))].sort();
  const exactHints=JSON.stringify(localHints)===JSON.stringify(remoteHints);
  const ownLive=d.localEdition.state==='known'&&d.localEdition.recordingIds.includes(id)&&d.observation===o
   &&localHints.every(h=>remoteHints.includes(h))&&remoteHints.every(h=>h==='live'||localHints.includes(h));
  return exactHints&&corroboratingTitle(cleanedCorrespondenceTitle(t.title,{...t,creditNames:o.creditNames}).title,
   cleanedCorrespondenceTitle(o.title,{creditNames:o.creditNames}).title,o.version)||ownLive;
 });
 if(!version.length)return reject('tag_version_conflict');
 const known=version.filter(o=>o.durationMs>0),compatible=known.filter(o=>compatibleDuration(t.durationMs,o.durationMs));
 if(known.length&&!compatible.length)return reject('tag_duration_conflict');
 const chosen=(compatible.length?compatible:version).slice().sort((a,b)=>
  Number(b.edition!==null)-Number(a.edition!==null)||JSON.stringify(a).localeCompare(JSON.stringify(b)))[0]!;
 // Preserve the local-album proof when it contradicts the explicit tag.
 if(d.albumConsensus?.observations.length&&!d.albumConsensus.observations.some(o=>o.recordingId===id))return reject('tag_edition_conflict');
 if(d.localEdition.state==='version_only'||d.localEdition.state==='known'&&!d.localEdition.recordingIds.includes(id))return reject('tag_edition_conflict');
 return {...d,recordingId:id,observation:chosen,candidates:[id],sharedIsrc:null,equivalentRecordings:[],albumConsensus:null,
  reason:'tag_confirmed',taggedRecording};
}
