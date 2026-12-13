import {confirmedArtistId,type ArtistContext,type PopularRanking,type RecordingCandidate,type SongReference} from './contracts.js';
import {resolvePopularRecordings,type MatchingTrack,type RecordingMatch,type PopularResolution} from './recording-matcher.js';
import {songTitle,songWorks,compatibleSongDuration,compatibleSongVersion,type SongFacts} from './popular-song-policy.js';
import {assessLocalEdition,localAlbumKey,localAlbumParts,type EditionObservation,type LocalEditionEvidence} from './local-edition-evidence.js';
export {songTitle};
export type {SongFacts};

export const popularSongPolicy='popular-library-song-v4';
export interface SongTrack extends MatchingTrack {artistNames?:readonly string[];trackNumber?:number|null;discNumber?:number|null}
export interface SongMatcherEvidence {
 facts:ReadonlyMap<string,SongFacts>;blocked:ReadonlySet<string>;
 observations?:readonly EditionObservation[];
 workGidExceptions?:Readonly<Record<string,string|null>>;
}
export function resolvedWork(ref:SongReference|null,evidence:SongMatcherEvidence):SongReference|null {
 if(!ref||ref.namespace!=='musicbrainz')return ref;
 const map=evidence.workGidExceptions,key=ref.id.toLowerCase();
 if(!map||!Object.hasOwn(map,key))return ref;
 const id=map[key];return id?{...ref,id}:null;
}
export function sameResolvedWork(a:SongReference|null,b:SongReference|null,evidence:SongMatcherEvidence):boolean {
 const left=resolvedWork(a,evidence),right=resolvedWork(b,evidence);
 return !!left&&!!right&&left.namespace===right.namespace&&left.id===right.id;
}
const refKey=(r:RecordingCandidate)=>r.reference.kind==='external'?r.reference.value.id:'';
const localEvidenceCache=new WeakMap<SongMatcherEvidence,Map<SongTrack,LocalEditionEvidence>>();
const localObservationIndex=new WeakMap<SongMatcherEvidence,Map<string,EditionObservation[]>>();
export function localSongEdition(track:SongTrack,evidence:SongMatcherEvidence):LocalEditionEvidence {
 let cache=localEvidenceCache.get(evidence);if(!cache){cache=new Map();localEvidenceCache.set(evidence,cache);}
 let local=cache.get(track);if(!local){
  const key=songTitle(track.title,{artistNames:track.artistNames,trackNumber:track.trackNumber}).key;
  let byAlbum=localObservationIndex.get(evidence);if(!byAlbum){byAlbum=new Map();for(const o of evidence.observations??[]){if(!o.edition?.groupId)continue;
   const k=localAlbumKey(o.edition.title??''),bucket=byAlbum.get(k)??[];bucket.push(o);byAlbum.set(k,bucket);}localObservationIndex.set(evidence,byAlbum);}
  local=assessLocalEdition(track,byAlbum.get(localAlbumParts(track.album).albumKey)??[],t=>songTitle(t).key===key,compatibleSongDuration);cache.set(track,local);
 }
 return local;
}
export function compatibleLocalSongVersion(track:SongTrack,recording:RecordingCandidate,evidence:SongMatcherEvidence):boolean {
 const local=localSongEdition(track,evidence),id=refKey(recording);let facts=evidence.facts.get(id);
 // The ranked ID may document the same live performance on another pressing,
 // with a different track position and no recording-level "live" comment.
 // Only unanimous evidence from the SAME local album group supplies that hint;
 // it grants no recording identity and cannot borrow a type from another album.
 if(local.state!=='unknown'&&local.hints.includes('live')&&!local.recordingIds.includes(id)){
  const key=songTitle(track.title,{artistNames:track.artistNames,trackNumber:track.trackNumber}).key;
  const observations=localObservationIndex.get(evidence)?.get(localAlbumParts(track.album).albumKey)??[];
  const ranked=assessLocalEdition({...track,trackNumber:null,discNumber:null},observations.filter(o=>o.recordingId===id),t=>songTitle(t).key===key,compatibleSongDuration);
  if(ranked.state==='known'&&ranked.hints.includes('live')&&ranked.observations[0]?.edition?.groupId===local.observations[0]?.edition?.groupId)
   facts={credits:[],works:[],partial:false,...facts,versions:[...(facts?.versions??[]),'live']};
 }
 return compatibleSongVersion(track,recording,facts,local,id);
}
export function compatibleSong(context:ArtistContext,recording:RecordingCandidate,track:SongTrack,evidence:SongMatcherEvidence):boolean {
 const ref=recording.reference;if(ref.kind!=='external'||ref.value.kind!=='recording')return false;
 if(!track.active||track.sourceId!==context.sourceId||!track.artistId||!context.memberIds.includes(track.artistId)||evidence.blocked.has(track.id))return false;
 const artist=confirmedArtistId(context,ref.value.namespace);
 if(!artist||!recording.credits.some(c=>c.reference&&'namespace'in c.reference&&c.reference.namespace===ref.value.namespace&&c.reference.id===artist&&c.reference.kind==='artist'))return false;
 const facts=evidence.facts.get(refKey(recording)),credits=[...(facts?.credits??[]),...recording.credits.flatMap(c=>c.name?[c.name]:[])];
 const local=songTitle(track.title,{artistNames:track.artistNames,trackNumber:track.trackNumber,creditNames:credits});
 const ranked=songTitle(recording.title,{creditNames:credits});
 // An edition's title belongs to this exact ranked recording. It is a candidate
 // alias, not permission to erase "original", "alternate lyrics" or "live".
 const titleMatches=local.key===ranked.key||(facts?.editions??[]).some(e=>songTitle(e.title,{creditNames:credits}).key===local.key);
 if(!ranked.key||['intro','outro','interlude'].includes(ranked.key)||!titleMatches||!compatibleSongDuration(track.durationMs,recording.durationMs))return false;
 const works=songWorks(recording.title,facts);if(!works.allowed||!compatibleLocalSongVersion(track,recording,evidence))return false;
 return reviewedWorksAgree(track,ref.value.namespace,works.ids,evidence);
}
function reviewedWorksAgree(track:SongTrack,namespace:string,ids:readonly string[],evidence:SongMatcherEvidence):boolean {
 const local=new Set<string>();
 for(const e of track.reviewedEditions??[])if(e.songReference){
  const work=resolvedWork(e.songReference,evidence);
  if(!work||work.namespace!==namespace)return false;
  local.add(work.id);
 }
 return local.size<=1&&(!local.size||!ids.length||ids.some(id=>local.has(id)));
}
export function currentWorkSupportsSelection(track:SongTrack,recording:RecordingCandidate,evidence:SongMatcherEvidence):boolean {
 if(!track.reviewedEditions?.some(e=>e.songReference))return true;
 const ref=recording.reference;if(ref.kind!=='external')return false;
 const works=songWorks(recording.title,evidence.facts.get(ref.value.id));
 return works.allowed&&reviewedWorksAgree(track,ref.value.namespace,works.ids,evidence);
}

/** Ranking first, library second. A song selection deliberately grants no MBID
 * to the local file. Exact reviewed matches stay available, including documented
 * edition lengths. The chosen row always retains its OWN ranking and count. */
export function resolvePopularSongs(context:ArtistContext,ranking:PopularRanking,tracks:readonly SongTrack[],evidence:SongMatcherEvidence,
 preferredTrackIds:readonly string[]=[]):PopularResolution {
 // A stored exact link is not authority against a corroborated local edition.
 const currentTracks=evidence.workGidExceptions?tracks.map(t=>({...t,reviewedEditions:t.reviewedEditions?.map(e=>({...e,songReference:resolvedWork(e.songReference,evidence)}))})):tracks;
 const safeTracks=currentTracks.map(t=>{const local=localSongEdition(t,evidence);return local.state==='unknown'?t:{...t,
  recordingReferences:t.recordingReferences.filter(r=>local.recordingIds.includes(r.id)),
  reviewedEditions:t.reviewedEditions?.filter(r=>local.recordingIds.includes(r.reference.id))};});
 const strict=resolvePopularRecordings(context,ranking,safeTracks,{preferredTrackIds,deferGrouping:true});
 const preferences=new Map(preferredTrackIds.map((id,i)=>[id,i]));
 const eligible=tracks.filter(t=>!evidence.blocked.has(t.id));
 const byTitle=new Map<string,SongTrack[]>();
 for(const track of eligible){
  // A guessed guest only retrieves candidates. compatibleSong below still
  // requires every guest in explicit external credits before it can match.
  const guest=track.title.match(/\s*[\[(](?:feat\.?|ft\.?|featuring)\s+([^\])]+)[\])]\s*$/i)?.[1];
  const keys=new Set([[],...(guest?[[guest]]:[])].map(creditNames=>songTitle(track.title,{artistNames:track.artistNames,trackNumber:track.trackNumber,creditNames}).key));
  for(const key of keys){const bucket=byTitle.get(key)??[];bucket.push(track);byTitle.set(key,bucket);}
 }
 const titleWorks=new Map<string,Set<string>>();
 for(const entry of ranking.entries){const r=entry.recording,facts=evidence.facts.get(refKey(r));
  const title=songTitle(r.title,{creditNames:facts?.credits}).key,works=titleWorks.get(title)??new Set<string>();
  for(const w of songWorks(r.title,facts).ids)works.add(w);titleWorks.set(title,works);
 }
 const matches:RecordingMatch[]=strict.matches.map((old,i)=>{
  const entry=ranking.entries[i]!,r=entry.recording;
  if(entry.issues.length||r.reference.kind!=='external'||old.reason==='metadata_conflict')return old;
  const inputFacts=evidence.facts.get(refKey(r));
  const inputKey=songTitle(r.title,{creditNames:[...(inputFacts?.credits??[]),...r.credits.flatMap(c=>c.name?[c.name]:[])]}).key;
  const titleKeys=[inputKey,...(inputFacts?.editions??[]).map(e=>songTitle(e.title,{creditNames:inputFacts?.credits}).key)];
  const compatible=[...new Set(titleKeys.flatMap(k=>byTitle.get(k)??[]))].filter(t=>compatibleSong(context,r,t,evidence));
  const exactCandidates=old.localTrackId?tracks.filter(t=>old.candidateIds.includes(t.id)&&!evidence.blocked.has(t.id)&&compatibleLocalSongVersion(t,r,evidence)):[];
  const own=(t:SongTrack)=>{const e=localSongEdition(t,evidence);return e.state==='known'&&e.recordingIds.includes(refKey(r));};
  const candidates=[...new Set([...compatible,...exactCandidates])].sort((a,b)=>Number(own(b))-Number(own(a))
   ||(preferences.get(a.id)??Infinity)-(preferences.get(b.id)??Infinity)||a.id.localeCompare(b.id));
  if(!candidates.length)return old.localTrackId?{...old,status:'unresolved',reason:'version_evidence_required',localTrackId:null,choice:undefined}:old;
  const chosen=candidates[0]!.id,exact=exactCandidates.some(t=>t.id===chosen)?old:null;
  const facts=evidence.facts.get(refKey(r)),credits=[...(facts?.credits??[]),...r.credits.flatMap(c=>c.name?[c.name]:[])];
  const title=songTitle(r.title,{creditNames:credits}).key;
  // Same-title contradictory works keep distinct slots; unknown identity cannot
  // contradict a known local work (compatibleSong enforces that before selection).
  const song=exact?.choice?.songReference??null;
  const known=titleWorks.get(title)??new Set<string>();
  // Conflicting work references do not authorize an inferred work identity.
  const effectiveWorks=songWorks(r.title,facts).ids;
  const work=song?.id??(effectiveWorks.length===1?effectiveWorks[0]:known.size===1?[...known][0]:null);
  const key=work&&known.size<=1?JSON.stringify(['musicbrainz','work',work]):JSON.stringify(['popular-song',context.sourceId,context.preferredId,title]);
  return {...(exact??old),status:'matched',reason:exact?.reason??'song_title_duration',localTrackId:chosen,
   candidateIds:candidates.map(t=>t.id).sort(),
   choice:{key,songReference:song,representedTrackIds:candidates.map(t=>t.id).sort(),
    reason:own(candidates[0]!)?'documented_local_edition':preferences.has(chosen)?'previous_copy':'stable_reference',versionLabel:exact?.choice?.versionLabel??null}};
 });
 const groups=new Map<string,RecordingMatch>();
 for(const m of matches){if(!m.localTrackId||!m.choice)continue;
  const first=groups.get(m.choice.key);
  if(!first){groups.set(m.choice.key,m);continue;}
  first.choice!.representedTrackIds=[...new Set([...first.choice!.representedTrackIds,...m.choice.representedTrackIds])].sort();
  m.status='represented';m.reason='represented_version';m.localTrackId=null;
 }
 for(const group of groups.values())if(group.choice?.songReference){
  const song=group.choice.songReference;
  const represented=eligible.filter(t=>t.active&&t.reviewedEditions?.some(e=>sameResolvedWork(e.songReference,song,evidence))).map(t=>t.id);
  group.choice.representedTrackIds=[...new Set([...group.choice.representedTrackIds,...represented])].sort();
 }
 const used=new Set<string>();
 for(const m of matches){if(!m.localTrackId)continue;
  if(used.has(m.localTrackId)){m.status='represented';m.reason='represented_version';m.localTrackId=null;}else used.add(m.localTrackId);
 }
 return {policy:popularSongPolicy,matches,trackIds:matches.flatMap(m=>m.localTrackId?[m.localTrackId]:[]),
  representedTrackIds:[...new Set(matches.flatMap(m=>m.status==='matched'?m.choice?.representedTrackIds??[]:[]))],requiresReview:matches.some(m=>m.status==='unresolved')};
}
