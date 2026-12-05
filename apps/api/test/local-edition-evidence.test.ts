import {describe,it,expect} from 'vitest';
import {assessLocalEdition,localAlbumKey,localAlbumParts,type EditionObservation} from '../src/metadata/enrichment/local-edition-evidence.js';
import {compatibleDuration} from '../src/metadata/enrichment/edition-duration.js';
import {recordingConsensus,type RecordingObservation} from '../src/metadata/enrichment/recording-correspondence-policy.js';
import {resolvePopularSongs,localSongEdition,type SongTrack,type SongMatcherEvidence} from '../src/metadata/enrichment/popular-song-matcher.js';
import type {ArtistContext,PopularRanking} from '../src/metadata/enrichment/contracts.js';
const artist={namespace:'musicbrainz',kind:'artist' as const,id:'artist'};
const ctx:ArtistContext={sourceId:'source',requestedId:'a',preferredId:'a',memberIds:['a'],name:'Artist',aliases:[],identityRevision:'1',catalogRevision:'1',selectionRevision:'1',confirmedIdentities:[{reference:artist,identityRevision:'1',evidenceIds:['review:a']}]};
const track=(id:string,album:string,durationMs=321000):SongTrack=>({sourceId:'source',id,artistId:'a',title:'Song',album,durationMs,active:true,recordingReferences:[]});
const obs=(recordingId:string,album:string,live:boolean,durationMs=321000,extra:Partial<RecordingObservation>={}):RecordingObservation=>({recordingId,title:'Song',version:live?'live, 2010: Oslo':'',durationMs,
 edition:{id:album,trackId:album+'-track',title:album,groupId:album,live,disc:1,position:6},...extra});
const rank=(id='studio',durationMs=321000,description:string|null=null):PopularRanking=>({context:{metric:'listen-count',unit:'listens',population:'test',period:null,region:null,limit:null,hasMore:null},entries:[{position:3,value:123,issues:[],recording:{reference:{kind:'external',value:{namespace:'musicbrainz',kind:'recording',id}},title:'Song',durationMs,album:'Studio',credits:[{name:'Artist',reference:artist}],version:{status:'unverified',description}}}]});
const facts=(observations:EditionObservation[]):SongMatcherEvidence=>({observations,blocked:new Set(),facts:new Map([...new Set(observations.map(o=>o.recordingId))].map(id=>[id,{credits:['Artist'],works:[],partial:false,
 versions:[...new Set(observations.filter(o=>o.recordingId===id).map(o=>o.version))],editions:observations.filter(o=>o.recordingId===id&&o.edition).map(o=>({album:o.edition!.title!,title:o.title,durationMs:o.durationMs}))}]))});
describe('local edition evidence shared by recording identity and Popular',()=>{
 it('keeps performances in parentheses and does not infer live from Alive',()=>{
  expect(localAlbumKey('Waking Up the Neighbours')).not.toBe(localAlbumKey('Waking Up the Neighbours (Live at the Royal Albert Hall)'));
  expect(localAlbumKey('Time Machine (CD1)')).toBe(localAlbumKey('Time Machine'));
  expect(localAlbumKey('El Último Concierto A [Remasterizado 2007]')).toBe(localAlbumKey('El Último Concierto A'));
  expect(localAlbumKey('Album [Remasterizado 2007 en directo]')).not.toBe(localAlbumKey('Album'));
  expect(localAlbumKey('Album (2021 Reissue)')).toBe(localAlbumKey('Album'));
  expect(localAlbumKey('Album CD3')).toBe(localAlbumKey('Album'));
  expect(localAlbumKey('Album (2021 Reissue Live)')).not.toBe(localAlbumKey('Album'));
  const own=obs('studio','Alive or Just Breathing',false);
  expect(assessLocalEdition(track('a','Alive or Just Breathing'),[own],()=>true,compatibleDuration).hints).toEqual([]);
 });
 it('uses the unlabelled local live file’s own edition instead of an unrelated studio length',()=>{
  const recordings=[obs('studio','Compilation',false),obs('live','Bare Bones',true)];
  const result=recordingConsensus([track('live-file','Bare Bones')],recordings)[0]!;
  expect(result.recordingId).toBe('live');expect(result.observation?.edition?.title).toBe('Bare Bones');
  expect(result.localEdition.state).toBe('known');
 });
 it('retains the artist-wide fallback for an unknown compilation',()=>{
  expect(recordingConsensus([track('file','Unknown Compilation')],[obs('studio','Other Album',false)])[0]?.recordingId).toBe('studio');
 });
 it('does not borrow an unrelated duration to resolve ambiguity in the local album',()=>{
  const a=obs('live-a','Concert',true),b=obs('live-b','Concert',true);
  expect(recordingConsensus([track('file','Concert')],[a,b,obs('studio','Other',false)])[0]?.candidates).toEqual(['live-a','live-b']);
 });
 it('preserves unknown for mixed performances and for homonymous release groups',()=>{
  const local=track('file','Mixed'),a=obs('live','Mixed',true),b=obs('studio','Mixed',false);
  expect(assessLocalEdition(local,[a,b],()=>true,compatibleDuration).reason).toBe('mixed_versions');
  expect(assessLocalEdition(local,[a,{...a,edition:{...a.edition!,groupId:'another'}}],()=>true,compatibleDuration).reason).toBe('album_homonyms');
  expect(recordingConsensus([local],[a,b])[0]?.recordingId).toBe('studio'); // Existing behavior, no new album veto.
 });
 it('uses known disc and position within a mixed edition, without guessing missing positions',()=>{
  const a=obs('live','Mixed',true),b={...obs('studio','Mixed',false),edition:{...a.edition!,live:false,disc:2}};
  expect(assessLocalEdition({...track('a','Mixed'),discNumber:1,trackNumber:6},[a,b],()=>true,compatibleDuration).recordingIds).toEqual(['live']);
  expect(assessLocalEdition({...track('a','Mixed'),discNumber:3},[a,b],()=>true,compatibleDuration).reason).toBe('position_conflict');
 });
 it('does not classify a studio bonus as live just because its group is Live',()=>{
  const o=obs('studio','Concert',true,321000,{version:'studio, not live'});
  expect(assessLocalEdition(track('a','Concert'),[o],()=>true,compatibleDuration).hints).toEqual([]);
 });
 it('rejects a live file for a studio ranking despite an old exact identity and matching edition length',()=>{
  const local=track('a','Bare Bones');local.recordingReferences=[{namespace:'musicbrainz',kind:'recording',id:'studio'}];
  const e=facts([obs('live','Bare Bones',true),obs('studio','Studio',false)]);
  expect(resolvePopularSongs(ctx,rank(),[local],e,['a']).trackIds).toEqual([]);
 });
 it('does not fall back to the same wrong live file after an exact link is removed',()=>{
  const live=track('a','Concert'),studio=track('z','Studio');const e=facts([obs('live','Concert',true),obs('studio','Studio',false)]);
  for(const preferred of [[],['a']])expect(resolvePopularSongs(ctx,rank(),[live,studio],e,preferred).trackIds).toEqual(['z']);
 });
 it('prefers specific local edition evidence over an older compatible copy',()=>{
  const r=resolvePopularSongs(ctx,rank(),[track('old','Unknown Compilation'),track('new','Studio')],facts([obs('studio','Studio',false)]),['old']);
  expect(r.trackIds).toEqual(['new']);expect(r.matches[0]?.choice?.reason).toBe('documented_local_edition');
 });
 it('retains a legitimate live ranking with its own position and count',()=>{
  const r=rank('live',321000,'live, 2010: Oslo'),e=facts([obs('live','Band of Gypsys',true)]);
  const result=resolvePopularSongs(ctx,r,[track('a','Band of Gypsys')],e);
  expect(result.trackIds).toEqual(['a']);expect(result.matches[0]?.position).toBe(3);expect(r.entries[0]?.value).toBe(123);
 });
 it('accepts a ranked live ID documented on another pressing of the same live album',()=>{
  const a=obs('live-a','Concert',true),b=obs('rank-b','Concert',true,321000,{version:''});b.edition!.position=7;
  const t={...track('file','Concert'),trackNumber:6},e=facts([a,b]);
  expect(resolvePopularSongs(ctx,rank('rank-b'),[t],e).trackIds).toEqual(['file']);
  b.edition!.groupId='homonymous-album';
  expect(localSongEdition(t,facts([a,b])).reason).toBe('album_homonyms');
  b.edition!.title='Different live compilation';
  expect(resolvePopularSongs(ctx,rank('rank-b'),[t],facts([a,b])).trackIds).toEqual([]);
 });
 it('retrieves a documented edition title for the same ranking ID without stripping qualifiers globally',()=>{
  const studio={...track('studio','Studio'),title:'Song (Original)'},live=track('live','Concert');
  const e=facts([obs('studio','Studio',false,321000,{title:'Song (Original)'}),obs('live','Concert',true)]);
  expect(resolvePopularSongs(ctx,rank(),[studio,live],e,['live']).trackIds).toEqual(['studio']);
  expect(resolvePopularSongs(ctx,rank(),[{...studio,title:'Song (Alternate Lyrics)'}],e).trackIds).toEqual([]);
 });
 it('does not impose an album requirement when matching a documented title in a compilation',()=>{
  const e=facts([obs('studio','Original Album',false,321000,{title:'Song (Original)'})]);
  expect(resolvePopularSongs(ctx,rank(),[{...track('a','Unknown Compilation'),title:'Song (Original)'}],e).trackIds).toEqual(['a']);
 });
 it('never erases explicit local live markers for an unannotated exact ranked ID',()=>{
  const t={...track('a','Unknown'),title:'Song (Live)',recordingReferences:[{namespace:'musicbrainz',kind:'recording' as const,id:'studio'}],reviewedEditions:[{reference:{namespace:'musicbrainz',kind:'recording' as const,id:'studio'},songReference:null,originalAlbum:false}]};
  expect(resolvePopularSongs(ctx,rank(),[t],facts([])).trackIds).toEqual([]);
 });
});

describe('structured split-disc evidence',()=>{
 const medium=(id='live',title='Live World Tour 1976–77',duration=312653):RecordingObservation=>{
  const o=obs(id,'Technical Ecstasy (super deluxe)',false,duration,{version:'live'});
  o.edition={...o.edition!,disc:4,position:3,mediumId:44,mediumTitle:title};return o;
 };
 const local=(discNumber:number|null=1)=>({...track('live-file','Technical Ecstasy (CD4 - Live World Tour 1976-77)',312000),discNumber,trackNumber:3});
 it('preserves the performance label while recognizing neutral packaging',()=>{
  expect(localAlbumParts(local().album)).toEqual({albumKey:'technicalecstasy',disc:4,mediumKey:'liveworldtour197677'});
  expect(localAlbumKey('Technical Ecstasy (super deluxe)')).toBe('technicalecstasy');
  expect(localAlbumKey('Technical Ecstasy (super deluxe live)')).not.toBe('technicalecstasy');
  expect(localAlbumParts('Album (Live in London)').disc).toBeNull();
  expect(localAlbumParts('Album (CD4 - Live in London]').disc).toBeNull();
 });
 it('corroborates a recording only when disc numbers agree or the tag is absent',()=>{
  for(const disc of [4,null]){
   const d=recordingConsensus([local(disc)],[medium(),obs('studio','Other',false,312000)])[0]!;
   expect(d.recordingId).toBe('live');expect(d.localEdition.reason).toBe('local_medium');
  }
 });
 it('keeps conflicting disc numbering as version-only evidence and assigns no MBID',()=>{
  const e=assessLocalEdition(local(),[medium()],()=>true,compatibleDuration);
  expect(e.state).toBe('version_only');expect(e.hints).toEqual(['live']);expect(e.recordingIds).toEqual([]);
  expect(e.discConflict).toEqual({tag:1,label:4});
  const d=recordingConsensus([local()],[medium(),obs('studio','Other',false,312000)])[0]!;
  expect(d.recordingId).toBeNull();expect(d.reason).toBe('disc_number_conflict');
 });
 it('rejects a stored studio link and falls back only to a compatible studio file',()=>{
  const t=local();t.recordingReferences=[{namespace:'musicbrainz',kind:'recording',id:'studio'}];
  const studio=track('studio-file','Studio',312000),e=facts([medium(),obs('studio','Studio',false,311000)]);
  expect(resolvePopularSongs(ctx,rank('studio',311000),[t],e,['live-file']).trackIds).toEqual([]);
  for(const preferred of [[],['live-file']])expect(resolvePopularSongs(ctx,rank('studio',311000),[t,studio],e,preferred).trackIds).toEqual(['studio-file']);
 });
 it('still allows the live file under its own ranked performance without an exact identity',()=>{
  const r=rank('live',312653,'live'),result=resolvePopularSongs(ctx,r,[local()],facts([medium()]));
  expect(result.trackIds).toEqual(['live-file']);expect(result.matches[0]?.reason).toBe('song_title_duration');
  expect(result.matches[0]?.position).toBe(3);expect(r.entries[0]?.value).toBe(123);
 });
 it('does not guess a medium from the word live, a missing title, another date, or another number',()=>{
  for(const mutate of [
   (o:RecordingObservation)=>{delete o.edition!.mediumTitle;},
   (o:RecordingObservation)=>{o.edition!.mediumTitle='Live World Tour 1980';},
   (o:RecordingObservation)=>{o.edition!.disc=3;},
   (o:RecordingObservation)=>{o.edition!.title='Other Album';},
  ]){const o=medium();mutate(o);expect(assessLocalEdition(local(),[o],()=>true,compatibleDuration).state).toBe('unknown');}
 });
 it('requires matching track position, duration and an unambiguous album group',()=>{
  const o=medium();
  expect(assessLocalEdition({...local(),trackNumber:8},[o],()=>true,compatibleDuration).reason).toBe('position_conflict');
  expect(assessLocalEdition({...local(),durationMs:400000},[o],()=>true,compatibleDuration).reason).toBe('no_local_edition');
  const rival={...o,edition:{...o.edition!,groupId:'homonym'}};
  expect(assessLocalEdition(local(),[o,rival],()=>true,compatibleDuration).reason).toBe('album_homonyms');
 });
 it('keeps mixed performance evidence unknown instead of declaring the whole release live',()=>{
  const o=medium(),studio={...medium('studio'),version:''};
  expect(assessLocalEdition(local(),[o,studio],()=>true,compatibleDuration).reason).toBe('mixed_versions');
 });
 it('handles dotted volume titles with a named fourth disc and preserves the numbering conflict',()=>{
  const o=medium('live','Live in the UK 1973',345360);o.edition!.title='Vol 4 (super deluxe)';o.edition!.position=5;
  const t={...track('file','Vol. 4 (CD4 - Live In The UK 1973)',345000),discNumber:1,trackNumber:5};
  expect(recordingConsensus([t],[o])[0]?.localEdition.state).toBe('version_only');
  expect(resolvePopularSongs(ctx,rank('studio',341000),[t],facts([o])).trackIds).toEqual([]);
 });
});
