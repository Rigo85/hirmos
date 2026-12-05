import {describe,it,expect,vi} from 'vitest';
import {MusicBrainzLinksProvider} from '../src/metadata/enrichment/musicbrainz-links-provider.js';
import type {EnrichmentRequest} from '../src/metadata/enrichment/contracts.js';
import {validateObservation} from '../src/metadata/enrichment/evidence-validation.js';
const id='11111111-1111-4111-8111-111111111111';
const request=():EnrichmentRequest=>({artist:{sourceId:'22222222-2222-4222-8222-222222222222',requestedId:'artist',preferredId:'artist',memberIds:['artist'],name:'Example',aliases:[],identityRevision:'1',catalogRevision:'1',selectionRevision:'1',confirmedIdentities:[{reference:{namespace:'musicbrainz',kind:'artist',id},identityRevision:'1',evidenceIds:['review']}]},capabilities:['image'],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+4000});
const links=[{type:'image',ended:false,url:{resource:'https://commons.wikimedia.org/wiki/File:Missing.jpg'}},{type:'wikidata',ended:false,url:{resource:'https://www.wikidata.org/wiki/Q123'}}];
const entity=(artistId=id)=>({entities:{Q123:{id:'Q123',type:'item',sitelinks:{},claims:{P434:[{rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:artistId}}}],P18:[{rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:'Available.jpg'}}}]}}}});
const image={query:{pages:[{title:'File:Available.jpg',imageinfo:[{url:'https://upload.wikimedia.org/wikipedia/commons/a/ab/Available.jpg',mime:'image/jpeg',width:800,height:600,size:100000}]}]}};
describe('confirmed alternate image after a missing direct Commons file',()=>{
 it('continues through the reciprocal Wikidata identity and retains provenance',async()=>{
  const net=vi.fn<typeof fetch>(async input=>{const u=new URL(String(input));return Response.json(u.hostname==='www.wikidata.org'?entity():u.searchParams.get('titles')==='File:Missing.jpg'?{query:{pages:[{title:'File:Missing.jpg',missing:true}]}}:image);});
  const result=await new MusicBrainzLinksProvider(net,undefined,async()=>({generation:'snapshot',links})).observe(request());
  expect(result).toMatchObject([{result:{status:'found',value:{locator:{url:'https://upload.wikimedia.org/wikipedia/commons/a/ab/Available.jpg'}},provenance:{provider:'musicbrainz-links'}}}]);
  validateObservation(result[0]!,'musicbrainz-links');expect(net).toHaveBeenCalledTimes(3);
 });
 it('does not accept another identity just because its photograph exists',async()=>{
  const net:typeof fetch=async input=>Response.json(String(input).includes('wikidata.org')?entity('33333333-3333-4333-8333-333333333333'):{query:{pages:[{title:'File:Missing.jpg',missing:true}]}});
  expect(await new MusicBrainzLinksProvider(net,undefined,async()=>({generation:'snapshot',links})).observe(request())).toMatchObject([{result:{status:'unresolved',reason:'ambiguous'}}]);
 });
 it('preserves incomplete status without a verified alternate and does not hide upstream failures',async()=>{
  const net=vi.fn<typeof fetch>(async()=>Response.json({query:{pages:[{title:'File:Missing.jpg',missing:true}]}}));
  expect(await new MusicBrainzLinksProvider(net,undefined,async()=>({generation:'snapshot',links:links.slice(0,1)})).observe(request())).toMatchObject([{result:{status:'unresolved',reason:'incomplete'}}]);
  const denied=vi.fn<typeof fetch>(async()=>new Response(null,{status:403}));
  expect(await new MusicBrainzLinksProvider(denied,undefined,async()=>({generation:'snapshot',links})).observe(request())).toMatchObject([{result:{status:'failed',reason:'authorization'}}]);expect(denied).toHaveBeenCalledTimes(1);
 });
});
