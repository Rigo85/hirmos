import {versionHints,titleAnnotations} from './performance-version.js';
import {localAlbumKey,localEditionAllows,type LocalEditionEvidence} from './local-edition-evidence.js';
import {cleanedCorrespondenceTitle} from './correspondence-title-normalization.js';
export interface SongFacts {
 credits:readonly string[];works:readonly string[];partial:boolean;versions?:readonly string[];
 workLinks?:readonly {id:string;title:string;partial:boolean;medley:boolean}[];
 editions?:readonly {album:string;title:string;durationMs:number}[];
}
const neutral=/^(?:(?:(?:19|20)\d{2}\s+)?remaster(?:ed)?(?:\s+(?:19|20)\d{2})?|album version)$/i;
export function songTitle(value:string,options:Parameters<typeof cleanedCorrespondenceTitle>[1]={}){
 const cleaned=cleanedCorrespondenceTitle(value,options);
 const sourceNote=(s:string)=>/^from\s+.+\b(?:soundtrack|ost|motion picture)\b/i.test(s)&&! /\b(?:live|concert|session|remix|demo|karaoke|instrumental|acoustic)\b/i.test(s);
 const title=cleaned.title.replace(/[‘’ʼ]/g,"'").replace(/[‐‑‒–—]/g,'-')
  .replace(/\(([^()]*)\)|\[([^\[\]]*)\]/g,(part,a:string|undefined,b:string|undefined)=>neutral.test((a??b??'').trim())||sourceNote((a??b??'').trim())?'':part)
  .replace(/\s+-\s+([^()]+)$/, (part,label:string)=>neutral.test(label.trim())?'':part).replace(/\s+/g,' ').trim();
 return {key:title.normalize('NFKD').replace(/\p{M}/gu,'').replace(/[^\p{L}\p{N}]/gu,''),title,steps:cleaned.steps};
}
/** Only song selection gets the additional uncertainty of whole-second tags.
 * Exact recording identity keeps its existing duration contract. */
export function compatibleSongDuration(local:number,observed:number|null|undefined):boolean {
 return Number.isFinite(local)&&local>0&&typeof observed==='number'&&Number.isFinite(observed)&&observed>0&&
  Math.abs(local-observed)<=Math.min(4000,Math.max(2000,local*.01))+(local%1000===0?1000:0);
}
export function songWorks(title:string,facts:SongFacts|undefined):{allowed:boolean;ids:string[]} {
 if(!facts)return {allowed:true,ids:[]};
 if(!facts.workLinks)return {allowed:!facts.partial&&facts.works.length<=1,ids:[...facts.works]};
 const links=[...new Map(facts.workLinks.map(w=>[JSON.stringify([w.id,w.title,w.partial,w.medley]),w])).values()];
 if(links.some(w=>w.medley)||/\bmedley\b/i.test(title))return {allowed:false,ids:[]};
 if(!links.length)return {allowed:true,ids:[]};
 const full=links.filter(w=>!w.partial),matching=full.filter(w=>songTitle(w.title).key===songTitle(title).key);
 // A full performance with the same title can coexist with an incidental partial
 // quote or same-title translated work. This does not merge or choose work IDs.
 if(matching.length&&matching.length===full.length)return {allowed:true,ids:[...new Set(matching.map(w=>w.id))]};
 return {allowed:full.length===1&&links.length===1,ids:full.map(w=>w.id)};
}
export function compatibleSongVersion(local:{title:string;album:string;durationMs:number},recording:{title:string;version:{description:string|null}},facts:SongFacts|undefined,
 localEvidence?:LocalEditionEvidence,recordingId=''):boolean {
 const descriptions=[...(facts?.versions??[]),recording.version.description??'',...titleAnnotations(recording.title)];
 if(localEvidence&&localEvidence.state!=='unknown'){
  if(!localEditionAllows(localEvidence,recordingId,descriptions))return false;
  if(localEvidence.state==='known'&&localEvidence.recordingIds.includes(recordingId))return true;
  // A disc-number conflict withholds exact identity, not the corroborated
  // performance. Song matching may still select that observed ranked recording.
  if(localEvidence.state==='version_only'&&localEvidence.observations.some(o=>o.recordingId===recordingId))return true;
 }
 const hints=[...new Set(descriptions.flatMap(versionHints))];
 const localHints=titleAnnotations(local.title).flatMap(versionHints);
 if(localHints.some(h=>!hints.includes(h)))return false;
 if(!hints.length)return true;
 const years=(s:string):string[]=>s.match(/\b(?:19|20)\d{2}\b/g)??[];
 const ly=years(local.title+' '+local.album),ry=years(descriptions.join(' '));
 if(hints.every(h=>localHints.includes(h))&&(!ly.length||!ry.length||ly.some(y=>ry.includes(y))))return true;
 // Album names corroborate an explicitly annotated version only. Ordinary song
 // selection never requires equal albums. SQL must link THIS recording, title
 // and compatible duration to that album, not just a similarly named release.
 return (facts?.editions??[]).some(e=>localAlbumKey(e.album)===localAlbumKey(local.album)&&
   songTitle(e.title).key===songTitle(local.title).key&&compatibleSongDuration(local.durationMs,e.durationMs));
}
