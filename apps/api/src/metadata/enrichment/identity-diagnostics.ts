import type {IdentityCandidate,IdentityLocalTrack} from './contracts.js';
import {identityTitle} from './identity-catalog-policy.js';
type Hint=NonNullable<IdentityCandidate['diagnosticSuggestions']>[number];
const words=(title:string)=>[...new Set(identityTitle(title).base.split(/\s+/).filter(w=>w.length>=3))].slice(0,100);
const order=(a:{artist:number;hint:Hint},b:{artist:number;hint:Hint})=>b.hint.sharedWords.length-a.hint.sharedWords.length
 ||JSON.stringify([a.artist,a.hint.localTrackId,a.hint.recordingId,a.hint.title]).localeCompare(JSON.stringify([b.artist,b.hint.localTrackId,b.hint.recordingId,b.hint.title]),'en');

/** Bounded top hints from ALREADY discovered candidates. Exact common words,
 * not fuzzy discovery. This module has no route into corroboration or support. */
export class IdentityDiagnostics {
 private readonly index=new Map<string,IdentityLocalTrack[]>();
 private hints:{artist:number;hint:Hint}[]=[];
 constructor(catalog:readonly IdentityLocalTrack[]){for(const t of catalog)for(const w of words(t.title))this.index.set(w,[...(this.index.get(w)??[]),t]);}
 consider(artist:number,recording:{recordingId:string;title:string;description:string|null;durationMs:number|null}){
  const tokens=words(recording.title),locals=new Map<string,{track:IdentityLocalTrack;shared:string[]}>();
  for(const w of tokens)for(const t of this.index.get(w)??[]){const item=locals.get(t.id)??{track:t,shared:[]};item.shared.push(w);locals.set(t.id,item);}
  for(const {track,shared} of locals.values()){
   if(shared.length<2||identityTitle(track.title).base===identityTitle(recording.title,recording.description??'').base)continue;
   const item={artist,hint:{localTrackId:track.id,...recording,description:recording.description?.trim()||null,sharedWords:shared.sort()}};
   this.hints.push(item);this.hints.sort(order);
   const keys=new Set<string>(),perLocal=new Map<string,number>(),perArtist=new Map<number,number>();
   this.hints=this.hints.filter(h=>{const key=`${h.artist}:${h.hint.localTrackId}:${h.hint.recordingId}`,local=`${h.artist}:${h.hint.localTrackId}`;
    if(keys.has(key)||(perLocal.get(local)??0)>=3||(perArtist.get(h.artist)??0)>=20)return false;
    keys.add(key);perLocal.set(local,(perLocal.get(local)??0)+1);perArtist.set(h.artist,(perArtist.get(h.artist)??0)+1);return true;
   }).slice(0,100);
  }
 }
 forArtist(artist:number):Hint[]{return this.hints.filter(h=>h.artist===artist).map(h=>h.hint);}
}
