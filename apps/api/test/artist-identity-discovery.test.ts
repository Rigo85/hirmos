import {describe,expect,it,vi} from 'vitest';
import {resolveArtistIdentity} from '../src/metadata/enrichment/artist-identity-resolution.js';
import {identityInputHash} from '../src/metadata/enrichment/identity-input-fence.js';
import {MusicBrainzIdentityProvider} from '../src/metadata/enrichment/musicbrainz-identity-provider.js';
import {MusicBrainzRateGate} from '../src/metadata/enrichment/musicbrainz-provider.js';
import {validateObservation} from '../src/metadata/enrichment/evidence-validation.js';
import {verifyWikidataArtistLink} from '../src/metadata/enrichment/wikidata-artist-link.js';
import type {EnrichmentRequest,IdentityCandidate} from '../src/metadata/enrichment/contracts.js';
const id='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
const request=():EnrichmentRequest=>({artist:{sourceId:id,requestedId:'alias',preferredId:'local',memberIds:['local','alias'],name:'Example',aliases:['Éxample'],
 identityRevision:'1'.repeat(64),catalogRevision:'1',selectionRevision:'test',confirmedIdentities:[]},capabilities:['identity'],languages:['en'],region:'US',
 providerRevision:'1',deadlineAt:Date.now()+30000});
const candidate=():IdentityCandidate=>({reference:{namespace:'musicbrainz',kind:'artist',id},name:'Example',aliases:[],
 corroboration:{comparisonComplete:true,documents:[{url:'https://musicbrainz.org',sha256:'a'.repeat(64)}],reciprocalReferences:[],recordings:[]}});
const resolve=(c:IdentityCandidate[]= [candidate()],r=request())=>resolveArtistIdentity(r.artist,c);
class ImmediateGate extends MusicBrainzRateGate {override fetch(impl:typeof fetch,input:RequestInfo|URL,init?:RequestInit){return impl(input,init);}}
function fetcher(options:{truncated?:boolean;malformed?:boolean;homonym?:boolean;reciprocal?:string;relation?:string;wikidata?:unknown}={}){
 return vi.fn<typeof fetch>(async input=>{
  const url=new URL(String(input));
  if(url.hostname==='www.wikidata.org')return Response.json(options.wikidata??{entities:{Q123:{id:'Q123',claims:{P434:[{rank:'normal',mainsnak:{snaktype:'value',datavalue:{value:options.reciprocal??id}}}]}}}});
  if(url.pathname.endsWith(`/artist/${id}`))return Response.json({id,name:'Example',relations:[{type:'wikidata',url:{resource:options.relation??'https://www.wikidata.org/wiki/Q123'}}]});
  if(url.pathname.endsWith('/artist/'))return Response.json(options.malformed?{count:1,offset:0,artists:[{id}]}:{count:options.truncated?101:options.homonym?2:1,offset:0,
   artists:[{id,name:'Example'},...(options.homonym?[{id:other,name:'Example'}]:[])]});
  if(url.pathname.endsWith('/recording/'))return Response.json({count:0,offset:0,recordings:[]});
  if(url.pathname.endsWith('/release/'))return Response.json({count:0,offset:0,releases:[]});
  throw Error('Unexpected request: artist discovery must not fetch recordings or releases');
 });
}
describe('artist lookup without a local repertoire requirement',()=>{
 it('accepts one compatible name or alias with complete search evidence and no recordings',()=>{
  expect(resolve()).toMatchObject({status:'confirmed',policy:'artist-catalog-v4',support:'unique-name-or-alias'});
  const c=candidate();c.name='Other spelling';c.aliases=['ÉXAMPLE'];c.aliasDetails=[{name:'ÉXAMPLE',type:'Artist name',locale:'en',primary:true}];expect(resolve([c]).status).toBe('confirmed');
 });
 it.each(['partial','no_document','wrong_name','wrong_kind','blank'])('keeps invalid artist evidence pending: %s',mode=>{
  const c=candidate(),r=request();
  if(mode==='partial')c.corroboration!.comparisonComplete=false;
  if(mode==='no_document')c.corroboration!.documents=[];
  if(mode==='wrong_name')c.name='Example Tribute';
  if(mode==='wrong_kind')c.reference.kind='recording';
  if(mode==='blank'){r.artist.name='---';r.artist.aliases=[];c.name='...';}
  expect(resolve([c],r).status).toBe('pending');
 });
 it('does not select the first homonym, including a competitor without song evidence',()=>{
  const second=candidate();second.reference={...second.reference,id:other};
  expect(resolve([candidate(),second])).toMatchObject({status:'pending',reason:'ambiguous'});
  expect(resolve([second,candidate()])).toMatchObject({status:'pending',reason:'ambiguous'});
  second.corroboration!.documents=[];expect(resolve([candidate(),second]).status).toBe('pending');
  delete second.corroboration;expect(resolve([candidate(),second])).toMatchObject({status:'pending',reason:'incomplete_comparison'});
 });
 it.each([undefined,[],[{id:'only',title:'Unknown title (Live)',album:'An unmatched compilation',durationMs:null,trackNumber:null,discNumber:null}]])
 ('fetches the artist and image identity regardless of absent or single-track repertoire %#',async catalog=>{
  const f=fetcher(),r=request();r.identityCatalog=catalog;
  const [o]=await new MusicBrainzIdentityProvider(f,undefined,new ImmediateGate()).observe(r);
  validateObservation(o!,'musicbrainz-identity');
  expect(o?.result).toMatchObject({status:'found',value:[{corroboration:{recordings:[],reciprocalReferences:[{namespace:'wikidata',kind:'artist',id:'Q123'}]}}]});
  expect(f).toHaveBeenCalledTimes(catalog?.length?5:3);
  if(o?.capability==='identity'&&o.result.status==='found')expect(resolve(o.result.value as IdentityCandidate[],r).status).toBe('confirmed');
 });
 it.each([{truncated:true},{malformed:true}])('does not turn incomplete/malformed search into a unique artist %#',async options=>{
  const [o]=await new MusicBrainzIdentityProvider(fetcher(options),undefined,new ImmediateGate()).observe(request());
  expect(o?.result.status).not.toBe('found');
 });
 it('retains homonyms as candidates without querying any recordings, releases or relations',async()=>{
  const f=fetcher({homonym:true}),[o]=await new MusicBrainzIdentityProvider(f,undefined,new ImmediateGate()).observe(request());
  expect(f).toHaveBeenCalledTimes(1);
  if(o?.capability!=='identity'||o.result.status!=='found')throw Error('Expected candidates');
  expect(resolve(o.result.value as IdentityCandidate[])).toMatchObject({status:'pending',reason:'no-evidence'});
 });
 it('considers homonyms on later pages instead of trusting search score/order',async()=>{
  const f=vi.fn<typeof fetch>(async input=>{
   const u=new URL(String(input)),offset=Number(u.searchParams.get('offset'));expect(u.pathname).toBe('/ws/2/artist/');
   return Response.json({count:101,offset,artists:offset===0?[{id,name:'Example',score:100},
    ...Array.from({length:99},(_,i)=>({id:`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`,name:`Unrelated ${i}`}))]:[{id:other,name:'Example',score:100}]});
  });
  const [o]=await new MusicBrainzIdentityProvider(f,undefined,new ImmediateGate()).observe(request());
  expect(f).toHaveBeenCalledTimes(2);
  if(o?.capability!=='identity'||o.result.status!=='found')throw Error('Expected candidates');
  expect(resolve(o.result.value as IdentityCandidate[]).status).toBe('pending');
 });
 it('retains a broad search as incomplete rather than assuming the first result is unique',async()=>{
  const f=vi.fn<typeof fetch>(async input=>Response.json({count:501,offset:Number(new URL(String(input)).searchParams.get('offset')),
   artists:[{id,name:'Example'}]}));
  const [o]=await new MusicBrainzIdentityProvider(f,undefined,new ImmediateGate()).observe(request());
  expect(o?.result).toMatchObject({status:'unresolved',reason:'incomplete'});expect(f).toHaveBeenCalledTimes(2);
 });
 it.each([{reciprocal:other},{relation:'https://evil.example/wiki/Q123'},{relation:'http://www.wikidata.org/wiki/Q123'}])('does not endorse an unverified Wikidata reference %#',async options=>{
  const [o]=await new MusicBrainzIdentityProvider(fetcher(options),undefined,new ImmediateGate()).observe(request());
  expect(o?.result).toMatchObject({status:'found',value:[{corroboration:{reciprocalReferences:[]}}]});
 });
 it('does not issue HTTP for an already complete identity',async()=>{
  const f=fetcher(),r=request();
  r.artist.confirmedIdentities=['musicbrainz','wikidata'].map(namespace=>({reference:{namespace,kind:'artist',id},identityRevision:r.artist.identityRevision,evidenceIds:['review:1']}));
  expect(await new MusicBrainzIdentityProvider(f,undefined,new ImmediateGate()).observe(r)).toMatchObject([{result:{status:'disabled'}}]);expect(f).not.toHaveBeenCalled();
 });
 it('fences artist input, ignoring unrelated catalog generations and alias navigation',()=>{
  const context=request().artist,hash=identityInputHash(context);
  expect(identityInputHash({...context,catalogRevision:'999',requestedId:'local'})).toBe(hash);
  expect(identityInputHash({...context,name:'Another artist'})).not.toBe(hash);
  expect(identityInputHash({...context,identityRevision:'2'.repeat(64)})).not.toBe(hash);
 });
});
function qualifiedEntity(){
 const statement=(value:string,label:string)=>({rank:'normal',mainsnak:{snaktype:'value',datavalue:{value}},
   qualifiers:{P1810:[{snaktype:'value',datavalue:{value:label}}]}});
 return {entities:{Q123:{id:'Q123',labels:{en:{value:'Example'}},claims:{P434:[statement(id,'Example'),statement(other,'Example Disciples')]}}}};
}
describe('qualified reciprocal Wikidata links',()=>{
 const verify=(body:unknown)=>verifyWikidataArtistLink(body,'Q123',{id,name:'Example'});
 it('accepts exact named statements for the principal entity and records the policy in real adapter evidence',async()=>{
  const e=qualifiedEntity();expect(verify(e)).toEqual({accepted:true,reason:'qualified_reciprocal'});
  e.entities.Q123.claims.P434.reverse();expect(verify(e)).toEqual({accepted:true,reason:'qualified_reciprocal'});
  const [o]=await new MusicBrainzIdentityProvider(fetcher({wikidata:e}),undefined,new ImmediateGate()).observe(request());
  validateObservation(o!,'musicbrainz-identity');
  expect(o?.result).toMatchObject({status:'found',value:[{corroboration:{reciprocalReferences:[{namespace:'wikidata',kind:'artist',id:'Q123'}]}}],
    provenance:{origin:{evidence:expect.arrayContaining(['wikidata-qualified-v1:qualified_reciprocal'])}}});
 });
 it('does not assign the principal entity to its similarly named tribute project',()=>{
  expect(verifyWikidataArtistLink(qualifiedEntity(),'Q123',{id:other,name:'Example Disciples'}))
    .toEqual({accepted:false,reason:'main_entity_mismatch'});
 });
 it.each(['missing_qualifier','competing_same_name','own_wrong_name','unvalued_qualifier','unknown_identifier','missing_main_label','main_substring'])('keeps insufficient or conflicting evidence pending: %s',mode=>{
  const e=qualifiedEntity(),rows=e.entities.Q123.claims.P434;
  if(mode==='missing_qualifier')rows[1]!.qualifiers.P1810=[];
  if(mode==='competing_same_name')rows[1]!.qualifiers.P1810[0]!.datavalue.value='Example';
  if(mode==='own_wrong_name')rows[0]!.qualifiers.P1810[0]!.datavalue.value='Someone';
  if(mode==='unvalued_qualifier')rows[1]!.qualifiers.P1810[0]!.snaktype='somevalue';
  if(mode==='unknown_identifier')rows[1]!.mainsnak.snaktype='somevalue';
  if(mode==='missing_main_label')Object.assign(e.entities.Q123,{labels:{}});
  if(mode==='main_substring')e.entities.Q123.labels.en.value='Example Disciples';
  expect(verify(e).accepted).toBe(false);
 });
 it('ignores deprecated competing statements but does not accept a missing reciprocal ID',()=>{
  const e=qualifiedEntity();e.entities.Q123.claims.P434[1]!.rank='deprecated';
  expect(verify(e)).toEqual({accepted:true,reason:'unique_reciprocal'});
  e.entities.Q123.claims.P434.shift();expect(verify(e)).toEqual({accepted:false,reason:'missing_reciprocal'});
 });
 it('rejects the wrong entity, multiple entities or malformed fields',()=>{
  const e=qualifiedEntity();e.entities.Q123.id='Q999';expect(()=>verify(e)).toThrow();
  const two=qualifiedEntity();Object.assign(two.entities,{Q999:two.entities.Q123});expect(()=>verify(two)).toThrow();
  expect(()=>verify({entities:{Q123:{id:'Q123',claims:{P434:'wrong'}}}})).toThrow();
 });
});
