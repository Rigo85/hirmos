import type {MusicBrainzSqlSession} from './musicbrainz-sql-session.js';
import {eligibleAlbumGroups,type CompleteMedium} from './complete-edition-consensus.js';
import type {CorrespondenceTrack,RecordingObservation} from './recording-correspondence-policy.js';
import {localAlbumKey,localAlbumParts} from './local-edition-evidence.js';
import {correspondenceTitle} from './release-correspondence.js';

/** Unlike discovery's title-filtered rows, this reads EVERY position and medium. */
export async function readCompleteEditions(session:MusicBrainzSqlSession,artist:number,local:readonly CorrespondenceTrack[],observations:readonly RecordingObservation[]):Promise<CompleteMedium[]> {
 const names=new Set(eligibleAlbumGroups(local).map(tracks=>localAlbumParts(tracks[0]!.album!).albumKey));
 const ids=[...new Set(observations.flatMap(o=>o.edition&&names.has(localAlbumKey(o.edition.title??''))?[o.edition.id]:[]))].sort();
 const media=new Map<number,CompleteMedium>();
 for(let i=0;i<ids.length;i+=32){
  const rows=await session.query<{release_id:string;album:string;group_id:string;live:boolean;medium_id:number;disc:number;medium_title:string;track_count:number;track_id:string|null;position:number|null;title:string|null;length:number|null;recording_id:string|null;recording_title:string|null;comment:string|null;credited:boolean}>(`SELECT rel.gid::text release_id,rel.name album,g.gid::text group_id,
   EXISTS(SELECT 1 FROM musicbrainz.release_group_secondary_type_join j JOIN musicbrainz.release_group_secondary_type ty ON ty.id=j.secondary_type WHERE j.release_group=g.id AND ty.name='Live') live,
   m.id medium_id,m.position disc,m.name medium_title,m.track_count,t.gid::text track_id,t.position,t.name title,t.length,r.gid::text recording_id,r.name recording_title,r.comment,
   EXISTS(SELECT 1 FROM musicbrainz.artist_credit_name c WHERE c.artist_credit=t.artist_credit AND c.artist=$2)
   AND EXISTS(SELECT 1 FROM musicbrainz.artist_credit_name c WHERE c.artist_credit=r.artist_credit AND c.artist=$2) credited
   FROM musicbrainz.release rel JOIN musicbrainz.release_group g ON g.id=rel.release_group
   JOIN musicbrainz.medium m ON m.release=rel.id LEFT JOIN musicbrainz.track t ON t.medium=m.id
   LEFT JOIN musicbrainz.recording r ON r.id=t.recording WHERE rel.gid=ANY($1::uuid[])
   ORDER BY rel.gid,m.position,t.position`,[ids.slice(i,i+32),artist]);
  for(const r of rows){
   let m=media.get(r.medium_id);if(!m){m={releaseId:r.release_id,groupId:r.group_id,album:r.album,mediumId:r.medium_id,disc:r.disc,title:r.medium_title,trackCount:r.track_count,tracks:[]};media.set(r.medium_id,m);}
   if(r.track_id&&r.recording_id&&r.position)m.tracks.push({recordingId:r.recording_id,title:r.title??'',durationMs:r.length??0,artistConfirmed:r.credited,
    version:[r.comment,correspondenceTitle(r.recording_title??'').detail].filter(Boolean).join(' '),
    edition:{id:r.release_id,groupId:r.group_id,title:r.album,live:r.live,mediumId:r.medium_id,mediumTitle:r.medium_title,disc:r.disc,position:r.position,trackId:r.track_id}});
  }
 }
 return [...media.values()];
}
