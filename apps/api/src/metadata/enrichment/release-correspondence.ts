/** Candidate evidence from a complete release sequence. This does not publish or
 * approve identities. The caller must retain the release evidence and review it.
 */
export interface ReleaseTrackEvidence {id:string;title:string;durationMs:number;artistConfirmed:boolean;version?:string}
export interface LocalReleaseTrack {id:string;title:string;durationMs:number;artistConfirmed:boolean}
export function correspondenceTitle(value:string){
  const normalized=value.normalize('NFKC').toLowerCase().replace(/[‘’ʼ]/g,"'");
  const qualifiers:string[]=[];
  const base=normalized.replace(/\(([^()]*)\)|\[([^\[\]]*)\]/g,(original,a:string|undefined,b:string|undefined)=>{
    const part=a??b??'';
    if(/\b(live|remaster(?:ed)?|album version|full band|acoustic|remix|mix|acapella|a cappella|instrumental|demo|edit|version|take|outtake)\b/.test(part)){
      qualifiers.push(part);return '';
    }return original;
  }).replace(/\s+-\s+(?:(?:19|20)\d{2}\s+)?remaster(?:ed)?(?:\s+(?:19|20)\d{2})?$/,'');
  const detail=qualifiers.join(' ').replace(/(?:(?:19|20)\d{2}\s+)?remaster(?:ed)?(?:\s+(?:19|20)\d{2})?/g,'');
  return {base:base.normalize('NFKD').replace(/\p{M}/gu,'').replace(/[^\p{L}\p{N}]/gu,''),detail};
}
function versions(detail:string):string[]{return [
  [/\blive\b/,'live'],[/\b(?:remix|mix)\b/,'mix'],[/\bacoustic\b/,'acoustic'],[/\b(?:acapella|a cappella)\b/,'acapella'],
  [/\bfull band\b/,'full-band'],[/\binstrumental\b/,'instrumental'],[/\bdemo\b/,'demo'],[/\bedit\b/,'edit'],
  [/\b(?:alternate|alternative|outtake|take\s*\d+)\b/,'alternate'],[/\b12\s*["″]/,'extended'],
].flatMap(([pattern,label])=>(pattern as RegExp).test(detail)?[label as string]:[]);}
export function corroboratingTitle(local:string,external:string,externalVersion=''):boolean {
 const l=correspondenceTitle(local),r=correspondenceTitle(external);
 if(l.base!==r.base)return false;
 const remote=`${r.detail} ${externalVersion.toLowerCase()}`;
 if(JSON.stringify(versions(l.detail))!==JSON.stringify(versions(remote)))return false;
 const years=(s:string):string[]=>s.match(/\b(?:19|20)\d{2}\b/g)??[];
 const ly=years(l.detail),ry=years(remote);
 return !ly.length||!ry.length||ly.some(y=>ry.includes(y));
}
export function assessReleaseSequence(local:readonly LocalReleaseTrack[],external:readonly ReleaseTrackEvidence[]){
 if(!local.length||local.length>500||external.length>500)throw Error('Invalid release sequence size');
 if(new Set(local.map(t=>t.id)).size!==local.length)throw Error('Duplicate local release track');
 const complete=local.length===external.length;
 const pairs=local.map((l,i)=>{
  const r=external[i],title=!!r&&corroboratingTitle(l.title,r.title,r.version),
    duration=!!r&&l.durationMs>0&&r.durationMs>0&&Math.abs(l.durationMs-r.durationMs)<=Math.min(4000,Math.max(2000,l.durationMs*.01)),
    credit=l.artistConfirmed&&!!r?.artistConfirmed;
  return {localId:l.id,recordingId:r?.id??null,title,duration,credit,deltaMs:r?Math.abs(l.durationMs-r.durationMs):null};
 });
 // No album-wide veto from a typo or a bonus track. A strong, ordered majority
 // establishes candidate release alignment; each published correspondence still
 // needs its own title/version, duration and artist checks and explicit review.
 const anchors=pairs.filter(p=>p.title&&p.duration&&p.credit).length;
 const aligned=complete&&anchors>=Math.max(Math.min(3,local.length),Math.ceil(local.length*.75));
 return {complete,aligned,anchors,pairs:pairs.map(p=>({...p,supported:aligned&&p.title&&p.duration&&p.credit}))};
}
