import {completeEditionConsensus,type CompleteMedium} from './complete-edition-consensus.js';
import {cleanedCorrespondenceTitle} from './correspondence-title-normalization.js';
import {correspondenceTitle,corroboratingTitle} from './release-correspondence.js';
import {compatibleDuration} from './edition-duration.js';
import {assessLocalEdition,type EditionObservation} from './local-edition-evidence.js';
export const recordingCorrespondencePolicy='artist-recording-consensus-v9';
export interface TaggedRecordingDecision {
 original:string;current:string|null;outcome:string;
 corroboration?:{localTitle:string;remoteTitle:string;contextNormalized:boolean;localEdition:string;releaseTrackId:string|null};
}
export interface CorrespondenceTrack {id:string;title:string;album?:string;durationMs:number;artistNames?:string[];trackNumber?:number|null;discNumber?:number|null;sourceId?:string;albumId?:string|null;fingerprint?:string;artistConfirmed?:boolean;recordingId?:string|null}
export interface RecordingObservation {
 recordingId:string;title:string;version:string;durationMs:number;creditNames?:string[];isrcs?:string[];
 edition:EditionObservation['edition'];
}
const evidenceKey=(o:RecordingObservation)=>JSON.stringify([o.title,o.version,o.durationMs,
 o.edition?.id??null,o.edition?.trackId??null,o.edition?.disc??null,o.edition?.position??null,
 [...(o.creditNames??[])].sort(),[...(o.isrcs??[])].sort()]);
const compareEvidence=(a:RecordingObservation,b:RecordingObservation)=>Number(!a.edition)-Number(!b.edition)
 ||a.recordingId.localeCompare(b.recordingId)||evidenceKey(a).localeCompare(evidenceKey(b));
/** Search the whole repertoire. A corroborated local edition takes precedence
 * over durations from unrelated releases; an unknown edition adds no gate. */
export function recordingConsensus(local:readonly CorrespondenceTrack[],observations:readonly RecordingObservation[],albumTracks:readonly CorrespondenceTrack[]=[],inventory:readonly CompleteMedium[]=[]){
 const complete=completeEditionConsensus(albumTracks,inventory);
 const byTitle=new Map<string,RecordingObservation[]>();
 const normalized=new Map<string,RecordingObservation[]>();
 for(const o of observations){const key=correspondenceTitle(o.title).base,list=byTitle.get(key)??[];list.push(o);byTitle.set(key,list);
  const cleaned=correspondenceTitle(cleanedCorrespondenceTitle(o.title,{creditNames:o.creditNames}).title).base,secondary=normalized.get(cleaned)??[];secondary.push(o);normalized.set(cleaned,secondary);}
 return local.map(t=>{
  const exact=byTitle.get(correspondenceTitle(t.title).base)??[];
  // The guest extracted here retrieves candidates only. Actual explicit credits
  // are checked below; a title annotation cannot manufacture its own evidence.
  const guest=cleanedCorrespondenceTitle(t.title,t).title.match(/\s*[\[(](?:feat\.?|ft\.?|featuring)\s+([^\])]+)[\])]\s*$/i)?.[1];
  const keys=[[],...(guest?[[guest]]:[])].map(creditNames=>correspondenceTitle(cleanedCorrespondenceTitle(t.title,{...t,creditNames}).title).base);
  const secondary=[...new Set(keys.flatMap(k=>normalized.get(k)??[]))];
  const title=exact.length?exact:secondary.filter(o=>correspondenceTitle(cleanedCorrespondenceTitle(t.title,{...t,creditNames:o.creditNames}).title).base===correspondenceTitle(cleanedCorrespondenceTitle(o.title,{creditNames:o.creditNames}).title).base);
  const localEdition=assessLocalEdition(t,title,()=>true,compatibleDuration);
  const version=title.filter(o=>exact.length?corroboratingTitle(t.title,o.title,o.version):corroboratingTitle(cleanedCorrespondenceTitle(t.title,{...t,creditNames:o.creditNames}).title,cleanedCorrespondenceTitle(o.title,{creditNames:o.creditNames}).title,o.version));
  // A missing local "live" annotation cannot discard the actual local edition.
  const individual=localEdition.state==='version_only'?[]:localEdition.state==='known'?title.filter(o=>localEdition.observations.includes(o)):version.filter(o=>compatibleDuration(t.durationMs,o.durationMs));
  const consensus=complete.get(t.id),individualIds=new Set(individual.map(o=>o.recordingId));
  // Attach the cross-track dependency only when it changes the decision.
  const album=consensus&&(consensus.conflict||individualIds.size!==1||!individualIds.has(consensus.observations[0]!.recordingId))?consensus:null;
  const supported=album?(album.conflict?[]:album.observations):individual;
  const ids=[...new Set(supported.map(o=>o.recordingId))].sort();
  const isrcById=ids.map(id=>new Set(supported.filter(o=>o.recordingId===id).flatMap(o=>o.isrcs??[]).filter(c=>/^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/.test(c))));
  const commonIsrc=ids.length>1&&ids.length<=50?[...(isrcById[0]??[])].filter(c=>isrcById.every(s=>s.has(c))).sort()[0]:undefined;
  const chosen=ids.length===1||commonIsrc?[...supported].sort(compareEvidence)[0]!:null;
  return {trackId:t.id,taggedRecording:null as TaggedRecordingDecision|null,recordingId:chosen?.recordingId??null,observation:chosen,candidates:ids,
   normalization:exact.length?[]:chosen?cleanedCorrespondenceTitle(t.title,{...t,creditNames:chosen.creditNames}).steps:[],
   sharedIsrc:commonIsrc??null,equivalentRecordings:commonIsrc?ids.map(id=>supported.filter(o=>o.recordingId===id).sort(compareEvidence)[0]!):[],
   albumConsensus:album??null,
   localEdition:{state:localEdition.state,reason:localEdition.reason,recordingIds:localEdition.recordingIds,hints:localEdition.hints,...(localEdition.discConflict?{discConflict:localEdition.discConflict}:{})},
   reason:album?.conflict?'album_consensus_conflict':localEdition.state==='version_only'?'disc_number_conflict':chosen?'confirmed':!t.durationMs?'duration_missing':ids.length>1?'ambiguous_recording':version.length?'duration_conflict':title.length?'version_conflict':'no_title_evidence'};
 });
}
