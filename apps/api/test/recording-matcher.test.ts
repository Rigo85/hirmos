import {describe,it,expect} from 'vitest';
import {recordingTitle,resolvePopularRecordings,type MatchingTrack} from '../src/metadata/enrichment/recording-matcher.js';
import type {ArtistContext,PopularRanking} from '../src/metadata/enrichment/contracts.js';
const context:ArtistContext={sourceId:'source',requestedId:'alias',preferredId:'main',memberIds:['main','alias'],name:'Artist',aliases:[],
  identityRevision:'identity',catalogRevision:'catalog',selectionRevision:'policy',confirmedIdentities:[
    {reference:{namespace:'catalog',kind:'artist',id:'artist-external'},identityRevision:'identity',evidenceIds:['reviewed']} ]};
const track=(id='track',extra:Partial<MatchingTrack>={}):MatchingTrack=>({sourceId:'source',id,artistId:'alias',title:'Song',album:'Album',
  durationMs:180000,active:true,recordingReferences:[],...extra});
function ranking(local=false):PopularRanking{return {context:{metric:'listeners',unit:'people',population:'catalog',period:null,region:null,limit:null,hasMore:null},
  entries:[{position:1,value:42,issues:[],recording:{reference:local?{kind:'local',value:{sourceId:'source',kind:'track',id:'track'}}
    :{kind:'external',value:{namespace:'catalog',kind:'recording',id:'recording'}},title:'Song',album:'Album',durationMs:180000,
    credits:[{name:null,reference:local?{sourceId:'source',kind:'artist',id:'alias'}:{namespace:'catalog',kind:'artist',id:'artist-external'}}],
    version:{status:'unverified',description:null}}}]};}
const identified=()=>track('track',{recordingReferences:[{namespace:'catalog',kind:'recording',id:'recording'}]});
describe('recording matching',()=>{
  it('retrieves mastering variants without stripping performance/edit qualifiers or accents',()=>{
    expect(recordingTitle(' Song (Remastered 2001) ').base).toBe('song');
    expect(recordingTitle('Song - 2001 Remaster').mastering).not.toBeNull();
    for(const title of ['Song (Live)','Song - Radio Edit','Song (Remix)','Song (Acoustic)'])expect(recordingTitle(title).base).not.toBe('song');
    expect(recordingTitle('Año').base).not.toBe(recordingTitle('Ano').base);
  });
  it('matches source IDs from secondary confirmed members and preserves the input',()=>{
    const input=ranking(true),copy=structuredClone(input);const result=resolvePopularRecordings(context,input,[track()]);
    expect(result.trackIds).toEqual(['track']);expect(result.matches[0]?.reason).toBe('source_reference');expect(input).toEqual(copy);
  });
  it('does not convert title/duration/album or a documented version label into equivalence',()=>{
    const input=ranking();input.entries[0]!.recording.version={status:'documented',description:'studio master'};
    const result=resolvePopularRecordings(context,input,[track()]);
    expect(result.trackIds).toEqual([]);expect(result.matches[0]?.reason).toBe('version_evidence_required');
  });
  it('accepts an exact recording identifier with corroborating title, duration and confirmed credit',()=>{
    const result=resolvePopularRecordings(context,ranking(),[identified()]);
    expect(result.trackIds).toEqual(['track']);expect(result.matches[0]?.reason).toBe('recording_identifier');
  });
  it('selects a stable copy independently of input order, without summing popularity',()=>{
    const input=ranking();const result=resolvePopularRecordings(context,input,[identified(),{...identified(),id:'edition'}]);
    expect(result.trackIds).toEqual(['edition']);expect(result.representedTrackIds).toEqual(['edition','track']);expect(input.entries[0]?.value).toBe(42);
    expect(resolvePopularRecordings(context,input,[{...identified(),id:'edition'},identified()]).trackIds).toEqual(result.trackIds);
  });
  it('requires reviewed artist identity and structured credit, not a matching name',()=>{
    expect(resolvePopularRecordings({...context,confirmedIdentities:[]},ranking(),[identified()]).matches[0]?.reason).toBe('identity_required');
    const input=ranking();input.entries[0]!.recording.credits=[{name:'Artist',reference:null}];
    expect(resolvePopularRecordings(context,input,[identified()]).matches[0]?.reason).toBe('artist_credit_unconfirmed');
  });
  it('keeps collaboration and unrelated source IDs unresolved; it does not split artist names',()=>{
    expect(resolvePopularRecordings(context,ranking(true),[track('track',{artistId:'Artist / Other'})]).matches[0]?.reason).toBe('artist_credit_unconfirmed');
    const input=ranking(true);input.entries[0]!.recording.reference={kind:'local',value:{sourceId:'other',kind:'track',id:'track'}};
    expect(resolvePopularRecordings(context,input,[track()]).matches[0]?.reason).toBe('metadata_conflict');
  });
  it('rejects missing/conflicting duration and contradictory stable IDs',()=>{
    const missing=ranking();missing.entries[0]!.recording.durationMs=null;
    expect(resolvePopularRecordings(context,missing,[identified()]).matches[0]?.reason).toBe('duration_missing');
    expect(resolvePopularRecordings(context,ranking(),[{...identified(),durationMs:190000}]).matches[0]?.reason).toBe('duration_conflict');
    expect(resolvePopularRecordings(context,ranking(),[{...identified(),title:'Song (Live)'}]).matches[0]?.reason).toBe('metadata_conflict');
  });
  it('uses only reviewed edition duration and never a raw recording ID to bypass duration checks',()=>{
    const input=ranking(),t=identified(),ref=t.recordingReferences[0]!;
    t.durationMs=231000;input.entries[0]!.recording.durationMs=226000;
    t.reviewedEditions=[{reference:ref,songReference:null,originalAlbum:false}];
    expect(resolvePopularRecordings(context,input,[t]).trackIds).toEqual([]);
    const edition={release:{namespace:'catalog',kind:'release' as const,id:'edition'},sha256:'a'.repeat(64),
      durationMs:231760,disc:1,position:1};
    t.reviewedEditions=[{...t.reviewedEditions[0]!,editionDuration:edition}];
    expect(resolvePopularRecordings(context,input,[t]).trackIds).toEqual(['track']);
    input.entries[0]!.recording.durationMs=null;
    expect(resolvePopularRecordings(context,input,[t]).trackIds).toEqual(['track']);
    expect(resolvePopularRecordings(context,input,[{...t,durationMs:260000}]).trackIds).toEqual([]);
    expect(resolvePopularRecordings(context,input,[{...t,reviewedEditions:[]}]).trackIds).toEqual([]);
    input.entries[0]!.issues=['artist_credit_unconfirmed'];
    expect(resolvePopularRecordings(context,input,[t]).trackIds).toEqual([]);
  });
  it('retired or absent tracks are unavailable and do not become confirmed absence of popularity',()=>{
    expect(resolvePopularRecordings(context,ranking(true),[track('track',{active:false})]).trackIds).toEqual([]);
    expect(resolvePopularRecordings(context,ranking(),[track('other',{title:'Different'})]).matches[0]?.reason).toBe('not_in_library');
  });
  it('rejects repeated provider references and different references resolving to the same local track',()=>{
    const repeated=ranking(true);repeated.entries.push({...structuredClone(repeated.entries[0]!),position:2});
    expect(resolvePopularRecordings(context,repeated,[track()]).matches.every(m=>m.reason==='duplicate_reference')).toBe(true);
    const mixed=ranking();const ref={namespace:'catalog',kind:'recording' as const,id:'other-recording'};
    mixed.entries.push({...structuredClone(mixed.entries[0]!),position:2,recording:{...mixed.entries[0]!.recording,reference:{kind:'external',value:ref}}});
    const t=identified();t.recordingReferences=[...t.recordingReferences,ref];
    expect(resolvePopularRecordings(context,mixed,[t]).matches.every(m=>m.reason==='duplicate_local_track')).toBe(true);
  });
  it('preserves provider ranks across unavailable rows and enforces ascending positions',()=>{
    const input=ranking(true);input.entries.unshift({...ranking().entries[0]!,position:1,recording:{...ranking().entries[0]!.recording,title:'Unavailable'}});
    input.entries[1]!.position=2;
    expect(resolvePopularRecordings(context,input,[track()]).matches[1]?.position).toBe(2);
    input.entries[1]!.position=1;expect(()=>resolvePopularRecordings(context,input,[track()])).toThrow('Invalid ranking positions');
  });
});

describe('Popular song selection',()=>{
  const song={namespace:'works',kind:'work' as const,id:'song'};
  function version(id:string,position:number,extra:Partial<MatchingTrack>={}){
    const ref={namespace:'catalog',kind:'recording' as const,id};
    const t=track(id,{title:`Song ${id}`,recordingReferences:[ref],reviewedEditions:[{reference:ref,songReference:song,originalAlbum:false}],...extra});
    const entry=structuredClone(ranking().entries[0]!);entry.position=position;entry.value=100-position;
    entry.recording={...entry.recording,title:t.title,reference:{kind:'external',value:ref}};
    return {t,entry};
  }
  it('keeps the previous copy; first selection prefers only a documented original album',()=>{
    const ref=identified().recordingReferences[0]!;
    const original={...identified(),id:'z-original',reviewedEditions:[{reference:ref,songReference:null,originalAlbum:true}]};
    const copy={...identified(),id:'a-compilation'};
    expect(resolvePopularRecordings(context,ranking(),[copy,original]).trackIds).toEqual([original.id]);
    const kept=resolvePopularRecordings(context,ranking(),[copy,original],{preferredTrackIds:[copy.id]});
    expect(kept.trackIds).toEqual([copy.id]);expect(kept.matches[0]?.choice?.reason).toBe('previous_copy');
  });
  it('groups verified performances using the best available version and its own rank/value',()=>{
    const studio=version('studio',2),live=version('live',40);
    const input={...ranking(),entries:[studio.entry,live.entry]},before=structuredClone(input);
    const r=resolvePopularRecordings(context,input,[live.t,studio.t]);
    expect(r.trackIds).toEqual(['studio']);expect(r.matches[1]?.status).toBe('represented');
    expect(r.representedTrackIds).toEqual(['live','studio']);expect(input).toEqual(before);
    const onlyLive=resolvePopularRecordings(context,input,[live.t]);
    expect(onlyLive.trackIds).toEqual(['live']);expect(onlyLive.matches.find(m=>m.localTrackId)?.position).toBe(40);
    expect(input.entries[1]?.value).toBe(60);
  });
  it('does not group equal titles, translations, medleys or unreviewed version descriptions',()=>{
    const a=version('a',1,{title:'Identical',reviewedEditions:[]}),b=version('b',2,{title:'Identical',reviewedEditions:[]});
    const input={...ranking(),entries:[a.entry,b.entry]};
    expect(resolvePopularRecordings(context,input,[a.t,b.t]).trackIds).toEqual(['a','b']);
    // No work relationship is passed for partial/medley evidence by the reviewer.
    a.t.title='Medley';a.entry.recording.title='Medley';
    expect(resolvePopularRecordings(context,input,[a.t,b.t]).trackIds).toEqual(['a','b']);
  });
  it('trusts an exact reviewed edition but rejects conflicting song reviews among copies',()=>{
    const a=version('a',1);a.t.title='Reviewed local title (Live)';
    expect(resolvePopularRecordings(context,{...ranking(),entries:[a.entry]},[a.t]).trackIds).toEqual(['a']);
    const other={...a.t,id:'copy',reviewedEditions:a.t.reviewedEditions!.map(r=>({...r,songReference:{...song,id:'different-song'}}))};
    expect(resolvePopularRecordings(context,{...ranking(),entries:[a.entry]},[a.t,other]).matches[0]?.reason).toBe('metadata_conflict');
  });
  it('keeps different artists and namespaces separate instead of matching a bare work ID',()=>{
    const a=version('a',1),b=version('b',2);b.t.reviewedEditions=b.t.reviewedEditions!.map(r=>({...r,songReference:{...song,namespace:'other'}}));
    expect(resolvePopularRecordings(context,{...ranking(),entries:[a.entry,b.entry]},[a.t,b.t]).trackIds).toEqual(['a','b']);
    b.t.artistId='unrelated';expect(resolvePopularRecordings(context,{...ranking(),entries:[a.entry,b.entry]},[a.t,b.t]).trackIds).toEqual(['a']);
  });
  it('keeps enough unique songs to apply the display cap after grouping',()=>{
    const versions=Array.from({length:120},(_,i)=>{
      const v=version(`recording-${i}`,i+1);v.t.reviewedEditions=v.t.reviewedEditions!.map(r=>({...r,songReference:{...song,id:`song-${Math.floor(i/2)}`}}));return v;
    });
    const r=resolvePopularRecordings(context,{...ranking(),entries:versions.map(v=>v.entry)},versions.map(v=>v.t));
    expect(r.trackIds).toHaveLength(60);expect(r.trackIds.slice(0,50).at(-1)).toBe('recording-98');
    expect(r.matches.filter(m=>m.status==='represented')).toHaveLength(60);
  });
  it('falls back to another valid copy after withdrawal without changing the inventory',()=>{
    const a={...identified(),id:'a',active:false},b={...identified(),id:'b'},copy=structuredClone([a,b]);
    expect(resolvePopularRecordings(context,ranking(),[a,b],{preferredTrackIds:['a']}).trackIds).toEqual(['b']);
    expect([a,b]).toEqual(copy);
  });
  it('covers a previously selected performance outside the new provider window only through a current reviewed relationship',()=>{
    const studio=version('studio',2),live=version('live',40);
    const input={...ranking(),entries:[live.entry]};
    expect(resolvePopularRecordings(context,input,[studio.t,live.t]).representedTrackIds).toEqual(['live','studio']);
    studio.t.reviewedEditions=[];
    expect(resolvePopularRecordings(context,input,[studio.t,live.t]).representedTrackIds).toEqual(['live']);
  });
});
