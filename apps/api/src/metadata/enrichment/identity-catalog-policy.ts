import type {IdentityCatalogMatch,IdentityLocalTrack} from './contracts.js';

export const normalizeIdentityText=(value:string)=>value.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase()
  .replace(/ς/g,'σ')
  .replace(/&/g,' and ').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export const identityAlbum=(value:string)=>normalizeIdentityText(value).replace(/\bvol\b/g,'volume').replace(/\b0+(\d+)\b/g,'$1');
const markers=new Set(['unknown','unknown artist','various','various artists','artista desconocido','artistas varios','unknown album']);
export const identityPlaceholder=(name:string)=>markers.has(normalizeIdentityText(name));
// Special-purpose identities, not all artists of type Other.
export const specialArtist=(_id:string,name:string)=>/^\[(unknown|no artist|anonymous|traditional|data|dialogue)\]$/i.test(name)||name==='Various Artists';

/** Search normalization only: no song merging or local ID changes. */
export function identityTitle(title:string,description=''):{base:string;versions:string[]} {
  const versions=new Set<string>();
  const scan=(value:string)=>{
    if(/\blive\b|\bin concert\b/i.test(value))versions.add('live');
    if(/\binstrumental\b/i.test(value))versions.add('instrumental');
    if(/\bacoustic\b|\bunplugged\b/i.test(value))versions.add('acoustic');
    if(/\bextended\b|\blong version\b/i.test(value))versions.add('extended');
    if(/\bremix\b|\b(?:club|dance|dub) mix\b/i.test(value))versions.add('remix');
    if(/\bradio (?:edit|version)\b/i.test(value))versions.add('radio');
  };
  scan(description);
  const base=title.replace(/\([^)]*\)|\[[^\]]*\]/g,part=>{
    scan(part);
    return /\b(?:live|instrumental|acoustic|unplugged|extended|long version|remix|mix|radio|remaster(?:ed)?|version)\b/i.test(part)?' ':part;
  }).replace(/\s[-–—]\s(.+)$/,(all,part:string)=>{
    scan(part);return /\b(?:live|instrumental|acoustic|extended|remix|remaster(?:ed)?|radio)\b/i.test(part)?' ':all;
  });
  return {base:normalizeIdentityText(base),versions:[...versions].sort()};
}
export function matchLevel(local:IdentityLocalTrack,match:IdentityCatalogMatch):0|1|2|3 {
  const a=identityTitle(local.title),b=identityTitle(match.title,match.description??'');
  if(!a.base||a.base!==b.base)return 0;
  const sameVersion=a.versions.join('|')===b.versions.join('|');
  if(a.versions.length&&b.versions.length&&!sameVersion)return 1;
  const duration=local.durationMs!==null&&match.durationMs!==null&&local.durationMs>0&&match.durationMs>0
    &&Math.abs(local.durationMs-match.durationMs)<=Math.max(3000,Math.min(12000,local.durationMs*.05));
  const r=match.release;
  if(r&&!identityPlaceholder(local.album)&&identityAlbum(local.album)===identityAlbum(r.title)){
    // Position alone is not a release identity: also corroborate the track count
    // and compilation/album credit. Dates are context, never an exact-year gate.
    const credit=!!local.albumArtist&&r.artistNames.some(n=>normalizeIdentityText(n)===normalizeIdentityText(local.albumArtist!));
    const position=local.trackNumber===r.position&&(local.discNumber===r.medium||!local.discNumber&&r.mediumCount===1);
    const layout=!!local.albumTrackCount&&local.albumTrackCount===r.trackCount;
    if(duration&&(position||credit&&layout)||position&&layout&&credit)return 3;
  }
  // A generic short title without a version requires edition corroboration.
  const informative=a.base.split(' ').length>1||a.versions.length>0;
  return duration&&informative&&sameVersion?2:1;
}
