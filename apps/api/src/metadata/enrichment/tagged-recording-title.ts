import {cleanedCorrespondenceTitle,creditedGuests} from './correspondence-title-normalization.js';

// These rules only corroborate explicit recording tags. They never expand the
// artist-wide search or Populares, and never discard arbitrary parentheses.
const months=['january','february','march','april','may','june','july','august','september','october','november','december'];
const monthPattern=months.join('|');
const datesPattern=new RegExp(`\\b(${monthPattern})\\s+(?:(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+)?(?:((?:19|20)\\d{2})|['’](\\d{2}))\\b|\\b((?:19|20)\\d{2})-(\\d{2})-(\\d{2})\\b`,'gi');
interface EventDate {year:number;short:boolean;month:number;day:number|null}
function dates(value:string):EventDate[]{
 return [...value.matchAll(datesPattern)].map(m=>m[5]?{year:Number(m[5]),short:false,month:Number(m[6]),day:Number(m[7])}:
  {year:Number(m[3]??m[4]),short:!!m[4],month:months.indexOf(m[1]!.toLowerCase())+1,day:m[2]?Number(m[2]):null});
}
export function taggedVersion(value:string):string {
 return value.replace(/\boriginal stereo studio mix\b/gi,'studio');
}
export function taggedTitle(value:string,options:Parameters<typeof cleanedCorrespondenceTitle>[1]={}){
 const cleaned=cleanedCorrespondenceTitle(value,options);
 let contextChanged=false;
 const title=taggedVersion(cleaned.title).replace(/[‐‑‒–—]/g,'-').replace(/\(([^()]*)\)|\[([^\[\]]*)\]/g,(original,a:string|undefined,b:string|undefined)=>{
  const part=(a??b??'').trim();
  const credit=/^(?:with|performed by)\s+(.+)$/i.exec(part);
  if(credit&&creditedGuests(credit[1]!,options.creditNames??[]))return '';
  if(!dates(part).length)return original;
  const rest=part.replace(datesPattern,'').replace(/^[\s,;-]+|[\s,;-]+$/g,'').trim();
  // A numbered BBC session or date is context, not the song name. Preserve
  // places, programme names, parts, fast/slow and all other unknown qualifiers.
  if(/^(?:(?:bbc\s+)?session(?:\s+\d+)?[\s,;-]*)?(?:with dj chatter)?$/i.test(rest)){
   contextChanged=true;return '';
  }
  if(/^(?:long[- ]lost\s+)?retake$/i.test(rest)){contextChanged=true;return `(${rest})`;}
  return original;
 }).trim();
 return {title,contextChanged,dates:dates(value)};
}
export function compatibleTaggedDates(local:ReturnType<typeof taggedTitle>,remote:ReturnType<typeof taggedTitle>,version:string):boolean {
 const left=local.dates,right=[...remote.dates,...dates(version)];
 if(!left.length)return true;
 if(!right.length)return !local.contextChanged;
 const compatible=(a:EventDate,b:EventDate)=>(a.short||b.short?a.year%100===b.year%100:a.year===b.year)
  &&a.month===b.month&&(a.day===null||b.day===null||a.day===b.day);
 return left.every(a=>right.some(b=>compatible(a,b)))&&right.every(b=>left.some(a=>compatible(a,b)));
}
