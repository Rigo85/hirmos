import {describe,it,expect} from 'vitest';
import type {ArtistContext,IdentityCandidate,IdentityLocalTrack} from '../src/metadata/enrichment/contracts.js';
import {resolveArtistIdentity} from '../src/metadata/enrichment/artist-identity-resolution.js';
import {retryDecision} from '../src/metadata/enrichment/enrichment-coordinator.js';
import {reviewChange,reviewFingerprint} from '../src/metadata/enrichment/review-reports.js';
import {MusicBrainzSqlIdentityProvider} from '../src/metadata/enrichment/musicbrainz-sql-provider.js';
import {readArtistEvidence} from '../src/metadata/enrichment/musicbrainz-sql-catalog.js';
const ctx:ArtistContext={sourceId:'11111111-1111-4111-8111-111111111111',requestedId:'a',preferredId:'a',memberIds:['a'],
 name:'Example',aliases:[],identityRevision:'x',catalogRevision:'1',selectionRevision:'v4',confirmedIdentities:[]};
const tracks:IdentityLocalTrack[]=Array.from({length:5},(_,i)=>({id:String(i),title:`Song ${i}`,album:'Album',durationMs:240000}));
function candidate(id:string,ids:number[],duration=240000):IdentityCandidate{return {reference:{namespace:'musicbrainz',kind:'artist',id},name:'Example',aliases:[],corroboration:{comparisonComplete:true,recordings:[],reciprocalReferences:[],documents:[{url:'https://example.invalid',sha256:'a'.repeat(64)}],catalog:{exhausted:true,checkedTrackIds:tracks.map(t=>t.id),matches:ids.map(i=>({localTrackId:String(i),recordingId:`r${i}`,title:tracks[i]!.title,description:null,durationMs:duration}))}}};}
function* permutations<T>(items:T[]):Generator<T[]>{if(!items.length){yield [];return;}for(let i=0;i<items.length;i++)for(const rest of permutations(items.filter((_,j)=>i!==j)))yield [items[i]!,...rest];}
describe('SQL identity P1 policy and change scheduling',()=>{
 it('all 120 track orders and reversed candidate order preserve the discriminating identity',()=>{
  const a=candidate('a',[0,1,2,3]),b=candidate('b',[2,3],100000);
  let n=0;for(const order of permutations(tracks)){n++;for(const cs of [[a,b],[b,a]])expect(resolveArtistIdentity(ctx,cs,order)).toMatchObject({status:'confirmed',candidate:{reference:{id:'a'}},localTrackIds:['0','1']});}expect(n).toBe(120);
 });
 it('a weak same-title rival blocks a single exact recording, without a unique-name escape',()=>{
  const a=candidate('a',[0]),b=candidate('b',[0],100000);b.name='Other';b.aliases=['Example'];
  b.corroboration!.catalog!.matches[0]!.title+=' (Live)';
  expect(resolveArtistIdentity(ctx,[a,b],[tracks[0]!])).toMatchObject({status:'pending',reason:'same-song-rival'});
 });
 it('a conflicting discriminator defeats any number of copies supporting another candidate',()=>{
  const a=candidate('a',[0,1,2,3]),b=candidate('b',[4]);
  for(const order of [tracks,[...tracks,...tracks,...tracks]])expect(resolveArtistIdentity(ctx,[a,b],order)).toMatchObject({status:'pending',reason:'conflicting-evidence'});
 });
 it('explicit name+song credits discover without a global alias; unrelated credits cannot',()=>{
  const a=candidate('a',[0]);a.name='Different Full Name';a.discovery=[{kind:'credit',creditedAs:'Example',localTrackId:'0',recordingId:'r0'}];
  expect(resolveArtistIdentity(ctx,[a],[tracks[0]!]).status).toBe('confirmed');
  a.discovery[0]={...a.discovery[0]!,recordingId:'unrelated'};expect(resolveArtistIdentity(ctx,[a],[tracks[0]!]).status).toBe('pending');
 });
 it('automatic previous decisions are reevaluated; manual confirmations remain authoritative',()=>{
  const a=candidate('a',[0]),b=candidate('b',[0]);
  const reference={reference:a.reference,identityRevision:ctx.identityRevision,evidenceIds:['review:1']};
  expect(resolveArtistIdentity({...ctx,confirmedIdentities:[{...reference,authority:'automatic'}]},[a,b],[tracks[0]!])).toMatchObject({status:'pending',reason:'same-song-rival'});
  expect(resolveArtistIdentity({...ctx,confirmedIdentities:[{...reference,authority:'manual'}]},[a,b],[tracks[0]!])).toMatchObject({status:'confirmed',support:'confirmed-id'});
 });
 it('healthy continuations do not exhaust failure retries; five actual failures do',()=>{
  const now=Date.now();expect(retryDecision([{capability:'identity',result:{status:'unresolved',reason:'incomplete',retryAt:now}}],300)).toMatchObject({code:'search_continuation'});
  expect(retryDecision([{capability:'identity',result:{status:'failed',reason:'temporary',retryAt:null}}],4)).toEqual({at:null,code:'provider_retry_exhausted'});
  const first=retryDecision([{capability:'identity',result:{status:'failed',reason:'temporary',retryAt:now+300000}}],0);expect(first.at).toBeGreaterThanOrEqual(now+300000);
 });
 it('SQL absence is technical and has no HTTP alternative',async()=>{
  const p=new MusicBrainzSqlIdentityProvider(null);
  expect(await p.observe({artist:ctx,identityCatalog:tracks,capabilities:['identity'],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+1000})).toMatchObject([{result:{status:'failed',reason:'configuration',diagnostic:'sql-not-ready'}}]);
 });
 it('a resource limit cannot publish a clipped candidate pool as complete',async()=>{
  const session={snapshot:{profile:'mb-sql-v1',generation:'test',schema:31,sequence:'1'},query:async()=>Array(500001).fill({id:1,name:'Example',alias:null})};
  await expect(readArtistEvidence(session,{artist:ctx,identityCatalog:tracks,capabilities:['identity'],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+1000})).rejects.toMatchObject({code:'limit'});
 });
 it('reports distinguish reopening/resolution and ignore order-only differences',()=>{
  const f=reviewFingerprint({a:[{id:'b'},{id:'a'}],b:1});expect(f).toBe(reviewFingerprint({b:1,a:[{id:'a'},{id:'b'}]}));
  expect(reviewChange({state:'data',fingerprint:f},'data',f)).toBe('unchanged');
  expect(reviewChange({state:'data',fingerprint:f},'resolved','new')).toBe('resolved');
  expect(reviewChange({state:'resolved',fingerprint:f},'technical','new')).toBe('reopened');
 });
});
