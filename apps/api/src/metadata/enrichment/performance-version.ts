export function versionHints(value:string):string[] {
 const v=value.normalize('NFKC').toLowerCase().replace(/[‐‑‒–—]/g,'-')
  .replace(/\bnot live\b/g,'').replace(/\b(?:original(?: studio)?|studio) mix\b/g,'');
 const hints:string[]=[];
 for(const [hint,pattern] of [
  ['live',/\blive\b/],['demo',/\bdemos?\b/],['re-recording',/\bre-?record(?:ing|ed)\b/],
  ['instrumental',/\binstrumental\b/],['karaoke',/\bkaraoke\b/],['acoustic',/\bacoustic\b/],
  ['remix',/\bre-?mix(?:ed)?\b/],['radio edit',/\bradio edit\b/],['single edit',/\bsingle edit\b/],
 ] as const)if(pattern.test(v))hints.push(hint);
 if(!hints.includes('remix')&&/\b(?:mix|mixed)\b/.test(v))hints.push('mix');
 if(!hints.some(h=>h.endsWith('edit'))&&/\bedit(?:ed)?\b/.test(v))hints.push('edit');
 const take=v.match(/\btake\s*(\d+)\b/);if(take)hints.push('take '+take[1]);
 const language=v.match(/\b(english|spanish|french|german|italian|portuguese|russian|greek|japanese|korean|chinese|dutch|swedish|norwegian|danish|finnish|polish|czech|hungarian|turkish|arabic|hebrew)(?:[- ]language)?\s+(?:version|vocals)\b/);
 if(language)hints.push(language[1]+' version');
 return hints;
}
export function titleAnnotations(title:string):string[]{
 const values=[...title.matchAll(/[([]([^\])]+)[)\]]/g)].map(m=>m[1]!);
 const suffix=title.match(/\s+[-–—]\s+(.+)$/)?.[1];if(suffix)values.push(suffix);
 return values;
}
