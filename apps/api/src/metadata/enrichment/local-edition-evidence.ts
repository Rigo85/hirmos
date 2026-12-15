import {versionHints,titleAnnotations} from './performance-version.js';

export interface EditionObservation {
 recordingId:string;title:string;durationMs:number;version:string;
 edition:{id:string;trackId:string;disc:number;position:number;title?:string;groupId?:string;live?:boolean;mediumId?:number;mediumTitle?:string}|null;
}
export interface LocalEditionTrack {title:string;album?:string;durationMs:number;trackNumber?:number|null;discNumber?:number|null}
export interface LocalEditionEvidence {
 state:'known'|'version_only'|'unknown';reason:'local_edition'|'local_medium'|'disc_number_conflict'|'no_local_edition'|'mixed_versions'|'album_homonyms'|'position_conflict';
 observations:readonly EditionObservation[];recordingIds:readonly string[];hints:readonly string[];
 discConflict?:{tag:number;label:number};
}
/** Remove only packaging labels, never a performance/date/place. In particular
 * "Live at ..." and "Alive ..." are neither equivalent nor stripped. */
const packaging=/^(?:(?:(?:19|20)\d{2}\s+)?(?:remaster(?:ed)?|remasterizad[oa]|reissue)(?:\s+(?:19|20)\d{2})?|super deluxe(?: edition)?|(?:deluxe|expanded|special|anniversary) edition)$/;
export function localAlbumKey(value:string):string {
 return value.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[‘’ʼ]/g,"'")
  .replace(/[‐‑‒–—]/g,'-')
  .replace(/\(([^()]*)\)|\[([^\[\]]*)\]/g,(label,a:string|undefined,b:string|undefined)=>{
   const parts=(a??b??'').split(/\s*\/\s*/);
   return parts.length>1&&parts.every(p=>packaging.test(p.trim()))?'':label;
  })
  .replace(/[([]\s*(?:(?:cd|disc|disk)\s*\d+|(?:(?:19|20)\d{2}\s+)?(?:remaster(?:ed)?|remasterizad[oa]|reissue)(?:\s+(?:19|20)\d{2})?|super deluxe(?: edition)?|(?:deluxe|expanded|special|anniversary) edition)\s*[)\]]/g,'')
  .replace(/\s+(?:-\s+)?(?:cd|disc|disk)\s*\d+$/,'')
  .replace(/[^\p{L}\p{N}]/gu,'');
}
/** A split disc is a structured label, not an album alias. Never discard its
 * performance text: the SQL medium must match it as well as its number. */
export function localAlbumParts(value:string):{albumKey:string;disc:number|null;mediumKey:string|null} {
 const normalized=value.replace(/[‐‑‒–—]/g,'-');
 const part=/^(.*?)\s*(?:\(\s*(?:cd|disc|disk)\s*([1-9]\d*)\s*[-:]\s*([^()]+)\)|\[\s*(?:cd|disc|disk)\s*([1-9]\d*)\s*[-:]\s*([^\[\]]+)\])\s*$/i.exec(normalized);
 if(!part||!part[1]!.trim())return {albumKey:localAlbumKey(value),disc:null,mediumKey:null};
 const disc=Number(part[2]??part[4]),mediumKey=mediumTitleKey(part[3]??part[5]??'');
 return Number.isSafeInteger(disc)&&mediumKey?{albumKey:localAlbumKey(part[1]!),disc,mediumKey}:{albumKey:localAlbumKey(value),disc:null,mediumKey:null};
}
const mediumTitleKey=(value:string)=>value.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
export function observationHints(o:EditionObservation):string[]{
 const explicit=[...new Set([o.version,...titleAnnotations(o.title)].flatMap(versionHints))];
 // A Live group describes the release, not every bonus track. An explicit studio
 // annotation is retained; mixed performances therefore remain unknown.
 if(o.edition?.live&&!explicit.includes('live')&&!/\b(?:studio|not live)\b/i.test(o.version))explicit.push('live');
 return explicit.sort();
}
export function assessLocalEdition(local:LocalEditionTrack,observations:readonly EditionObservation[],
 titleMatches:(title:string)=>boolean,durationMatches:(local:number,observed:number)=>boolean):LocalEditionEvidence {
 const unknown=(reason:LocalEditionEvidence['reason']):LocalEditionEvidence=>({state:'unknown',reason,observations:[],recordingIds:[],hints:[]});
 if(!local.album)return unknown('no_local_edition');
 const parts=localAlbumParts(local.album);
 let own=observations.filter(o=>o.edition?.groupId&&localAlbumKey(o.edition.title??'')===parts.albumKey
  &&(parts.disc===null||(o.edition.disc===parts.disc&&mediumTitleKey(o.edition.mediumTitle??'')===parts.mediumKey))
  &&titleMatches(o.title)&&durationMatches(local.durationMs,o.durationMs));
 if(!own.length)return unknown('no_local_edition');
 if(new Set(own.map(o=>o.edition!.groupId)).size>1)return unknown('album_homonyms');
 // Position only disambiguates an otherwise matching edition. It is not a
 // catalog-wide gate and never selects an unrelated album by track number.
 const discConflict=parts.disc!==null&&!!local.discNumber&&local.discNumber!==parts.disc;
 if(local.trackNumber||local.discNumber){
  const positioned=own.filter(o=>(!local.trackNumber||o.edition!.position===local.trackNumber)&&
   (discConflict||!local.discNumber||o.edition!.disc===local.discNumber));
  if(positioned.length)own=positioned;
  else return unknown('position_conflict');
 }
 const signatures=new Set(own.map(o=>JSON.stringify(observationHints(o))));
 if(signatures.size!==1)return unknown('mixed_versions');
 const hints=observationHints(own[0]!);
 const stated=titleAnnotations(local.title).flatMap(versionHints);
 if(stated.some(h=>!hints.includes(h)))return unknown('mixed_versions');
 // Unanimous edition evidence can exclude an incompatible performance even
 // when split-disc numbering prevents assigning an exact recording identity.
 if(discConflict)return {state:'version_only',reason:'disc_number_conflict',observations:own,recordingIds:[],hints,
  discConflict:{tag:local.discNumber!,label:parts.disc!}};
 return {state:'known',reason:parts.disc===null?'local_edition':'local_medium',observations:own,recordingIds:[...new Set(own.map(o=>o.recordingId))].sort(),hints};
}
/** Absence of annotations is not a studio proof. Only a unanimously known local
 * edition can contradict a ranked performance; unknown evidence adds no veto. */
export function localEditionAllows(evidence:LocalEditionEvidence,recordingId:string,descriptions:readonly string[]):boolean {
 if(evidence.state==='unknown'||evidence.state==='known'&&evidence.recordingIds.includes(recordingId))return true;
 const remote=[...new Set(descriptions.flatMap(versionHints))].sort();
 return JSON.stringify(evidence.hints)===JSON.stringify(remote);
}
