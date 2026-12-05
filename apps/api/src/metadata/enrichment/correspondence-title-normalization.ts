/** Search-only cleanup; never edits displayed titles or library tags. Version
 * qualifiers and arbitrary misspellings are deliberately preserved. */
export function cleanedCorrespondenceTitle(value:string,options:{artistNames?:readonly string[];trackNumber?:number|null;creditNames?:readonly string[]}={}){
 let title=value.normalize('NFKC').trim(),steps:string[]=[];
 const fold=(v:string)=>v.toLowerCase().replaceAll('ä','ae').replaceAll('ö','oe').replaceAll('ü','ue').replaceAll('ß','ss');
 const remove=(pattern:RegExp,replacement:string,step:string)=>{const next=title.replace(pattern,replacement);if(next!==title){steps.push(step);title=next;}};
 const prefix=title.match(/^\s*(\d{1,3})\s*[-.)]\s*/);
 if(prefix&&options.trackNumber!=null&&Number(prefix[1])===options.trackNumber)remove(/^\s*\d{1,3}\s*[-.)]\s*/,'','track-number');
 for(const artist of options.artistNames??[]){
  const escaped=artist.trim().replace(/[.*+?^${}()|[\]\\]/g,'\\$&');if(!escaped)continue;
  remove(new RegExp('^\\s*-?\\s*'+escaped+'\\s+[-–—]\\s+','iu'),'','artist-prefix');
 }
 remove(/\s*[\[(](?:bonus track|japan edition|reedision (?:19|20)\d{2})[\])]\s*/gi,' ','edition-note');
 const feat=title.match(/\s*[\[(](?:feat\.?|ft\.?|featuring)\s+([^\])]+)[\])]\s*$/i);
 if(feat&&creditedGuests(feat[1]!,options.creditNames??[]))remove(/\s*[\[(](?:feat\.?|ft\.?|featuring)\s+[^\])]+[\])]\s*$/i,'','credited-feature');
 const german=fold(title);if(german!==title.toLowerCase())steps.push('german-transliteration');
 return {title:german.trim(),steps};
}

/** Match complete credited names before separators: Earth, Wind & Fire is one
 * credit. Every remaining guest must match; punctuation is not itself evidence. */
export function creditedGuests(value:string,names:readonly string[]):boolean {
 const fold=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
 const credits=[...new Set(names.map(fold).filter(Boolean))].sort((a,b)=>b.length-a.length);
 const remaining=fold(value),memo=new Map<string,boolean>();
 function match(s:string):boolean {
  if(memo.has(s))return memo.get(s)!;
  memo.set(s,false);
  for(const name of credits){
   if(s===name){memo.set(s,true);return true;}
   if(!s.startsWith(name))continue;
   const rest=s.slice(name.length),separator=rest.match(/^(?:\s*[,;&]\s*|\s+(?:and|y|x)\s+)/i);
   if(separator&&rest.length>separator[0].length&&match(rest.slice(separator[0].length))){memo.set(s,true);return true;}
  }
  return false;
 }
 return remaining.length<=4096&&match(remaining);
}
