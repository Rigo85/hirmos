import {describe,it,expect,vi} from 'vitest';
import {parseListenBrainzRanking,ListenBrainzMetadataProvider} from '../src/metadata/enrichment/listenbrainz-provider.js';
import {metadataJson} from '../src/metadata/enrichment/metadata-http.js';
import {invalidResponseRecheck} from '../src/metadata/enrichment/invalid-response-recheck.js';
const id='11111111-1111-4111-8111-111111111111';
const row={recording_mbid:id,recording_name:'Song',artist_mbids:[id],artist_name:'Artist',total_listen_count:10};
describe('bounded metadata diagnostics and deferred recheck',()=>{
 it('distinguishes schema fields, invalid JSON and bad ordering without logging values',async()=>{
  try{parseListenBrainzRanking([{...row,recording_mbid:'private-invalid-value'}],id);expect.unreachable();}catch(e){expect(e).toMatchObject({diagnostic:'lb-schema-recording_mbid',row:0});expect(String(e)).not.toContain('private-invalid-value');}
  try{parseListenBrainzRanking([row,{...row,total_listen_count:11}],id);expect.unreachable();}catch(e){expect(e).toMatchObject({diagnostic:'lb-order',row:1});}
  const net=vi.fn(async()=>new Response('not-json'));
  await expect(metadataJson(net,new URL('https://example.test'),{}, {provider:'example',operation:'test',deadlineAt:Date.now()+3000})).rejects.toMatchObject({diagnostic:'json'});
  expect(net).toHaveBeenCalledTimes(1);
 });
 it('allows only one short recheck for JSON/schema, not ordering or other providers',()=>{
  expect(invalidResponseRecheck('listenbrainz','popular','failed','lb-json',false,0,()=>0)).toBe(900000);
  expect(invalidResponseRecheck('listenbrainz','popular','failed','lb-schema-root',false,0,()=>1)).toBe(1800000);
  for(const [provider,diagnostic,used] of [['listenbrainz','lb-order',false],['listenbrainz','lb-json',true],['other','lb-json',false]] as const)expect(invalidResponseRecheck(provider,'popular','failed',diagnostic,used)).toBeNull();
 });
 it('captures rejected development bodies optionally and redacts the token',async()=>{
  const capture=vi.fn(),token='private-test-token';const provider=new ListenBrainzMetadataProvider(()=>token,vi.fn(async()=>new Response(token)),undefined,capture);
  const result=await provider.observe({artist:{sourceId:id,requestedId:'a',preferredId:'a',memberIds:['a'],name:'Example',aliases:[],identityRevision:'1',catalogRevision:'1',selectionRevision:'1',confirmedIdentities:[{reference:{namespace:'musicbrainz',kind:'artist',id},identityRevision:'1',evidenceIds:['review']}]},capabilities:['popular'],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+3000});
  expect(result).toMatchObject([{result:{status:'failed',reason:'invalid_response',diagnostic:'lb-json'}}]);expect(capture).toHaveBeenCalledWith(expect.objectContaining({body:'[REDACTED]'}));
 });
});

import {ListenBrainzRelatedProvider} from '../src/metadata/enrichment/listenbrainz-related-provider.js';
it('diagnoses related HTML/schema/reference/order without enabling a short retry',async()=>{
 const request={artist:{sourceId:id,requestedId:'a',preferredId:'a',memberIds:['a'],name:'Example',aliases:[],identityRevision:'1',catalogRevision:'1',selectionRevision:'1',confirmedIdentities:[{reference:{namespace:'musicbrainz',kind:'artist' as const,id},identityRevision:'1',evidenceIds:['review']}]},capabilities:['related' as const],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+3000};
 for(const [body,diagnostic] of [['<html>Verifying your browser</html>','lb-related-json'],[JSON.stringify([{artist_mbid:'private-value'}]),'lb-related-schema-artist_mbid'],[JSON.stringify([{artist_mbid:id,reference_mbid:'22222222-2222-4222-8222-222222222222',name:'Name',score:1}]),'lb-related-reference']] as const){
  const net=vi.fn(async()=>new Response(body)),telemetry={record:vi.fn()};
  expect(await new ListenBrainzRelatedProvider(net,telemetry).observe(request)).toMatchObject([{result:{status:'failed',diagnostic}}]);
  expect(net).toHaveBeenCalledTimes(1);expect(invalidResponseRecheck('listenbrainz-related','related','failed',diagnostic,false)).toBeNull();
  expect(JSON.stringify(telemetry.record.mock.calls)).not.toContain('private-value');
 }
});
it('resolves credited guest names by exact IDs without changing ranking/counts',async()=>{
 const nameLookup=vi.fn(async()=>({generation:'test',names:new Map([[id,'Rob Thomas']])}));
 const request={artist:{sourceId:id,requestedId:'a',preferredId:'a',memberIds:['a'],name:'Example',aliases:[],identityRevision:'1',catalogRevision:'1',selectionRevision:'1',confirmedIdentities:[{reference:{namespace:'musicbrainz',kind:'artist' as const,id},identityRevision:'1',evidenceIds:['review']}]},capabilities:['popular' as const],languages:['en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+3000};
 const result=await new ListenBrainzMetadataProvider(()=>'test-token',vi.fn(async()=>Response.json([row])),undefined,undefined,nameLookup).observe(request);
 expect(result).toMatchObject([{result:{status:'found',value:{entries:[{position:1,value:10,recording:{credits:[{name:'Rob Thomas'}]}}]}}}]);expect(nameLookup).toHaveBeenCalledWith(request,[id]);
});
