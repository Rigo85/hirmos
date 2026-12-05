import {assertArtistContext,confirmedArtistId,type ArtistContext,type ExternalReference,type PopularRanking,type SongReference} from './contracts.js';

import {compatibleDuration,type EditionDuration} from './edition-duration.js';
export const recordingMatchPolicy='popular-song-selection-v2';
export interface MatchingTrack {
  sourceId:string;id:string;artistId:string|null;title:string;album:string;durationMs:number;active:boolean;
  recordingReferences:readonly ExternalReference[];
  /** Only supplied by the repository after review/fingerprint/artist validation. */
  reviewedEditions?:readonly {reference:ExternalReference;songReference:SongReference|null;originalAlbum:boolean;versionLabel?:string|null;editionDuration?:EditionDuration|null;equivalenceKey?:string}[];
}
export type RecordingMatchReason='source_reference'|'recording_identifier'|'not_in_library'|'unavailable'
  |'identity_required'|'artist_credit_unconfirmed'|'duration_missing'|'duration_conflict'
  |'metadata_conflict'|'version_evidence_required'|'multiple_local_editions'|'duplicate_reference'|'duplicate_local_track'|'represented_version'|'song_title_duration'|'generic_title'|'manual_decision';
export interface PopularChoice {
  key:string;songReference:SongReference|null;representedTrackIds:string[];versionLabel?:string|null;
  reason:'source_reference'|'previous_copy'|'documented_original_album'|'documented_local_edition'|'stable_reference';
}
export interface RecordingMatch {
  position:number;status:'matched'|'represented'|'unresolved'|'unavailable';reason:RecordingMatchReason;
  localTrackId:string|null;candidateIds:string[];
  choice?:PopularChoice;
}
export interface PopularResolution {
  policy:string;matches:RecordingMatch[];trackIds:string[];representedTrackIds:string[];requiresReview:boolean;
}

/** Conservative candidate retrieval, not an equivalence proof. Preserve version
 * qualifiers and accents; recognize only an isolated mastering suffix.
 */
export function recordingTitle(value:string):{full:string;base:string;mastering:string|null} {
  const full=value.normalize('NFKC').toLowerCase().replace(/[‘’ʼ]/g,"'").replace(/[‐‑‒–—]/g,'-').replace(/\s+/g,' ').trim();
  const suffix=/(?:\s*\((?:(?:19|20)\d{2}\s+)?remaster(?:ed)?(?:\s+(?:19|20)\d{2})?\)|\s+-\s+(?:(?:19|20)\d{2}\s+)?remaster(?:ed)?(?:\s+(?:19|20)\d{2})?)$/;
  const match=full.match(suffix);
  return {full,base:match?full.slice(0,match.index).trim():full,mastering:match?.[0].trim()??null};
}

/** Only stable local IDs or exact recording identifiers can resolve a track here.
 * Names, duration, release title and `version: documented` never grant approval.
 * Copies keep their local IDs. Only the Popular selection chooses a playable copy;
 * reviewed song relationships can group distinct performances without merging them.
 */
export function resolvePopularRecordings(context:ArtistContext,ranking:PopularRanking,tracks:readonly MatchingTrack[],
  options:{preferredTrackIds?:readonly string[];deferGrouping?:boolean}={}):PopularResolution {
  assertArtistContext(context);
  if(ranking.entries.length>10000||tracks.length>100000)throw new Error('Metadata matching input exceeds its budget');
  const byId=new Map<string,MatchingTrack>(),byTitle=new Map<string,MatchingTrack[]>(),byReference=new Map<string,MatchingTrack[]>();
  const byReviewedSong=new Map<string,Set<string>>();
  const members=new Set(context.memberIds);
  for(const track of tracks){
    if(track.sourceId!==context.sourceId)continue;
    if(byId.has(track.id))throw new Error('Duplicate local inventory reference');
    byId.set(track.id,track);
    if(!track.active||!track.artistId||!members.has(track.artistId))continue;
    append(byTitle,recordingTitle(track.title).base,track);
    for(const reference of track.recordingReferences)if(reference.kind==='recording')append(byReference,key(reference),track);
    for(const edition of track.reviewedEditions??[])if(edition.songReference){
      const k=songKey(edition.songReference),ids=byReviewedSong.get(k)??new Set<string>();ids.add(track.id);byReviewedSong.set(k,ids);
    }
  }
  const occurrences=new Map<string,number>();let previous=0;
  for(const entry of ranking.entries){
    if(!Number.isSafeInteger(entry.position)||entry.position<=previous)throw new Error('Invalid ranking positions');
    previous=entry.position;
    const ref=entry.recording.reference,refKey=ref.kind==='external'?`external:${key(ref.value)}`:JSON.stringify(['local',ref.value.sourceId,ref.value.id]);
    occurrences.set(refKey,(occurrences.get(refKey)??0)+1);
  }
  const matches:RecordingMatch[]=ranking.entries.map(entry=>{
    const recording=entry.recording,ref=recording.reference;
    const result=(status:RecordingMatch['status'],reason:RecordingMatchReason,candidates:readonly MatchingTrack[]=[],localTrackId:string|null=null):RecordingMatch=>({
      position:entry.position,status,reason,candidateIds:[...new Set(candidates.map(t=>t.id))].sort(),localTrackId,
    });
    const refKey=ref.kind==='external'?`external:${key(ref.value)}`:JSON.stringify(['local',ref.value.sourceId,ref.value.id]);
    if((occurrences.get(refKey)??0)>1||entry.issues.includes('repeated_reference'))return result('unresolved','duplicate_reference');
    if(ref.kind==='local'){
      if(ref.value.sourceId!==context.sourceId||ref.value.kind!=='track')return result('unresolved','metadata_conflict');
      const local=byId.get(ref.value.id);
      if(!local?.active)return result('unavailable','unavailable');
      if(!local.artistId||!members.has(local.artistId)||entry.issues.includes('artist_credit_unconfirmed')
        ||!recording.credits.some(c=>c.reference&&'sourceId'in c.reference&&c.reference.sourceId===context.sourceId
          &&c.reference.kind==='artist'&&members.has(c.reference.id)))return result('unresolved','artist_credit_unconfirmed',[local]);
      if(recordingTitle(local.title).base!==recordingTitle(recording.title).base)return result('unresolved','metadata_conflict',[local]);
      const resolved=result('matched','source_reference',[local],local.id);
      const editions=local.reviewedEditions??[],songs=uniqueSongs(editions.map(e=>e.songReference));
      const refs=[...new Map(local.recordingReferences.map(r=>[key(r),r])).values()];
      const song=songs.length===1?songs[0]!:null;
      resolved.choice={key:song?songKey(song):refs.length===1?key(refs[0]!):JSON.stringify(['local',context.sourceId,local.id]),
        songReference:song,representedTrackIds:[local.id],reason:'source_reference',versionLabel:editions.length===1?editions[0]!.versionLabel??null:null};
      return resolved;
    }
    if(ref.value.kind!=='recording')return result('unresolved','metadata_conflict');
    const exact=byReference.get(key(ref.value))??[];
    const titled=byTitle.get(recordingTitle(recording.title).base)??[];
    const candidates=exact.length?exact:titled;
    if(!candidates.length)return result('unavailable','not_in_library');
    const artistId=confirmedArtistId(context,ref.value.namespace);
    if(!artistId)return result('unresolved','identity_required',candidates);
    if(entry.issues.includes('artist_credit_unconfirmed')||!recording.credits.some(c=>c.reference&&'namespace'in c.reference
      &&c.reference.namespace===ref.value.namespace&&c.reference.kind==='artist'&&c.reference.id===artistId))
      return result('unresolved','artist_credit_unconfirmed',candidates);
    // Reviewed edition evidence can explain punctuation, title and version labels.
    // Unreviewed source tags still need corroboration; an ID alone is not enough.
    if(exact.some(t=>!reviewedEdition(t,ref.value)&&recordingTitle(t.title).base!==recordingTitle(recording.title).base))return result('unresolved','metadata_conflict',candidates);
    const durationFor=(t:MatchingTrack)=>reviewedEdition(t,ref.value)?.editionDuration?.durationMs??recording.durationMs;
    if(candidates.some(t=>!durationFor(t)||!Number.isFinite(durationFor(t))||durationFor(t)!<=0)
      ||candidates.some(t=>!Number.isFinite(t.durationMs)||t.durationMs<=0))return result('unresolved','duration_missing',candidates);
    const compatible=candidates.filter(t=>compatibleDuration(t.durationMs,durationFor(t)));
    if(!compatible.length)return result('unresolved','duration_conflict',candidates);
    if(!exact.length)return result('unresolved','version_evidence_required',compatible);
    // A conflicting duplicate tagged with the same ID is not silently discarded.
    if(compatible.length!==exact.length)return result('unresolved','metadata_conflict',candidates);
    const songs=uniqueSongs(exact.map(t=>reviewedEdition(t,ref.value)?.songReference??null));
    if(songs.length>1)return result('unresolved','metadata_conflict',exact);
    const previous=new Map((options.preferredTrackIds??[]).map((id,index)=>[id,index]));
    const ordered=[...exact].sort((a,b)=>(previous.get(a.id)??Infinity)-(previous.get(b.id)??Infinity)
      ||Number(!!reviewedEdition(b,ref.value)?.originalAlbum)-Number(!!reviewedEdition(a,ref.value)?.originalAlbum)
      ||(a.id<b.id?-1:a.id>b.id?1:0));
    const chosen=ordered[0]!,edition=reviewedEdition(chosen,ref.value),song=edition?.songReference??null;
    const resolved=result('matched','recording_identifier',exact,chosen.id);
    resolved.choice={key:song?songKey(song):edition?.equivalenceKey??key(ref.value),songReference:song,versionLabel:edition?.versionLabel??null,
      representedTrackIds:exact.map(t=>t.id).sort(),reason:previous.has(chosen.id)?'previous_copy':edition?.originalAlbum?'documented_original_album':'stable_reference'};
    return resolved;
  });
  if(options.deferGrouping)return {policy:recordingMatchPolicy,matches,trackIds:matches.flatMap(m=>m.localTrackId?[m.localTrackId]:[]),representedTrackIds:[],requiresReview:matches.some(m=>m.status==='unresolved')};
  // Provider positions are already ascending. The first available, confirmed
  // performance wins a song slot and retains its own position/value, never a sum.
  const groups=new Map<string,RecordingMatch>();
  for(const match of matches){
    if(!match.localTrackId||!match.choice)continue;
    const first=groups.get(match.choice.key);
    if(!first){groups.set(match.choice.key,match);continue;}
    first.choice!.representedTrackIds=[...new Set([...first.choice!.representedTrackIds,...match.choice.representedTrackIds])].sort();
    match.status='represented';match.reason='represented_version';match.localTrackId=null;
  }
  // A former selected performance can leave the provider's returned window while
  // another proven performance represents the same song. Coverage uses current
  // reviewed local relationships, not the former selection's cached group members.
  for(const group of groups.values())if(group.choice?.songReference){
    const covered=byReviewedSong.get(group.choice.key)??[];
    group.choice.representedTrackIds=[...new Set([...group.choice.representedTrackIds,...covered])].sort();
  }
  const localCounts=new Map<string,number>();
  for(const m of groups.values())if(m.localTrackId)localCounts.set(m.localTrackId,(localCounts.get(m.localTrackId)??0)+1);
  const invalidGroups=new Set([...groups].filter(([,m])=>(localCounts.get(m.localTrackId!)??0)>1).map(([k])=>k));
  for(const m of matches)if(m.choice&&invalidGroups.has(m.choice.key)){
    m.status='unresolved';m.reason='duplicate_local_track';m.localTrackId=null;delete m.choice;
  }
  return {policy:recordingMatchPolicy,matches,trackIds:matches.flatMap(m=>m.localTrackId?[m.localTrackId]:[]),
    representedTrackIds:[...new Set(matches.flatMap(m=>m.status==='matched'?m.choice?.representedTrackIds??[]:[]))],
    requiresReview:matches.some(m=>m.status==='unresolved')};
}
function key(reference:ExternalReference){return JSON.stringify([reference.namespace,reference.kind,reference.id]);}
function songKey(reference:SongReference){return JSON.stringify([reference.namespace,reference.kind,reference.id]);}
function uniqueSongs(refs:readonly (SongReference|null)[]):SongReference[]{return [...new Map(refs.flatMap(r=>r?[[songKey(r),r] as const]:[])).values()];}
function reviewedEdition(track:MatchingTrack,ref:ExternalReference){return track.reviewedEditions?.find(e=>key(e.reference)===key(ref));}
function append(map:Map<string,MatchingTrack[]>,key:string,value:MatchingTrack){const list=map.get(key)??[];if(!list.some(t=>t.id===value.id))list.push(value);map.set(key,list);}
