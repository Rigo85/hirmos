import {afterEach,describe,expect,it,vi} from 'vitest';
import {artistUnionKey,indexedArtistNames} from '../src/metadata/enrichment/artist-name-normalization.js';
import {normalizeIdentityText} from '../src/metadata/enrichment/identity-catalog-policy.js';
import {unionSuggestion} from '../src/metadata/enrichment/artist-unions.js';
import {RenewableWork} from '../src/metadata/enrichment/renewable-work.js';
import {MetadataProviderRegistry} from '../src/metadata/enrichment/provider-registry.js';
import {retryDecision} from '../src/metadata/enrichment/enrichment-coordinator.js';
describe('artist-only normalization and renewable SQL ownership',()=>{
 afterEach(()=>vi.useRealTimers());
 it('unions spaces, case and diacritics; preserves punctuation, articles and spelling',()=>{
  for(const [a,b] of [['DONNA SUMMER',' Donna  Summer '],['ΠΑΝΤΕΛΗΣ ΠΑΝΤΕΛΙΔΗΣ','Παντελής Παντελίδης'],['Beyoncé','BEYONCE']])
   expect(artistUnionKey(a!)).toBe(artistUnionKey(b!));
  for(const [a,b] of [['TEACH-IN','TEACH IN'],['The Shocking Blue','Shocking Blue'],['DSCHINGIS','DSCHINGHIS'],['AC/DC','AC DC'],['Йога','Иога'],['Ёлка','Елка'],['が','か'],['हिंदी','हिदी']])
   expect(artistUnionKey(a!)).not.toBe(artistUnionKey(b!));
 });
 it('indexed spellings cover both sigmas independently, including mixed case/credits',()=>{
  for(const raw of ['ΠΑΝΤΕΛΗΣ ΠΑΝΤΕΛΙΔΗΣ','Παντελής Παντελίδης','ΠΑΝΤΕΛΗΣ Παντελίδης','Παντελής ΠΑΝΤΕΛΙΔΗΣ']){
   const keys=indexedArtistNames([raw]).map(x=>x.normalize('NFD').replace(/\p{M}/gu,''));
   for(const key of ['παντελησ παντελιδησ','παντελης παντελιδης','παντελησ παντελιδης','παντελης παντελιδησ'])expect(keys).toContain(key);
   expect(normalizeIdentityText(raw)).toBe('παντελησ παντελιδησ');
  }
  expect(()=>indexedArtistNames(['Σ'.repeat(13)])).toThrow('limit');
 });
 it('punctuation, article and typo candidates are proposals, never union keys',()=>{
  expect(unionSuggestion('TEACH-IN','TEACH IN')).toBe('normalized_search_name');
  expect(unionSuggestion('THE SHOCKING BLUE','SHOCKING BLUE')).toBe('article');
  expect(unionSuggestion('DSCHINGIS','DSCHINGHIS')).toBe('spelling_hint');
  expect(unionSuggestion('Rex','Rene')).toBeNull();
 });
 it('renews beyond 45 seconds with progress; no overlapping renewal',async()=>{
  vi.useFakeTimers();let calls=0,active=0,max=0;
  const work=new RenewableWork(async()=>{calls++;active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,100));active--;});
  for(let i=0;i<12;i++){work.progress();await vi.advanceTimersByTimeAsync(10000);}
  expect(work.signal.aborted).toBe(false);expect(calls).toBeGreaterThan(10);expect(max).toBe(1);
  const done=work.finish();await vi.advanceTimersByTimeAsync(200);await done;
  const completed=calls;await vi.advanceTimersByTimeAsync(120000);expect(calls).toBe(completed);
 });
 it('loss of renewal aborts the provider and stops further renewals',async()=>{
  vi.useFakeTimers();const error=new Error('lease lost'),renew=vi.fn(async()=>{throw error;});
  const work=new RenewableWork(renew);await vi.advanceTimersByTimeAsync(10000);
  expect(work.signal.reason).toBe(error);await expect(work.finish()).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(120000);expect(renew).toHaveBeenCalledTimes(1);
 });
 it('inactivity and cancellation are separate from a total artist budget',async()=>{
  vi.useFakeTimers();const work=new RenewableWork(async()=>{});
  await vi.advanceTimersByTimeAsync(60000);expect(work.signal.aborted).toBe(true);await work.stop();
  const controller=new AbortController(),renew=vi.fn(async()=>{}),cancelled=new RenewableWork(renew,controller.signal);
  controller.abort();await vi.advanceTimersByTimeAsync(10000);expect(renew).not.toHaveBeenCalled();await cancelled.stop();
 });
 it('infinite deadlines are accepted only for explicitly local SQL providers',async()=>{
  const registry=new MetadataProviderRegistry(),observe=vi.fn(async()=>[{capability:'identity' as const,result:{status:'unresolved' as const,reason:'placeholder' as const}}]);
  registry.register({id:'local-test',execution:'local-sql',capabilities:['identity'],observe});
  registry.register({id:'http-test',capabilities:['identity'],observe});
  const request={artist:{sourceId:'s',requestedId:'a',preferredId:'a',memberIds:['a'],name:'Unknown',aliases:[],identityRevision:'1',catalogRevision:'1',selectionRevision:'1',confirmedIdentities:[]},
   capabilities:['identity' as const],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Infinity};
  await expect(registry.observe('local-test',request)).resolves.toHaveLength(1);
  await expect(registry.observe('http-test',request)).rejects.toThrow('Invalid enrichment request');
 });
 it('waiting for a snapshot-consistent identity never consumes provider retries',()=>{
  expect(retryDecision([{capability:'genres',result:{status:'unresolved',reason:'identity_pending'}}],100)).toEqual({at:null,code:null});
 });
});
