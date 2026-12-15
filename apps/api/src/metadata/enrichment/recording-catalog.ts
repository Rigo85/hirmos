import {createHash} from 'node:crypto';
export interface RecordingCatalogRow {
  source_id:string;remote_track_id:string;remote_artist_id:string|null;title:string;artist_name:string;album_name:string;
  remote_album_id:string|null;duration_ms:number;track_number:number|null;disc_number:number|null;
  musicbrainz_recording_id:string|null;missing_since:Date|null;
}
export const recordingCatalogColumns='source_id,remote_track_id,remote_artist_id,title,artist_name,album_name,remote_album_id,duration_ms,track_number,disc_number,musicbrainz_recording_id,missing_since';
export function recordingFingerprint(t:RecordingCatalogRow):string{return createHash('sha256').update(JSON.stringify([
  t.source_id,t.remote_track_id,t.remote_artist_id,t.title,t.artist_name,t.album_name,t.remote_album_id,t.duration_ms,
  t.track_number,t.disc_number,t.musicbrainz_recording_id,t.missing_since===null,
])).digest('hex');}

/** Complete active album membership, including tracks credited to other artists. */
export function albumFingerprint(rows:readonly RecordingCatalogRow[]):string {
 return albumMemberFingerprint(rows.filter(t=>t.missing_since===null).map(t=>({id:t.remote_track_id,fingerprint:recordingFingerprint(t)})));
}
export function albumMemberFingerprint(rows:readonly {id:string;fingerprint:string}[]):string {
 return createHash('sha256').update(JSON.stringify([...rows].sort((a,b)=>a.id.localeCompare(b.id)).map(t=>[t.id,t.fingerprint]))).digest('hex');
}
