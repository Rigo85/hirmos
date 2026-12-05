import {describe,it,expect} from 'vitest';
import type {ArtistContext,IdentityCandidate,IdentityLocalTrack,IdentityCatalogMatch,EnrichmentRequest} from '../src/metadata/enrichment/contracts.js';
import {resolveArtistIdentity} from '../src/metadata/enrichment/artist-identity-resolution.js';
import {identityTitle,matchLevel} from '../src/metadata/enrichment/identity-catalog-policy.js';
import {IdentityCatalogSearch,IdentitySearchBudget,IdentitySearchLimit} from '../src/metadata/enrichment/identity-catalog-search.js';
import {MusicBrainzIdentityProvider} from '../src/metadata/enrichment/musicbrainz-identity-provider.js';
import {validateObservation} from '../src/metadata/enrichment/evidence-validation.js';
import type {ArtistSearchProgress,ArtistSearchCheckpoint} from '../src/metadata/enrichment/artist-search-progress.js';
const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222';
const context:ArtistContext={sourceId:a,requestedId:'local',preferredId:'local',memberIds:['local'],name:'Example',aliases:[],identityRevision:'a'.repeat(64),catalogRevision:'1',selectionRevision:'test',confirmedIdentities:[]};
const track:IdentityLocalTrack={id:'t',title:'Distinct Song',album:'Compilation vol.01',albumArtist:'Various Artists',albumTrackCount:12,durationMs:240000,trackNumber:3,discNumber:1,releaseYear:1980};
const match:IdentityCatalogMatch={localTrackId:'t',recordingId:a,title:'Distinct Song',description:null,durationMs:240000};
const edition={id:a,title:'Compilation, Volume 1',date:'2005',position:3,medium:1,mediumCount:1,trackCount:12,artistNames:['Various Artists']};
function c(id=a,matches:IdentityCatalogMatch[]=[],checked=['t']):IdentityCandidate{return {reference:{namespace:'musicbrainz',kind:'artist',id},name:'Example',aliases:[],corroboration:{comparisonComplete:true,recordings:[],documents:[{url:'https://musicbrainz.org',sha256:'a'.repeat(64)}],reciprocalReferences:[],catalog:{checkedTrackIds:checked,matches,exhausted:true}}};}
const request=():EnrichmentRequest=>({artist:structuredClone(context),identityCatalog:[track],capabilities:['identity'],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+45000});
const credits=(id:string)=>[{artist:{id,name:'Example'}}];
describe('catalog-backed artist identity, without track-count thresholds',()=>{
 it('one discriminating track confirms; ranking order cannot change the answer',()=>{
  const correct=c(a,[match]),wrong=c(b);
  for(const candidates of [[correct,wrong],[wrong,correct]])expect(resolveArtistIdentity(context,candidates,[track])).toMatchObject({status:'confirmed',support:'catalog-medium',candidate:{reference:{id:a}},localTrackIds:['t']});
 });
 it('does not assign zero evidence to an unchecked rival or incomplete artist search',()=>{
  expect(resolveArtistIdentity(context,[c(a,[match]),c(b,[],[])],[track]).status).toBe('pending');
  const wrong=c(b);wrong.corroboration!.comparisonComplete=false;
  expect(resolveArtistIdentity(context,[c(a,[match]),wrong],[track])).toMatchObject({status:'pending',reason:'incomplete_comparison'});
 });
 it('same-title rivals terminate for review regardless of edition strength',()=>{
  const proof={...match,release:edition};
  expect(resolveArtistIdentity(context,[c(a,[proof]),c(b,[proof])],[track])).toMatchObject({status:'pending',reason:'same-song-rival'});
 });
 it('does not suppress evidence for another identity on another track',()=>{
  const t2={...track,id:'t2',title:'Another Song'};
  expect(resolveArtistIdentity(context,[c(a,[{...match,release:edition}],['t','t2']),c(b,[{...match,localTrackId:'t2',title:t2.title}],['t','t2'])],[track,t2])).toMatchObject({status:'pending',reason:'conflicting-evidence'});
 });
 it('missing qualifiers are unknown, not studio: an edition can corroborate them',()=>{
  expect(matchLevel({...track,title:'Distinct Song (Extended)'},match)).toBe(1);
  expect(matchLevel({...track,title:'Distinct Song (Extended)'},{...match,release:edition})).toBe(3);
  expect(matchLevel({...track,title:'Distinct Song (Live)'},{...match,description:'studio instrumental',release:edition})).toBe(1);
 });
 it('finds live evidence in disambiguation and compares exact base titles after search',()=>{
  expect(matchLevel({...track,title:'Everything (Live)'},{...match,title:'Everything',description:'live, 1996-03-31: a venue'})).toBe(2);
  expect(matchLevel({...track,title:'Everything'},{...match,title:'Uptight (Everything Is Alright)'})).toBe(0);
 });
 it('generic album/title coincidences without context cannot be promoted',()=>{
  expect(matchLevel({...track,title:'Tonight',album:'Greatest Hits',trackNumber:null,albumTrackCount:null,albumArtist:null},{...match,title:'Tonight',release:{...edition,title:'Greatest Hits'}})).toBe(1);
 });
 it('duration mismatch cannot supply duration evidence, but independent edition context can identify the artist',()=>{
  expect(matchLevel({...track,albumTrackCount:null},{...match,durationMs:90000,release:edition})).toBe(1);
  expect(matchLevel(track,{...match,durationMs:90000,release:edition})).toBe(3);
  expect(matchLevel({...track,durationMs:null},{...match,release:edition})).toBe(3);
 });
 it('keeps unknown aliases and search hints out of unique-name confirmation',()=>{
  for(const type of [null,'Search hint','Legal name']){
   const x=c();x.name='Other Name';x.aliases=['Example'];x.aliasDetails=[{name:'Example',type,locale:null,primary:null}];
   expect(resolveArtistIdentity(context,[x]).status).toBe('pending');
   x.aliasDetails[0]={...x.aliasDetails[0]!,type:'Artist name'};expect(resolveArtistIdentity(context,[x]).status).toBe('confirmed');
  }
 });
 it('placeholders never initiate HTTP; Other is not a blanket artist exclusion',async()=>{
  let calls=0;const r=request();r.artist.name='[Unknown Artist]';
  expect((await new MusicBrainzIdentityProvider(async()=>{calls++;throw Error();}).observe(r))[0]?.result).toMatchObject({status:'unresolved',reason:'placeholder'});expect(calls).toBe(0);
  const x=c();x.attributes={type:'Other',description:'An actual project',country:null,begin:null,end:null};expect(resolveArtistIdentity(context,[x]).status).toBe('confirmed');
 });
 it('normalization preserves meaningful song text and version labels',()=>{
  expect(identityTitle('One Way Ticket (F. F. Wizard instrumental)')).toEqual({base:'one way ticket',versions:['instrumental']});
  expect(identityTitle('Song (Olive)').base).toBe('song olive');
  expect(identityTitle('Uptight (Everything Is Alright)').base).toBe('uptight everything is alright');
 });
});
describe('resumable complete catalog comparisons',()=>{
 it('checks every recording page before accepting or excluding a rival',async()=>{
  const candidates=[c(),c(b)],r=request();r.identityCatalog=[{...track,album:'[Unknown Album]'}];
  const offsets:number[]=[];
  const search=new IdentityCatalogSearch(async url=>{const offset=Number(url.searchParams.get('offset'));offsets.push(offset);
   return {count:101,offset,recordings:offset===0?Array.from({length:100},(_,i)=>({id:`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`,title:track.title,length:240000,'artist-credit':credits(a)})):[{id:b,title:track.title,length:240000,'artist-credit':credits(b)}]};
  });
  await search.track(r.identityCatalog![0]!,candidates,r);expect(offsets).toEqual([0,100]);
  expect(resolveArtistIdentity(context,candidates,r.identityCatalog).status).toBe('pending');
 });
 it('recovers recording-page overlaps before using the missing rival as zero',async()=>{
  const candidates=[c(),c(b)];for(const candidate of candidates)delete candidate.corroboration!.catalog;
  const local={...track,album:'[Unknown Album]'},r=request(),offsets:number[]=[];
  const search=new IdentityCatalogSearch(async url=>{
   const offset=Number(url.searchParams.get('offset'));offsets.push(offset);
   const start=offset===100?99:offset;
   return {count:201,offset,recordings:Array.from({length:Math.min(100,201-offset)},(_,i)=>({
    id:`00000000-0000-4000-8000-${String(start+i).padStart(12,'0')}`,title:track.title,length:240000,
    'artist-credit':credits(start+i===199?b:a)}))};
  });
  await search.track(local,candidates,r);expect(offsets).toEqual([0,100,200,80,160]);
  expect(resolveArtistIdentity(context,candidates,[local]).status).toBe('pending');
  expect(candidates[1]!.corroboration!.catalog!.matches).toHaveLength(1);
 });
 it('keeps unrecoverable overlapping recording results incomplete and bounded',async()=>{
  const candidates=[c(),c(b)];for(const candidate of candidates)delete candidate.corroboration!.catalog;
  const cache=new Map<string,unknown>(),progress:ArtistSearchProgress={load:async()=>null,save:async()=>{},cached:async k=>cache.get(k)??null,cache:async(k,v)=>{cache.set(k,v);}};
  const get=async(url:URL)=>{const offset=Number(url.searchParams.get('offset'));
   return {count:200,offset,recordings:Array.from({length:Math.min(100,200-offset)},(_,i)=>({
    id:`00000000-0000-4000-8000-${String((offset+i)%199).padStart(12,'0')}`,title:'Different song',length:240000,'artist-credit':credits(a)}))};};
  await expect(new IdentityCatalogSearch(get,progress).track({...track,album:'[Unknown Album]'},candidates,request())).rejects.toBeInstanceOf(IdentitySearchLimit);
  expect(candidates[0]!.corroboration!.catalog).toBeUndefined();
 });
 it('resumes after an eight-request budget with shared cached pages and no partial negatives',async()=>{
  const cache=new Map<string,unknown>(),progress:ArtistSearchProgress={load:async()=>null,save:async()=>{},cached:async k=>cache.get(k)??null,cache:async(k,v)=>{cache.set(k,v);}};
  const candidates=[c(),c(b)];for(const candidate of candidates)delete candidate.corroboration!.catalog;
  const r=request(),local={...track,album:'[Unknown Album]'};const offsets:number[]=[];
  const get=async(url:URL)=>{const offset=Number(url.searchParams.get('offset'));offsets.push(offset);
   const prefix=url.searchParams.get('query')?.match(/rid:([0-9a-f]+)\*$/)?.[1],count=prefix?(prefix==='f'?61:56):901;
   return {count,offset,recordings:Array.from({length:Math.min(100,count)},(_,i)=>({id:`${prefix??'0'}0000000-0000-4000-8000-${String(i).padStart(12,'0')}`,title:'Different song',length:240000,'artist-credit':credits(a)}))};};
  await expect(new IdentityCatalogSearch(get,progress).track(local,candidates,r)).rejects.toBeInstanceOf(IdentitySearchBudget);
  expect(candidates[0]!.corroboration!.catalog).toBeUndefined();
  await expect(new IdentityCatalogSearch(get,progress).track(local,candidates,r)).rejects.toBeInstanceOf(IdentitySearchBudget);
  expect(candidates[0]!.corroboration!.catalog).toBeUndefined();
  await new IdentityCatalogSearch(get,progress).track(local,candidates,r);expect(offsets).toHaveLength(17);expect(offsets.every(n=>n===0)).toBe(true);
  expect(candidates.every(c=>c.corroboration!.catalog!.checkedTrackIds.includes('t'))).toBe(true);
 });
 it('uses individual track credits on a compilation and validates the resulting observation',async()=>{
  let checkpoint:ArtistSearchCheckpoint|null=null;
  const progress:ArtistSearchProgress={load:async()=>checkpoint,save:async(_s,_a,_k,state,rev)=>{checkpoint={revision:String(Number(rev??0)+1),state:structuredClone(state)};}};
  const fetcher:typeof fetch=async target=>{
   const url=new URL(String(target));
   if(url.pathname==='/ws/2/artist/')return Response.json({count:2,offset:0,artists:[{id:b,name:'Example',score:100},{id:a,name:'Example',score:80}]});
   if(url.pathname==='/ws/2/release/')return Response.json({count:1,offset:0,releases:[{id:a,title:edition.title}]});
   if(url.pathname===`/ws/2/release/${a}`)return Response.json({id:a,title:edition.title,'artist-credit':[{artist:{id:b,name:'Various Artists'}}],media:[{position:1,'track-count':1,tracks:[{id:a,title:track.title,position:3,length:240000,'artist-credit':credits(a),recording:{id:a,title:track.title}}]}]});
   if(url.pathname==='/ws/2/recording/')return Response.json({count:0,offset:0,recordings:[]});
   if(url.pathname===`/ws/2/artist/${a}`)return Response.json({id:a,name:'Example',relations:[]});
   throw Error('unexpected path');
  };
  const [o]=await new MusicBrainzIdentityProvider(fetcher,undefined,{fetch:(f,i,o)=>f(i,o)},progress).observe(request());
  validateObservation(o!,'musicbrainz-identity');
  if(o?.capability!=='identity'||o.result.status!=='found')throw Error('missing evidence');
  expect(resolveArtistIdentity(context,o.result.value,[track])).toMatchObject({status:'confirmed',support:'catalog-strong',candidate:{reference:{id:a}}});
  expect((checkpoint as ArtistSearchCheckpoint|null)?.state.reason).toBe('catalog-strong');
 });
});
