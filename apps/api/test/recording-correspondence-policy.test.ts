import {describe,it,expect} from 'vitest';
import {recordingConsensus,type RecordingObservation} from '../src/metadata/enrichment/recording-correspondence-policy.js';
const local={id:'compilation-track',title:'Song',durationMs:180000};
const observation=(extra:Partial<RecordingObservation>={}):RecordingObservation=>({recordingId:'recording-a',title:'Song',version:'',durationMs:180000,
 edition:{id:'unrelated-album',trackId:'remote-track',disc:4,position:12},...extra});
describe('artist-wide recording correspondence, without album restrictions',()=>{
 it('matches a single compilation track without an album name or local position',()=>{expect(recordingConsensus([local],[observation()])[0]?.recordingId).toBe('recording-a');});
 it('maps independent local copies without merging their IDs',()=>{
  const result=recordingConsensus([local,{...local,id:'single-track'}],[observation()]);expect(result.map(r=>r.trackId)).toEqual(['compilation-track','single-track']);expect(result.every(r=>r.recordingId==='recording-a')).toBe(true);
 });
 it('does not choose one of two compatible recordings by result order',()=>{
  const observations=[observation(),observation({recordingId:'recording-b'})];expect(recordingConsensus([local],observations)).toEqual(recordingConsensus([local],observations.reverse()));expect(recordingConsensus([local],observations)[0]?.reason).toBe('ambiguous_recording');
 });
 it('uses edition durations belonging to the same recording without requiring that album locally',()=>{
  const observations=[observation({edition:null,durationMs:170000}),observation()];expect(recordingConsensus([local],observations)[0]?.recordingId).toBe('recording-a');
 });
 it('chooses the same evidence after JSONB reorders object keys',()=>{
  const a=observation({durationMs:180500}),b=observation({durationMs:179000,edition:{id:'other',trackId:'remote-b',disc:1,position:1}});
  const reorder=(v:unknown):unknown=>Array.isArray(v)?v.map(reorder):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,reorder(x)])):v;
  expect(recordingConsensus([local],[a,b])).toEqual(recordingConsensus([local],reorder([b,a]) as RecordingObservation[]));
 });
 it('distinguishes Spanish and Italian titles and live/edit/mix performances',()=>{
  expect(recordingConsensus([{...local,title:'Laura no está'}],[observation({title:"Laura non c’è"})])[0]?.recordingId).toBeNull();
  for(const version of ['live','radio edit','remix'])expect(recordingConsensus([local],[observation({version})])[0]?.reason).toBe('version_conflict');
 });
 it('keeps unmatched titles and missing/conflicting durations explicit',()=>{
  expect(recordingConsensus([{...local,title:'Other'}],[observation()])[0]?.reason).toBe('no_title_evidence');
  expect(recordingConsensus([{...local,durationMs:0}],[observation()])[0]?.reason).toBe('duration_missing');
  expect(recordingConsensus([local],[observation({durationMs:190000})])[0]?.reason).toBe('duration_conflict');
 });
 it('treats punctuation/mastering as spelling differences, not translated songs',()=>{
  expect(recordingConsensus([{...local,title:'Tú (Remastered)'}],[observation({title:'Tu'})])[0]?.recordingId).toBe('recording-a');
 });
 it('confirms only a common ISRC shared by every compatible candidate, independent of order',()=>{
  const a=observation({isrcs:['USABC1200001']}),b=observation({recordingId:'recording-b',isrcs:['USABC1200001']});
  const first=recordingConsensus([local],[a,b])[0]!;expect(first.sharedIsrc).toBe('USABC1200001');expect(first.equivalentRecordings).toHaveLength(2);
  expect(recordingConsensus([local],[b,a])).toEqual(recordingConsensus([local],[a,b]));
  expect(recordingConsensus([local],[a,{...b,isrcs:[]}])[0]!.recordingId).toBeNull();
  expect(recordingConsensus([local],[a,{...b,isrcs:['USABC1200002']}])[0]!.recordingId).toBeNull();
  expect(recordingConsensus([local],[a,{...b,isrcs:['USABC1200001','USABC1200002']},observation({recordingId:'recording-c',isrcs:['USABC1200002']})])[0]!.recordingId).toBeNull();
 });
 it('cleans only documented spelling and annotation patterns while preserving versions and duration',()=>{
  for(const title of ['Song [Bonus Track]','Artist - Song','07-Song','Song (feat. Guest)','Song (feat. Guest) [Bonus Track]']){
   expect(recordingConsensus([{...local,title,artistNames:['Artist'],trackNumber:7}],[observation({creditNames:['Artist','Guest']})])[0]!.reason).toBe('confirmed');
  }
  expect(recordingConsensus([{...local,title:'07-Song',trackNumber:8}],[observation()])[0]!.recordingId).toBeNull();
  expect(recordingConsensus([{...local,title:'Other - Song',artistNames:['Artist']}],[observation()])[0]!.recordingId).toBeNull();
  expect(recordingConsensus([{...local,title:'Song (feat. Guest)'}],[observation({creditNames:['Artist','Stranger']})])[0]!.recordingId).toBeNull();
  expect(recordingConsensus([{...local,title:'Bueck Dich'}],[observation({title:'Bück Dich'})])[0]!.reason).toBe('confirmed');
  expect(recordingConsensus([{...local,title:'Song [Bonus Track] (Live)'}],[observation()])[0]!.recordingId).toBeNull();
  expect(recordingConsensus([{...local,title:'Song [Bonus Track]'}],[observation({durationMs:190000})])[0]!.reason).toBe('duration_conflict');
 });

});
