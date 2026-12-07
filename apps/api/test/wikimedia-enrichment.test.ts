import {describe,it,expect,vi} from 'vitest';
import {WikimediaMetadataProvider} from '../src/metadata/enrichment/wikimedia-provider.js';
import {ListenBrainzRelatedProvider} from '../src/metadata/enrichment/listenbrainz-related-provider.js';
import type {EnrichmentRequest} from '../src/metadata/enrichment/contracts.js';
import {validateObservation} from '../src/metadata/enrichment/evidence-validation.js';
const mbid='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
function request():EnrichmentRequest{return {artist:{sourceId:'33333333-3333-4333-8333-333333333333',requestedId:'a',preferredId:'a',memberIds:['a'],
  name:'Example',aliases:[],identityRevision:'revision',catalogRevision:'catalog',selectionRevision:'policy',confirmedIdentities:[
    {reference:{namespace:'wikidata',kind:'artist',id:'Q123'},identityRevision:'revision',evidenceIds:['review']},
    {reference:{namespace:'musicbrainz',kind:'artist',id:mbid},identityRevision:'revision',evidenceIds:['review']}]},
  capabilities:['biography','image'],languages:['es','en'],region:'US',providerRevision:'1',deadlineAt:Date.now()+3000};}
function entity(){return {entities:{Q123:{id:'Q123',type:'item',sitelinks:{eswiki:{title:'Ejemplo'},enwiki:{title:'Example'}},
  claims:{P18:[{rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:'Example.jpg'}}}]}}}};}
function summary(){return {type:'standard',wikibase_item:'Q123',lang:'es',title:'Ejemplo',revision:'1234',extract:'Biografía de ejemplo.'};}
function image(){return {query:{pages:[{title:'File:Example.jpg',imageinfo:[{url:'https://upload.wikimedia.org/wikipedia/commons/a/ab/Example.jpg',
  thumburl:'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Example.jpg/1280px-Example.jpg?utm_source=x',
  mime:'image/jpeg',size:17000000,width:6551,height:2850,thumbwidth:1280,thumbheight:557,
  extmetadata:{Artist:{value:'<a href="https://example.org">An Author</a>'},LicenseShortName:{value:'CC BY-SA 4.0'},LicenseUrl:{value:'https://creativecommons.org/licenses/by-sa/4.0/'}}}]}]}};}
function fetcher(e:unknown=entity(),s:unknown=summary(),i:unknown=image()){
  return vi.fn<typeof fetch>(async input=>{const u=new URL(String(input));
    return Response.json(u.hostname==='www.wikidata.org'?e:u.hostname==='commons.wikimedia.org'?i:s);});}

describe('Wikimedia acquisition',()=>{
  it('publishes Spanish revision and licensed thumbnail with attribution, without original-size download',async()=>{
    const net=fetcher(),results=await new WikimediaMetadataProvider(net).observe(request());
    results.forEach(r=>validateObservation(r,'wikimedia'));
    expect(results).toMatchObject([{capability:'biography',result:{status:'found',value:{language:'es'},provenance:{persistence:'allowed'}}},
      {capability:'image',result:{status:'found',value:{locator:{url:'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Example.jpg/1280px-Example.jpg'}},
        provenance:{attribution:expect.arrayContaining([expect.objectContaining({name:'Wikimedia Commons · An Author · redimensionada',license:'CC BY-SA 4.0'})])}}}]);
    expect(net).toHaveBeenCalledTimes(3);expect(String(net.mock.calls[1]![0])).toContain('es.wikipedia.org');
  });
  it('does not issue a request without a current reviewed Wikidata identity',async()=>{
    const input=request();input.artist.confirmedIdentities=[];const net=fetcher();
    expect(await new WikimediaMetadataProvider(net).observe(input)).toMatchObject([{result:{status:'unresolved'}},{result:{status:'unresolved'}}]);
    expect(net).not.toHaveBeenCalled();
  });
  it('accepts numeric extension metadata and ignores malformed optional attribution without rejecting the image',async()=>{
    const img=image();Object.assign(img.query.pages[0]!.imageinfo[0]!.extmetadata,{CommonsMetadataExtension:{value:1.2}});
    expect((await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1])
      .toMatchObject({result:{status:'found'}});
    Object.assign(img.query.pages[0]!.imageinfo[0]!.extmetadata,{Artist:{value:1.2}});
    expect((await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1])
      .toMatchObject({result:{status:'found',provenance:{attribution:expect.arrayContaining([expect.objectContaining({name:'Wikimedia Commons · redimensionada'})])}}});
  });
  it('accepts the Commons thumbnail host without allowing arbitrary Wikimedia subdomains',async()=>{
    const img=image();img.query.pages[0]!.imageinfo[0]!.thumburl='https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/Example.jpg/1280px-Example.jpg';
    expect((await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1])
      .toMatchObject({result:{status:'found'}});
    img.query.pages[0]!.imageinfo[0]!.thumburl='https://other.wikimedia.org/wikipedia/commons/a/x.jpg';
    expect((await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1])
      .toMatchObject({result:{status:'failed',reason:'invalid_response'}});
  });
  it('distinguishes an unknown image from explicit absence',async()=>{
    const e=entity();Object.assign(e.entities.Q123.claims.P18[0]!.mainsnak,{snaktype:'somevalue',datavalue:undefined});
    expect((await new WikimediaMetadataProvider(fetcher(e)).observe(request()))[1])
      .toMatchObject({result:{status:'unresolved',reason:'incomplete'}});
    Object.assign(e.entities.Q123.claims.P18[0]!.mainsnak,{snaktype:'novalue'});
    expect((await new WikimediaMetadataProvider(fetcher(e)).observe(request()))[1])
      .toMatchObject({result:{status:'empty'}});
  });
  it('uses English only when Spanish is absent, keeping the returned language',async()=>{
    const e=entity();delete (e.entities.Q123.sitelinks as Record<string,unknown>)['eswiki'];
    const net=fetcher(e,{...summary(),lang:'en',title:'Example'}),result=await new WikimediaMetadataProvider(net).observe(request());
    expect(result[0]).toMatchObject({result:{status:'found',value:{language:'en'}}});expect(String(net.mock.calls[1]![0])).toContain('en.wikipedia.org');
  });
  it('does not turn an HTTP error into missing text or silently choose another language',async()=>{
    const net=vi.fn<typeof fetch>(async input=>String(input).includes('wikipedia.org/api')?new Response(null,{status:403}):fetcher()(input));
    const result=await new WikimediaMetadataProvider(net).observe(request());
    expect(result[0]).toMatchObject({result:{status:'failed',reason:'authorization'}});expect(result[1]).toMatchObject({result:{status:'found'}});
    expect(net.mock.calls.some(c=>String(c[0]).includes('en.wikipedia'))).toBe(false);
  });
  it.each([{...summary(),lang:'en'},{error:'failure'}])('rejects wrong entity/language or logical errors %#',async s=>{
    const result=await new WikimediaMetadataProvider(fetcher(entity(),s)).observe(request());
    expect(result[0]).toMatchObject({result:{status:'failed',reason:'invalid_response'}});
  });
  it('classifies a valid summary redirected to a different entity as unavailable, never a technical failure',async()=>{
    expect((await new WikimediaMetadataProvider(fetcher(entity(),{...summary(),wikibase_item:'Q999'})).observe(request()))[0]).toMatchObject({result:{status:'unresolved',reason:'link_redirect'}});
  });
  it('uses the JPEG thumbnail of a large TIFF even when Commons omits thumbmime',async()=>{
    const img=image();Object.assign(img.query.pages[0]!.imageinfo[0]!,{mime:'image/tiff',size:80000000,thumburl:'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/Example.tif/lossy-page1-1280px-Example.tif.jpg'});
    const result=(await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1]!;
    expect(result).toMatchObject({result:{status:'found'}});validateObservation(result,'wikimedia');
    Object.assign(img.query.pages[0]!.imageinfo[0]!,{thumburl:undefined});
    expect((await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1]).toMatchObject({result:{status:'unresolved',reason:'unsupported_image'}});
  });
  it('does not use disambiguation text',async()=>{
    expect((await new WikimediaMetadataProvider(fetcher(entity(),{...summary(),type:'disambiguation'})).observe(request()))[0])
      .toMatchObject({result:{status:'unresolved',reason:'ambiguous'}});
  });
  it('keeps unfamiliar license information as data without gating image publication',async()=>{
    const img=image();img.query.pages[0]!.imageinfo[0]!.extmetadata.LicenseUrl.value='https://example.org/not-a-license';
    const result=await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request());
    expect(result[0]).toMatchObject({result:{status:'found'}});expect(result[1]).toMatchObject({result:{status:'found'}});
    validateObservation(result[1]!,'wikimedia');
  });
  it.each([
    {LicenseShortName:{value:'CC BY-SA 3.0 nl'},LicenseUrl:{value:'https://creativecommons.org/licenses/by-sa/3.0/nl/deed.en'}},
    {LicenseShortName:{value:'Public domain'},Copyrighted:{value:'False'}},
    {LicenseShortName:{value:'Unknown terms'},NonFree:{value:'True'}},
    {},
  ])('does not infer a publication policy from licensing fields %#',async metadata=>{
    const img=image();Object.assign(img.query.pages[0]!.imageinfo[0]!,{extmetadata:metadata});
    const result=(await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1]!;
    expect(result.result.status).toBe('found');validateObservation(result,'wikimedia');
    if(result.result.status==='found')expect(result.result.provenance.attribution[0]!.license).toBe(metadata.LicenseShortName?.value??null);
  });
  it('discards unsafe attribution markup and URLs without discarding a valid image',async()=>{
    const img=image();img.query.pages[0]!.imageinfo[0]!.extmetadata={Artist:{value:'<script>doEvil()</script>'},
      LicenseShortName:{value:'Example'},LicenseUrl:{value:'javascript:doEvil()'}};
    const result=(await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1]!;
    expect(result.result.status).toBe('found');validateObservation(result,'wikimedia');
    expect(JSON.stringify(result)).not.toMatch(/doEvil|javascript:/);
  });
  it.each(['https://127.0.0.1/private','http://upload.wikimedia.org/wikipedia/commons/a/x','https://upload.wikimedia.org.evil.test/x'])('rejects unexpected image URLs %s',async url=>{
    const img=image();img.query.pages[0]!.imageinfo[0]!.thumburl=url;
    expect((await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1])
      .toMatchObject({result:{status:'failed',reason:'invalid_response'}});
  });
  it('honors cancellation and does not report it as absence',async()=>{
    const r=request();r.signal=AbortSignal.abort();await expect(new WikimediaMetadataProvider(fetcher()).observe(r)).rejects.toThrow();
  });
  it('chooses deterministically among photographs of the same confirmed entity, independent of response order',async()=>{
    const e=entity();e.entities.Q123.claims.P18.push({rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:'Other.jpg'}}});
    const img=image();img.query.pages.push({...img.query.pages[0]!,title:'File:Other.jpg'});
    const first=(await new WikimediaMetadataProvider(fetcher(e,summary(),img)).observe(request()))[1]!;
    e.entities.Q123.claims.P18.reverse();img.query.pages.reverse();
    const second=(await new WikimediaMetadataProvider(fetcher(e,summary(),img)).observe(request()))[1]!;
    for(const r of [first,second]){expect(r).toMatchObject({result:{status:'found',provenance:{origin:{evidence:expect.arrayContaining(['commons:File:Example.jpg'])}}}});validateObservation(r,'wikimedia');}
  });
  it('rejects unrequested pages and does not choose a partial response',async()=>{
    const e=entity();e.entities.Q123.claims.P18.push({rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:'Other.jpg'}}});
    expect((await new WikimediaMetadataProvider(fetcher(e)).observe(request()))[1]).toMatchObject({result:{status:'failed',reason:'invalid_response'}});
    const img=image();img.query.pages[0]!.title='File:Stranger.jpg';
    expect((await new WikimediaMetadataProvider(fetcher(entity(),summary(),img)).observe(request()))[1]).toMatchObject({result:{status:'failed',reason:'invalid_response'}});
  });
  it('uses preferred P18 rank before normal rank, without choosing by the response order',async()=>{
    const e=entity();e.entities.Q123.claims.P18[0]!.rank='preferred';
    e.entities.Q123.claims.P18.unshift({rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:'Aardvark.jpg'}}});
    const net=fetcher(e),result=(await new WikimediaMetadataProvider(net).observe(request()))[1]!;
    expect(result.result.status).toBe('found');
    expect(new URL(String(net.mock.calls[2]![0])).searchParams.get('titles')).toBe('File:Example.jpg');
  });
  it('can use another declared photo when one file is missing, but never treats a provider failure as absence',async()=>{
    const e=entity();e.entities.Q123.claims.P18.unshift({rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:'Absent.jpg'}}});
    const img=image();img.query.pages.unshift({title:'File:Absent.jpg',missing:true} as unknown as typeof img.query.pages[number]);
    expect((await new WikimediaMetadataProvider(fetcher(e,summary(),img)).observe(request()))[1]).toMatchObject({result:{status:'found'}});
    const net=vi.fn<typeof fetch>(async input=>String(input).includes('commons.wikimedia.org')?new Response(null,{status:403}):fetcher(e)(input));
    expect((await new WikimediaMetadataProvider(net).observe(request()))[1]).toMatchObject({result:{status:'failed',reason:'authorization'}});
  });
  it('continues to another declared file when the first file has malformed image metadata',async()=>{
    const e=entity();e.entities.Q123.claims.P18.unshift({rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:'Broken.jpg'}}});
    const img=image();img.query.pages.unshift({title:'File:Broken.jpg',imageinfo:[{mime:42}]} as unknown as typeof img.query.pages[number]);
    const result=(await new WikimediaMetadataProvider(fetcher(e,summary(),img)).observe(request()))[1]!;
    expect(result).toMatchObject({result:{status:'found',provenance:{origin:{evidence:expect.arrayContaining(['commons:File:Example.jpg'])}}}});
    validateObservation(result,'wikimedia');
  });
});
describe('ListenBrainz related acquisition',()=>{
  const row=()=>({artist_mbid:other,reference_mbid:mbid,name:'Related',score:42});
  const input=()=>({...request(),capabilities:['related'] as const});
  it('returns external IDs and provenance for the current artist, without accepting names as local IDs',async()=>{
    const result=await new ListenBrainzRelatedProvider(vi.fn(async()=>Response.json([row()]))).observe(input());
    validateObservation(result[0]!,'listenbrainz-related');
    expect(result).toMatchObject([{result:{status:'found',value:[{reference:{namespace:'musicbrainz',kind:'artist',id:other}}],provenance:{persistence:'allowed'}}}]);
  });
  it.each([[{...row(),reference_mbid:other}],[row(),row()],{error:'invalid'},[{...row(),score:-1}]])('rejects wrong seed, duplicate, logical or invalid results %#',async body=>{
    expect(await new ListenBrainzRelatedProvider(vi.fn(async()=>Response.json(body))).observe(input()))
      .toMatchObject([{result:{status:'failed',reason:'invalid_response'}}]);
  });
  it('keeps valid rows with a null single-seed reference and resolves or discards missing names locally',async()=>{
    const body=[{...row(),reference_mbid:null},{...row(),artist_mbid:'44444444-4444-4444-8444-444444444444',name:null,score:40},{...row(),artist_mbid:'55555555-5555-4555-8555-555555555555',name:null,score:30}];
    const resolver=vi.fn(async()=>({generation:'snapshot',names:new Map([['44444444-4444-4444-8444-444444444444','Recovered']])}));
    const result=await new ListenBrainzRelatedProvider(vi.fn(async()=>Response.json(body)),undefined,resolver).observe(input());
    expect(result).toMatchObject([{result:{status:'found',value:[{name:'Related'},{name:'Recovered'}],provenance:{origin:{evidence:expect.arrayContaining(['related-discarded-missing-name:2','related-single-seed-null-reference:0'])}}}}]);
    validateObservation(result[0]!,'listenbrainz-related');
    body[2]!.score=50;
    expect(await new ListenBrainzRelatedProvider(vi.fn(async()=>Response.json(body)),undefined,resolver).observe(input())).toMatchObject([{result:{status:'failed'}}]);
  });
  it('distinguishes an empty result from a provider failure',async()=>{
    expect(await new ListenBrainzRelatedProvider(vi.fn(async()=>Response.json([]))).observe(input())).toMatchObject([{result:{status:'empty'}}]);
  });
});

 describe('Translated Wikipedia fallback',()=>{
 const translator={supportsLanguage:(l:string)=>l==='el',translate:vi.fn(async()=>({text:'Translated biography',translation:{provider:'google-translate',providerName:'Google Translate',providerUrl:'https://translate.google.com/',sourceLanguage:'el',targetLanguage:'en' as const,translatedAt:new Date().toISOString(),sourceHash:'a'.repeat(64)}}))};
 it('translates only a matching entity after English is absent',async()=>{
  translator.translate.mockClear();const e=entity();e.entities.Q123.sitelinks={elwiki:{title:'Example'}} as never;
  const input=request();input.capabilities=['biography'];input.languages=['en'];
  const result=await new WikimediaMetadataProvider(fetcher(e,{...summary(),lang:'el'}),undefined,translator).observe(input);
  expect(result[0]).toMatchObject({result:{status:'found',value:{language:'en',translation:{sourceLanguage:'el'}}}});validateObservation(result[0]!,'wikimedia');expect(translator.translate).toHaveBeenCalledTimes(1);
 });
 it('does not translate English or a different entity',async()=>{
  translator.translate.mockClear();const input=request();input.capabilities=['biography'];input.languages=['en'];
  await new WikimediaMetadataProvider(fetcher(entity(),{...summary(),lang:'en'}),undefined,translator).observe(input);
  const e=entity();e.entities.Q123.sitelinks={elwiki:{title:'Example'}} as never;
  const result=await new WikimediaMetadataProvider(fetcher(e,{...summary(),lang:'el',wikibase_item:'Q999'}),undefined,translator).observe(input);
  expect(result[0]).toMatchObject({result:{status:'unresolved'}});expect(translator.translate).not.toHaveBeenCalled();
 });
 it.each([['nb','Q123','found'],['nb','Q999','unresolved'],['de','Q123','failed']])('checks Norwegian project mapping and identity (%s/%s)',async(lang,qid,status)=>{
  const e=entity();e.entities.Q123.sitelinks={nowiki:{title:'Example'}} as never;
  const input=request();input.capabilities=['biography'];input.languages=['en'];
  const norwegian={supportsLanguage:(l:string)=>['no','nb'].includes(l),translate:vi.fn(async()=>({text:'English biography',translation:{provider:'google-translate',providerName:'Google Translate',providerUrl:'https://translate.google.com/',sourceLanguage:'nb',targetLanguage:'en' as const,translatedAt:new Date().toISOString(),sourceHash:'b'.repeat(64)}}))};
  const result=await new WikimediaMetadataProvider(fetcher(e,{...summary(),lang,wikibase_item:qid}),undefined,norwegian).observe(input);
  expect(result[0]).toMatchObject({result:{status}});
  if(status==='found'){
    expect(norwegian.translate).toHaveBeenCalledWith(expect.objectContaining({language:'nb',url:expect.stringContaining('https://no.wikipedia.org/')}),expect.anything());
    validateObservation(result[0]!,'wikimedia');
  }else expect(norwegian.translate).not.toHaveBeenCalled();
 });
 });
