import {describe,it,expect,vi} from 'vitest';
import {wikidataViaDiscogs} from '../src/metadata/enrichment/wikidata-discogs-link.js';
import {MusicBrainzLinksProvider} from '../src/metadata/enrichment/musicbrainz-links-provider.js';
import type {EnrichmentRequest} from '../src/metadata/enrichment/contracts.js';
const id='11111111-1111-4111-8111-111111111111',discogs='123456',qid='Q123';
const artist={id,names:['Example']};
const claim=(value:string,rank='normal')=>({rank,mainsnak:{snaktype:'value',datavalue:{value}}});
const entity=()=>({entities:{Q123:{id:qid,type:'item',labels:{en:{value:'Example'}},sitelinks:{},claims:{P1953:[claim(discogs)],P434:[] as ReturnType<typeof claim>[],P18:[claim('Portrait.jpg')]}}}});
const found={query:{searchinfo:{totalhits:1},search:[{title:qid}]}};
describe('SQL external-identifier correspondence to Wikidata',()=>{
 it('discovers only by exact Discogs ID, validates the entity and retains the chain',async()=>{
  const get=vi.fn(async(url:string)=>url.includes('/w/api.php')?found:entity());
  const result=await wikidataViaDiscogs(discogs,artist,get);
  expect(result).toMatchObject({id:qid,reason:`discogs-reciprocal:${discogs}`});
  expect(new URL(get.mock.calls[0]![0]).searchParams.get('srsearch')).toBe(`haswbstatement:P1953=${discogs}`);
 });
 it.each(['different-discogs','deprecated-discogs','unknown-discogs','conflicting-mbid','different-label'])('rejects %s rather than accepting a photograph',async kind=>{
  const body=entity(),e=body.entities.Q123;
  if(kind==='different-discogs')e.claims.P1953=[claim('987')];
  if(kind==='deprecated-discogs')e.claims.P1953=[claim(discogs,'deprecated')];
  if(kind==='unknown-discogs')e.claims.P1953[0]!.mainsnak.snaktype='somevalue';
  if(kind==='conflicting-mbid')e.claims.P434=[claim('22222222-2222-4222-8222-222222222222')];
  if(kind==='different-label')e.labels.en.value='Other Example';
  expect(await wikidataViaDiscogs(discogs,artist,async url=>url.includes('/w/api.php')?found:body)).toMatchObject({reason:'ambiguous',id:''});
 });
 it('does not choose the first of multiple matches or a partial response',async()=>{
  for(const body of [{query:{searchinfo:{totalhits:2},search:[{title:qid},{title:'Q124'}]}},{...found,continue:{sroffset:1}}]){
   const get=vi.fn(async()=>body);expect(await wikidataViaDiscogs(discogs,artist,get)).toMatchObject({reason:'ambiguous'});expect(get).toHaveBeenCalledTimes(1);
  }
  expect(await wikidataViaDiscogs(discogs,artist,async()=>({query:{searchinfo:{totalhits:0},search:[]}}))).toBeNull();
  await expect(wikidataViaDiscogs(discogs,artist,async()=>({error:{code:'badsearch'}}))).rejects.toThrow();
 });
 it('uses the ordinary image pipeline once for both fields; missing English text stays empty',async()=>{
  const request:EnrichmentRequest={artist:{sourceId:'22222222-2222-4222-8222-222222222222',requestedId:'a',preferredId:'a',memberIds:['a'],name:'Example',aliases:[],identityRevision:'1',catalogRevision:'1',selectionRevision:'1',confirmedIdentities:[{reference:{namespace:'musicbrainz',kind:'artist',id},identityRevision:'1',evidenceIds:['review']}]},capabilities:['biography','image'],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+4000};
  const net=vi.fn<typeof fetch>(async input=>{
   const url=new URL(String(input));
   return Response.json(url.hostname==='commons.wikimedia.org'?{query:{pages:[{title:'File:Portrait.jpg',imageinfo:[{url:'https://upload.wikimedia.org/wikipedia/commons/a/ab/Portrait.jpg',mime:'image/jpeg',width:500,height:500,size:50000}]}]}}:url.pathname==='/w/api.php'?found:entity());
  });
  const provider=new MusicBrainzLinksProvider(net,undefined,async()=>({generation:'snapshot',links:[{type:'discogs',ended:false,url:{resource:`https://www.discogs.com/artist/${discogs}`}}]}));
  expect(await provider.observe(request)).toMatchObject([{capability:'biography',result:{status:'empty'}},{capability:'image',result:{status:'found',provenance:{origin:{evidence:expect.arrayContaining([`identity-link:discogs-reciprocal:${discogs}`])}}}}]);
  expect(net).toHaveBeenCalledTimes(3);
 });
});
