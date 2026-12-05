import {MusicBrainzSqlError} from './musicbrainz-sql-session.js';

/** ADR 0041: deliberately narrower than search normalization. Keep punctuation,
 * articles and spelling. This key is NOT authority for an external identity. */
export const artistUnionKey=(name:string)=>name.normalize('NFD').replace(/([\p{Script=Latin}\p{Script=Greek}])[\u0300-\u036f]+/gu,'$1')
 .toLowerCase().replace(/ς/g,'σ').replace(/\s+/gu,' ').trim();

/** The existing SQL index preserves sigma variants after lower(). Generate all
 * indexed spellings (also mixed case), then adjudicate with the JS search key.
 * No remote DDL/full table scan, and never a silently truncated candidate pool. */
export function indexedArtistNames(names:readonly string[]):string[]{
 const result=new Set<string>();
 for(const name of names){
  let variants=[''];
  for(const char of name.toLowerCase()){
   if(char==='ς'||char==='σ')variants=variants.flatMap(v=>[v+'ς',v+'σ']);
   else variants=variants.map(v=>v+char);
   if(variants.length>4096)throw new MusicBrainzSqlError('limit');
  }
  for(const variant of variants)result.add(variant);
 }
 return [...result].sort();
}
