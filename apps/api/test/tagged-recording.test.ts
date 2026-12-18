import {describe,it,expect} from 'vitest';
import {applyTaggedRecording,type TaggedRecordingEvidence,readTaggedRecordings} from '../src/metadata/enrichment/tagged-recording.js';
import {recordingConsensus,type RecordingObservation} from '../src/metadata/enrichment/recording-correspondence-policy.js';
const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222';
const local={id:'file',title:'Song',album:'Album',durationMs:200000,recordingId:a};
const observation=(extra:Partial<RecordingObservation>={}):RecordingObservation=>({recordingId:a,title:'Song',version:'',durationMs:200000,edition:null,...extra});
const proof=(extra:Partial<TaggedRecordingEvidence>={}):TaggedRecordingEvidence=>({original:a,credited:true,
 resolution:{original:a,current:a,rowId:1,entity:'recording',outcome:'current',generation:'test'},observations:[observation()],...extra});
const decide=(p=proof(),observations=[observation()],track=local)=>applyTaggedRecording(track,recordingConsensus([track],observations)[0]!,p,observations);
describe('validated source recording tags',()=>{
 it('uses the explicit corroborated ID despite duplicate candidates or an incomplete album',()=>{
  expect(decide(proof(),[observation(),observation({recordingId:b})]).recordingId).toBe(a);
 });
 it('accepts missing duration, but never replaces the explicit ID with the closer copy',()=>{
  const p=proof({observations:[observation({durationMs:0})]});
  const d=decide(p,[observation({durationMs:0}),observation({recordingId:b})]);
  expect(d.recordingId).toBe(a);expect(d.observation?.durationMs).toBe(0);expect(d.reason).toBe('tag_confirmed');
 });
 it('rejects a known duration conflict even if another observation omits duration',()=>{
  expect(decide(proof({observations:[observation({durationMs:100000}),observation({durationMs:0})]}),[]).reason).toBe('tag_duration_conflict');
 });
 it.each(['live','remix','Spanish version','re-recording'])('rejects incompatible %s rather than falling back',version=>{
  const d=decide(proof({observations:[observation({version})]}),[observation({recordingId:b})]);
  expect(d.recordingId).toBeNull();expect(d.reason).toBe('tag_version_conflict');
 });
 it('requires the confirmed artist and a corroborated title',()=>{
  expect(decide(proof({credited:false})).reason).toBe('tag_artist_conflict');
  expect(decide(proof({observations:[observation({title:'Different'})]}),[]).reason).toBe('tag_title_conflict');
 });
 it('retains exact ID and explicit redirect provenance, but rejects missing or conflicting IDs',()=>{
  const redirect=proof();redirect.resolution={...redirect.resolution!,current:b,outcome:'redirected'};redirect.observations=[observation({recordingId:b})];
  expect(decide(redirect,[])).toMatchObject({recordingId:b,taggedRecording:{original:a,current:b,outcome:'redirected'}});
  expect(decide(proof({resolution:{...proof().resolution!,current:null,rowId:null,outcome:'missing'}})).reason).toBe('tag_missing');
  expect(decide(proof({resolution:{...proof().resolution!,current:null,rowId:null,outcome:'conflict'}})).reason).toBe('tag_redirect_conflict');
  expect(decide(proof(),[],{...local,recordingId:'not-an-id'}).reason).toBe('tag_invalid');
 });
 it('does not change the untagged policy or invent an ISRC equivalence',()=>{
  const t={...local,recordingId:''},obs=[observation(),observation({recordingId:b})],d=recordingConsensus([t],obs)[0]!;
  expect(applyTaggedRecording(t,d,undefined,obs)).toEqual(d);
  expect(decide()).toMatchObject({sharedIsrc:null,equivalentRecordings:[]});
 });
 it('does not override a known incompatible local edition',()=>{
  const obs=[observation({recordingId:b,edition:{id:'release',trackId:a,title:'Album',groupId:'group',disc:1,position:1}})];
  expect(decide(proof(),obs).reason).toBe('tag_edition_conflict');
 });
 it('does not erase a complete-album contradiction with the source tag',()=>{
  const d=recordingConsensus([local],[observation(),observation({recordingId:b})])[0]!;
  d.albumConsensus={context:{albumId:'album',fingerprint:'hash'},releaseIds:['release'],groupId:'group',members:['file'],observations:[observation({recordingId:b})],conflict:true};
  expect(applyTaggedRecording(local,d,proof(),[observation()]).reason).toBe('tag_edition_conflict');
 });
 it('does not query SQL for malformed tags or for untagged files',async()=>{
  const session={snapshot:{profile:'test',generation:'1',schema:31,sequence:'1'},query:async()=>{throw Error('Unexpected SQL');}};
  expect(await readTaggedRecordings(session,1,[{...local,recordingId:null}])).toEqual([]);
  expect(await readTaggedRecordings(session,1,[{...local,recordingId:'broken'}])).toEqual([{original:'broken',resolution:null,credited:false,observations:[]}]);
 });
});

describe('tag corroboration from local edition and context',()=>{
 const edition={id:'release',trackId:'track',title:'Album',groupId:'group',disc:1,position:1};
 const track={...local,trackNumber:1,discNumber:1};
 const run=(t=track,obs=[observation({edition})],extra:RecordingObservation[]=[])=>applyTaggedRecording(t,
  recordingConsensus([t],[...obs,...extra])[0]!,proof({observations:obs}),[...obs,...extra]);
 it('accepts an explicitly tagged live recording among duplicate IDs in the same edition',()=>{
  const live=observation({version:'live, 1986-07-12',edition});
  const duplicate={...live,recordingId:b,edition:{...edition,trackId:'duplicate'}};
  const d=recordingConsensus([track],[live,duplicate])[0]!;
  expect(d.observation).toBeNull();expect(d.localEdition.state).toBe('known');
  expect(applyTaggedRecording(track,d,proof({observations:[live]}),[live,duplicate]).recordingId).toBe(a);
 });
 it('does not infer live compatibility from a different album or conflicting versions',()=>{
  const live=observation({version:'live',edition:{...edition,title:'Other'}});
  expect(run(track,[live]).recordingId).toBeNull();
  expect(run(track,[{...live,edition}],[observation({recordingId:b,edition})]).recordingId).toBeNull();
 });
 it('matches a session date only with matching local album, position, duration and date',()=>{
  const t={...track,title:'Song (Session 1 - February 1973)'};
  const o=observation({title:'Song (BBC session, February 1973, with DJ chatter)',edition});
  expect(run(t,[o]).recordingId).toBe(a);
  for(const modified of [{...o,edition:null},{...o,edition:{...edition,position:2}},{...o,durationMs:100000},
   {...o,title:'Song (BBC session, March 1973, with DJ chatter)'},{...o,title:'Song (BBC session, February 1974, with DJ chatter)'}]){
   expect(run(t,[modified]).recordingId).toBeNull();
  }
 });
 it('understands abbreviated years without confusing different concerts',()=>{
  const t={...track,title:"Song (March '74)"};
  const o=observation({version:'live, 1974-03-31: Venue',edition});
  expect(run(t,[o]).recordingId).toBe(a);
  expect(run(t,[{...o,version:'live, 1974-11-20: Venue'}]).recordingId).toBeNull();
 });
 it.each(['Song (Part II)','Song (Fast)','Song (Spanish version)','Song (Paris, June 1986)'])('preserves meaningful qualifiers: %s',title=>{
  expect(run({...track,title},[observation({edition})]).recordingId).toBeNull();
 });
 it('only removes with/performed-by annotations for explicitly credited guests',()=>{
  const t={...track,title:'Song (with Guest)'};
  expect(run(t,[observation({creditNames:['Guest']})]).recordingId).toBe(a);
  expect(run(t,[observation({creditNames:['Another Guest']})]).recordingId).toBeNull();
 });
 it('does not use a foreign compilation duration to override the local album',()=>{
  expect(run(track,[observation({edition,durationMs:100000}),observation({edition:{...edition,title:'Compilation'},durationMs:200000})]).reason).toBe('tag_duration_conflict');
 });
 it('recognizes original stereo studio mix without treating a remix as studio',()=>{
  expect(run(track,[observation({version:'original stereo studio mix'})]).recordingId).toBe(a);
  expect(run(track,[observation({version:'1993 radio mix'})]).recordingId).toBeNull();
 });
 it('retains a full-album conflict even if one disputed recording matches the tag',()=>{
  const d=recordingConsensus([track],[observation()])[0]!;
  d.albumConsensus={context:{albumId:'album',fingerprint:'hash'},releaseIds:['r1','r2'],groupId:'group',members:['file'],observations:[observation(),observation({recordingId:b})],conflict:true};
  expect(applyTaggedRecording(track,d,proof(),[observation()]).reason).toBe('tag_edition_conflict');
 });
});

describe('tag proof retains SQL edition provenance',()=>{
 it('retains release, group, disc, position and medium from the same read session',async()=>{
  let calls=0;
  const session={snapshot:{profile:'test',generation:'1',schema:31,sequence:'1'},query:async()=>{
   calls++;
   if(calls===1)return [{original:a,direct:1,redirect:null,target:null,target_redirect:false}];
   if(calls===2)return [{id:1,gid:a,name:'Song',comment:'live',length:200000,credited:true,names:['Artist']}];
   return [{recording:1,name:'Song',length:200000,release_id:'release',release_title:'Album',group_id:'group',live:true,track_id:'track',disc:2,position:3,medium_id:4,medium_title:'Concert'}];
  }};
  const result=await readTaggedRecordings(session as Parameters<typeof readTaggedRecordings>[0],1,[local]);
  expect(calls).toBe(3);
  expect(result[0]?.observations[0]?.edition).toBeNull();
  expect(result[0]?.observations[1]?.edition).toEqual({id:'release',title:'Album',groupId:'group',live:true,trackId:'track',disc:2,position:3,mediumId:4,mediumTitle:'Concert'});
 });
});
