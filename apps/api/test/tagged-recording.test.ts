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
