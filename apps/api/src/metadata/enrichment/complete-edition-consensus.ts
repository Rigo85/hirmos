import type {CorrespondenceTrack,RecordingObservation} from './recording-correspondence-policy.js';
import {localAlbumParts,localAlbumKey,observationHints} from './local-edition-evidence.js';
import {correspondenceTitle,corroboratingTitle} from './release-correspondence.js';
import {titleAnnotations,versionHints} from './performance-version.js';
import {compatibleDuration} from './edition-duration.js';
import {albumMemberFingerprint} from './recording-catalog.js';

/** Unfiltered inventory, collected in the same SQL snapshot as observations. */
export interface CompleteMedium {
 releaseId:string;groupId:string;album:string;mediumId:number;disc:number;title:string;
 trackCount:number;tracks:Array<RecordingObservation & {artistConfirmed:boolean}>;
}
export interface AlbumContext {albumId:string;fingerprint:string}
export interface CompleteEditionDecision {
 context:AlbumContext;releaseIds:string[];groupId:string;members:string[];
 observations:RecordingObservation[];conflict:boolean;
}
const mediumKey=(s:string)=>s.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
function matches(t:CorrespondenceTrack,o:RecordingObservation):boolean {
 if(!compatibleDuration(t.durationMs,o.durationMs)||correspondenceTitle(t.title).base!==correspondenceTitle(o.title).base)return false;
 const local=[...new Set(titleAnnotations(t.title).flatMap(versionHints))].sort(),remote=observationHints(o);
 if(local.some(h=>!remote.includes(h))||remote.some(h=>h!=='live'&&!local.includes(h)))return false;
 // A complete local edition can corroborate an unlabelled live performance.
 // Other explicit version differences (including languages/re-recording) cannot.
 return corroboratingTitle(t.title,o.title,o.version)||!local.includes('live')&&remote.includes('live')&&corroboratingTitle(t.title+' (Live)',o.title,o.version+' live');
}

export function eligibleAlbumGroups(local:readonly CorrespondenceTrack[]):CorrespondenceTrack[][] {
 const albums=new Map<string,CorrespondenceTrack[]>();
 for(const t of local)if(t.albumId&&t.sourceId){const key=JSON.stringify([t.sourceId,t.albumId]),list=albums.get(key)??[];list.push(t);albums.set(key,list);}
 return [...albums.values()].filter(tracks=>tracks.every(t=>!!t.fingerprint&&t.artistConfirmed===true&&!!t.album&&!!t.trackNumber&&!!t.discNumber)
  &&new Set(tracks.map(t=>t.id)).size===tracks.length&&new Set(tracks.map(t=>[t.discNumber,t.trackNumber].join(':'))).size===tracks.length);
}

/** Additional evidence only. Incomplete albums keep the independent track path.
 * Complete candidates must agree: no score, ranking or closest-duration winner. */
export function completeEditionConsensus(local:readonly CorrespondenceTrack[],inventory:readonly CompleteMedium[]):Map<string,CompleteEditionDecision> {
 const result=new Map<string,CompleteEditionDecision>();
 for(const tracks of eligibleAlbumGroups(local)){
  const parts=localAlbumParts(tracks[0]!.album!);
  if(tracks.some(t=>JSON.stringify(localAlbumParts(t.album!))!==JSON.stringify(parts)||parts.disc!==null&&t.discNumber!==parts.disc))continue;
  const media=inventory.filter(m=>localAlbumKey(m.album)===parts.albumKey);
  // A homonymous release group is not resolved by deleting inconvenient rows.
  if(new Set(media.map(m=>m.groupId)).size!==1)continue;
  const candidates:Array<{release:string;observations:RecordingObservation[]}>=[];
  for(const release of [...new Set(media.map(m=>m.releaseId))].sort()){
   const selected=media.filter(m=>m.releaseId===release&&(parts.disc===null||m.disc===parts.disc&&mediumKey(m.title)===parts.mediumKey));
   if(!selected.length||new Set(selected.map(m=>m.disc)).size!==selected.length)continue;
   if(selected.some(m=>m.trackCount<=0||m.tracks.length!==m.trackCount||new Set(m.tracks.map(o=>o.edition?.position)).size!==m.trackCount||m.tracks.some(o=>!o.artistConfirmed||o.edition?.mediumId!==m.mediumId||o.edition.id!==release||o.edition.disc!==m.disc||!o.edition.position||o.edition.position>m.trackCount)))continue;
   const observed=selected.flatMap(m=>m.tracks);
   if(observed.length!==tracks.length)continue;
   const pairs=tracks.map(t=>observed.find(o=>o.edition!.disc===t.discNumber&&o.edition!.position===t.trackNumber));
   if(pairs.some((o,i)=>!o||!matches(tracks[i]!,o)))continue;
   candidates.push({release,observations:pairs as RecordingObservation[]});
  }
  if(!candidates.length)continue;
  const context={albumId:tracks[0]!.albumId!,fingerprint:albumMemberFingerprint(tracks.map(t=>({id:t.id,fingerprint:t.fingerprint!})))};
  for(let i=0;i<tracks.length;i++){
   const t=tracks[i]!,observations=candidates.map(c=>c.observations[i]!);
   const ids=new Set(observations.map(o=>o.recordingId)),hints=new Set(observations.map(o=>JSON.stringify(observationHints(o))));
   result.set(t.id,{context,releaseIds:candidates.map(c=>c.release),groupId:media[0]!.groupId,members:tracks.map(t=>t.id).sort(),observations,
    conflict:ids.size!==1||hints.size!==1||!!t.recordingId&&!ids.has(t.recordingId)});
  }
 }
 return result;
}
