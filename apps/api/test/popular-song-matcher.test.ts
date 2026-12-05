import {describe,it,expect} from 'vitest';
import {resolvePopularSongs,songTitle,type SongTrack,type SongMatcherEvidence} from '../src/metadata/enrichment/popular-song-matcher.js';
import {cleanedCorrespondenceTitle} from '../src/metadata/enrichment/correspondence-title-normalization.js';
import type {ArtistContext,PopularRanking} from '../src/metadata/enrichment/contracts.js';
import {compatibleSongDuration,compatibleSongVersion,songWorks} from '../src/metadata/enrichment/popular-song-policy.js';
const artist={namespace:'musicbrainz',kind:'artist' as const,id:'artist'};
const ctx:ArtistContext={sourceId:'source',requestedId:'a',preferredId:'a',memberIds:['a','alias'],name:'Artist',aliases:[],identityRevision:'1',catalogRevision:'1',selectionRevision:'1',confirmedIdentities:[{reference:artist,identityRevision:'1',evidenceIds:['review:a']}]};
const track=(id:string,title='Song',extra:Partial<SongTrack>={}):SongTrack=>({sourceId:'source',id,artistId:'alias',title,album:'Compilation',durationMs:180000,active:true,recordingReferences:[],...extra});
const rank=(titles=['Song']):PopularRanking=>({context:{metric:'listen-count',unit:'listens',population:'test',period:null,region:null,limit:null,hasMore:null},entries:titles.map((title,i)=>({position:i+1,value:100-i,issues:[],recording:{reference:{kind:'external',value:{namespace:'musicbrainz',kind:'recording',id:'r'+i}},title,durationMs:180000,album:'Other album',credits:[{name:'Artist',reference:artist}],version:{status:'unverified',description:null}}}))});
const evidence=():SongMatcherEvidence=>({facts:new Map(),blocked:new Set()});
describe('Popular ranking to local songs',()=>{
 it('matches the first ranked hit across all albums, without assigning an exact ID or summing',()=>{
  const ranking=rank(['Hit','Song','Hit']),tracks=[track('s'),track('h','Hit (Remastered 2003)')],before=structuredClone(tracks);
  const result=resolvePopularSongs(ctx,ranking,tracks,evidence());
  expect(result.trackIds).toEqual(['h','s']);expect(result.matches.map(m=>m.status)).toEqual(['matched','matched','represented']);
  expect(result.matches[0]?.reason).toBe('song_title_duration');expect(result.matches[0]?.position).toBe(1);expect(ranking.entries[0]?.value).toBe(100);expect(tracks).toEqual(before);
 });
 it('prefers a previous valid copy, with stable tie-breaking independent of catalog order',()=>{
  const a=track('a'),b=track('b');expect(resolvePopularSongs(ctx,rank(),[b,a],evidence()).trackIds).toEqual(['a']);
  expect(resolvePopularSongs(ctx,rank(),[a,b],evidence(),['b']).trackIds).toEqual(['b']);
  expect(resolvePopularSongs(ctx,rank(),[a,{...b,active:false}],evidence(),['b']).trackIds).toEqual(['a']);
 });
 it.each(['Song (Live)','Song (Remix)','Song (Demo)','Song (Acoustic)','Song (Radio Edit)','Song (Re-recording)','Song - Mixed by Someone','Song (Other version)'])('does not substitute %s for a studio hit',title=>{
  expect(resolvePopularSongs(ctx,rank(),[track('t',title)],evidence()).trackIds).toEqual([]);
 });
 it('does not translate titles, invent durations, ignore foreign credits or use unavailable tracks',()=>{
  expect(resolvePopularSongs(ctx,rank(['Laura non c’è']),[track('t','Laura no está')],evidence()).trackIds).toEqual([]);
  for(const t of [track('t','Song',{durationMs:190000}),track('t','Song',{artistId:'other'}),track('t','Song',{sourceId:'other'}),track('t','Song',{active:false})])expect(resolvePopularSongs(ctx,rank(),[t],evidence()).trackIds).toEqual([]);
  const missing=rank();missing.entries[0]!.recording.durationMs=null;expect(resolvePopularSongs(ctx,missing,[track('t')],evidence()).trackIds).toEqual([]);
  expect(resolvePopularSongs({...ctx,confirmedIdentities:[]},rank(),[track('t')],evidence()).trackIds).toEqual([]);
 });
 it('retains ranking gaps and does not use a live entry score for the studio copy',()=>{
  const r=resolvePopularSongs(ctx,rank(['Song (Live)','Song']),[track('t')],evidence());expect(r.matches.find(m=>m.localTrackId)?.position).toBe(2);
 });
 it('honors manual blocks, partial works and known conflicting works',()=>{
  expect(resolvePopularSongs(ctx,rank(),[track('t')],{facts:new Map(),blocked:new Set(['t'])}).trackIds).toEqual([]);
  for(const works of [['w1','w2'],['w2']])expect(resolvePopularSongs(ctx,rank(),[track('t','Song',{reviewedEditions:[{reference:{namespace:'musicbrainz',kind:'recording',id:'other'},songReference:{namespace:'musicbrainz',kind:'work',id:'w1'},originalAlbum:false}]})],{facts:new Map([['r0',{credits:[],works,partial:false}]]),blocked:new Set()}).trackIds).toEqual([]);
  expect(resolvePopularSongs(ctx,rank(),[track('t')],{facts:new Map([['r0',{credits:[],works:[],partial:true}]]),blocked:new Set()}).trackIds).toEqual([]);
 });
 it('does not resolve generic titles or inconsistent duplicate ranking entries',()=>{
  expect(resolvePopularSongs(ctx,rank(['Intro']),[track('t','Intro')],evidence()).trackIds).toEqual([]);
  const ranking=rank();ranking.entries[0]!.issues=['repeated_reference'];expect(resolvePopularSongs(ctx,ranking,[track('t')],evidence()).trackIds).toEqual([]);
 });
 it('cleans ft and all credited guests, without inventing any guest credit',()=>{
  for(const title of ['Smooth (Ft. Rob Thomas)','Smooth (feat. Rob Thomas & Guest)','Smooth (featuring Rob Thomas, Guest and Another)']){
   const e={facts:new Map([['r0',{credits:['Rob Thomas','Guest','Another'],works:[],partial:false}]]),blocked:new Set<string>()};
   expect(resolvePopularSongs(ctx,rank(['Smooth']),[track('t',title)],e).trackIds).toEqual(['t']);
   expect(resolvePopularSongs(ctx,rank(['Smooth']),[track('t',title)],evidence()).trackIds).toEqual([]);
  }
  expect(cleanedCorrespondenceTitle('Song (feat. Earth, Wind & Fire & Guest)',{creditNames:['Earth, Wind & Fire','Guest']}).title).toBe('song');
  expect(cleanedCorrespondenceTitle('Song (feat. Rob Thomas & Unknown)',{creditNames:['Rob Thomas']}).title).toContain('unknown');
 });
 it('does not strip unknown labels or arbitrary numeric prefixes',()=>{
  expect(songTitle('Song (Album Version)').key).toBe(songTitle('Song').key);
  expect(songTitle('01 - Song').key).not.toBe(songTitle('Song').key);
  expect(songTitle('Song (Some Other Song)').key).not.toBe(songTitle('Song').key);
 });
});
it('folds diacritics only for song selection and keeps explicit rerecording annotations significant',()=>{
 expect(songTitle('Año').key).toBe(songTitle('Ano').key);
 expect(resolvePopularSongs(ctx,rank(),[track('t')],{facts:new Map([['r0',{credits:[],works:[],partial:false,versions:['2003 re-recording']}]]),blocked:new Set()}).trackIds).toEqual([]);
});
it.each(['live, 1994-12-06: Montreal','Spanish version','US remix','demo recorded in 1991','re-recording for Another Album','instrumental version','karaoke version','part of a DJ-mix','part of a “So80s (Soeighties) Presents Formel Eins” DJ‐mix album version','studio demo','2011 remaster live in Montreal, November 1981','Roger Glover remix','video, live','U.S. Remix','2011 remaster take 1 with guide vocal'])('rejects an uncorroborated performance: %s',description=>{
 const r=rank(),e={facts:new Map([['r0',{credits:[],works:[],partial:false,versions:[description]}]]),blocked:new Set<string>()};
 expect(resolvePopularSongs(ctx,r,[track('t')],e).trackIds).toEqual([]);
 const exact=track('t','Song',{recordingReferences:[{namespace:'musicbrainz',kind:'recording',id:'r0'}]});
 expect(resolvePopularSongs(ctx,r,[exact],e).trackIds).toEqual([]);
});
it('corroborates an annotated performance using a SQL edition of that recording, never just a similarly named album',()=>{
 const r={title:'Song',version:{description:'live, 1994-12-06: Montreal'}},local={title:'Song',album:'The Concert',durationMs:180000};
 const f={credits:[],works:[],partial:false,editions:[{album:'The Concert',title:'Song',durationMs:180000}]};
 expect(compatibleSongVersion(local,r,f)).toBe(true);
 expect(compatibleSongVersion({...local,album:'Studio Album'},r,f)).toBe(false);
 expect(compatibleSongVersion(local,r,{...f,editions:[{album:'The Concert',title:'Other Song',durationMs:180000}]})).toBe(false);
});
it('adds at most one second only for integral-second local durations',()=>{
 expect(compatibleSongDuration(297000,300000)).toBe(true);
 expect(compatibleSongDuration(246000,243000)).toBe(true);
 expect(compatibleSongDuration(297100,300100)).toBe(false);
 expect(compatibleSongDuration(346000,340373)).toBe(false);
 expect(compatibleSongDuration(1000,null)).toBe(false);
});
it('distinguishes incidental partial works and same-title links from medleys',()=>{
 const base={credits:[],works:['a','b'],partial:true,workLinks:[{id:'a',title:'Once',partial:false,medley:false},{id:'b',title:'Master/Slave',partial:true,medley:false}]};
 expect(songWorks('Once',base)).toEqual({allowed:true,ids:['a']});
 expect(songWorks('Mamma Mia',{...base,partial:false,workLinks:base.workLinks.map(w=>({...w,title:'Mamma Mia',partial:false}))}).allowed).toBe(true);
 expect(songWorks('Once',{...base,workLinks:base.workLinks.map(w=>({...w,medley:true}))}).allowed).toBe(false);
 expect(songWorks('Once',{...base,workLinks:base.workLinks.map(w=>({...w,partial:true}))}).allowed).toBe(false);
 expect(songWorks('Once',{...base,workLinks:base.workLinks.map(w=>({...w,partial:false}))}).allowed).toBe(false);
});
it('removes only neutral soundtrack origin notes, preserving live/session provenance',()=>{
 for(const t of ['Song (From Saw II – Original Soundtrack)','Song (From "Tequila Sunrise" Soundtrack)'])expect(songTitle(t).key).toBe(songTitle('Song').key);
 for(const t of ['Song (From a Live Concert Soundtrack)','Song (From the BBC Session)','Song (From Another Life)'])expect(songTitle(t).key).not.toBe(songTitle('Song').key);
 expect(resolvePopularSongs(ctx,rank(['Oxygène, Part I']),[track('t','Oxygene, Part I')],evidence()).trackIds).toEqual(['t']);
});
it('does not interpret free-form descriptions such as original mix or not live as version flags',()=>{
 for(const annotation of ['original studio mix','studio, not live'])expect(resolvePopularSongs(ctx,rank(),[track('t')],{facts:new Map([['r0',{credits:[],works:[],partial:false,versions:[annotation]}]]),blocked:new Set()}).trackIds).toEqual(['t']);
});

it('does not mistake words in a song title for explicit version annotations',()=>{
 const r={title:'Live Forever',version:{description:'live, 1996: London'}};
 expect(compatibleSongVersion({title:'Live Forever',album:'Studio',durationMs:180000},r,undefined)).toBe(false);
 expect(compatibleSongVersion({title:'Live Forever (Live, 1996)',album:'Concert',durationMs:180000},r,undefined)).toBe(true);
 expect(compatibleSongVersion({title:'Live Forever - Live, 1996',album:'Concert',durationMs:180000},r,undefined)).toBe(true);
});

it('does not count duplicate relationships to the same work as multiple works',()=>{
 const w={id:'w',title:'Walking the Dog',partial:false,medley:false};
 expect(songWorks('Walkin’ the Dog',{credits:[],works:['w'],partial:false,workLinks:[w,w]})).toEqual({allowed:true,ids:['w']});
});

it('requires all explicit version qualifiers, including those away from the start',()=>{
 const r={title:'Song',version:{description:'video, live acoustic, 1996'}};
 expect(compatibleSongVersion({title:'Song (Live, 1996)',album:'Album',durationMs:180000},r,undefined)).toBe(false);
 expect(compatibleSongVersion({title:'Song (Live Acoustic, 1996)',album:'Album',durationMs:180000},r,undefined)).toBe(true);
});
