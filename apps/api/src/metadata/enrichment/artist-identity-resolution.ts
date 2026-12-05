import type {ArtistContext,IdentityCandidate,IdentityLocalTrack} from './contracts.js';
import {normalizeIdentityText,identityPlaceholder,specialArtist,matchLevel,identityTitle} from './identity-catalog-policy.js';
export const artistIdentityPolicy='artist-catalog-v4';
// Search order is diagnostic only; these legacy fields never authorize publication.
export const artistRankPolicy={strategy:'musicbrainz-name-alias-v2',minimum:90,margin:10} as const;
export const identityText=normalizeIdentityText;
export type IdentityResolution={status:'confirmed';candidate:IdentityCandidate;policy:string;
 support:'unique-name-or-alias'|'catalog-strong'|'catalog-medium'|'confirmed-id';localTrackIds:string[]}
 |{status:'pending';reason:'incomplete_comparison'|'ambiguous'|'no_supported_candidate'|'no-evidence'|'conflicting-evidence'|'same-song-rival'|'placeholder';policy:string};
export function compatibleIdentityCandidate(context:ArtistContext,candidate:IdentityCandidate,catalog:readonly IdentityLocalTrack[]):boolean {
 if(candidate.reference.kind!=='artist'||specialArtist(candidate.reference.id,candidate.name))return false;
 const names=new Set([context.name,...context.aliases].map(identityText).filter(Boolean));
 if([candidate.name,...candidate.aliases].some(name=>names.has(identityText(name))))return true;
 return candidate.discovery?.some(credit=>names.has(identityText(credit.creditedAs))&&catalog.some(local=>
  local.id===credit.localTrackId&&candidate.corroboration?.catalog?.matches.some(match=>
   match.localTrackId===local.id&&match.recordingId===credit.recordingId
   &&identityTitle(local.title).base===identityTitle(match.title,match.description??'').base)))??false;
}
export function resolveArtistIdentity(context:ArtistContext,candidates:readonly IdentityCandidate[],catalog:readonly IdentityLocalTrack[]=[]):IdentityResolution {
 const pending=(reason:Extract<IdentityResolution,{status:'pending'}>['reason']):IdentityResolution=>({status:'pending',reason,policy:artistIdentityPolicy});
 if(identityPlaceholder(context.name))return pending('placeholder');
 const confirmed=(candidate:IdentityCandidate,support:Extract<IdentityResolution,{status:'confirmed'}>['support'],localTrackIds:string[]=[]):IdentityResolution=>({status:'confirmed',candidate,support,localTrackIds,policy:artistIdentityPolicy});
 const known=context.confirmedIdentities.filter(i=>i.authority!=='automatic'&&i.identityRevision===context.identityRevision&&i.evidenceIds.length);
 const retained=candidates.find(c=>known.some(i=>i.reference.namespace===c.reference.namespace&&i.reference.id===c.reference.id));
 if(retained?.corroboration?.documents.length)return confirmed(retained,'confirmed-id');
 const names=new Set([context.name,...context.aliases].map(identityText).filter(Boolean));
 const compatible=candidates.filter(c=>compatibleIdentityCandidate(context,c,catalog));
 if(!compatible.length)return pending('no_supported_candidate');
 if(compatible.some(c=>!c.corroboration?.comparisonComplete||!c.corroboration.documents.length))return pending('incomplete_comparison');
 // No prefix may decide before all tracks and discovered rivals are compared.
 if(catalog.length&&compatible.some(c=>!c.corroboration?.catalog?.exhausted
  ||catalog.some(t=>!c.corroboration!.catalog!.checkedTrackIds.includes(t.id))))return pending('incomplete_comparison');
 const supports=new Map<IdentityCandidate,{ids:string[];level:number}>();
 let sameSongRival=false;
 for(const local of catalog){
  const base=identityTitle(local.title).base;if(!base)continue;
  const matches=compatible.flatMap(c=>{
   const levels=(c.corroboration?.catalog?.matches??[]).filter(m=>m.localTrackId===local.id
    &&identityTitle(m.title,m.description??'').base===base).map(m=>matchLevel(local,m));
   return levels.length?[{candidate:c,level:Math.max(...levels)}]:[];
  });
  // P1: same title in a rival blocks this track, even for a different version.
  if(matches.length>1){if(matches.some(m=>m.level>=2))sameSongRival=true;continue;}
  const match=matches[0];if(match&&match.level>=2){const value=supports.get(match.candidate)??{ids:[],level:0};
   value.ids.push(local.id);value.level=Math.max(value.level,match.level);supports.set(match.candidate,value);}
 }
 if(supports.size>1)return pending('conflicting-evidence');
 if(supports.size===1){const [candidate,support]=[...supports][0]!;
  return confirmed(candidate,support.level===3?'catalog-strong':'catalog-medium',[...new Set(support.ids)].sort());}
 if(sameSongRival)return pending('same-song-rival');
 const c=compatible[0]!;
 const strongName=names.has(identityText(c.name))||c.aliasDetails?.some(a=>a.type==='Artist name'&&names.has(identityText(a.name)));
 if(compatible.length===1&&strongName)return confirmed(c,'unique-name-or-alias');
 return pending(compatible.every(c=>c.corroboration?.catalog?.exhausted)?'no-evidence':'ambiguous');
}
