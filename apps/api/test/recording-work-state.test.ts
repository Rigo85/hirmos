import {describe,it,expect} from 'vitest';
import {recordingWorkOutcome,type RecordingWorkState} from '../src/scrobbling/recording-work-state.js';
const ready:RecordingWorkState={sourceEnabled:true,paused:false,identityPending:false,identityAvailable:true,
 identityConfigured:true,fresh:true,scanExists:true,error:null,attempts:1,localFailures:0};
describe('optional recording metadata wait',()=>{
 it('uses current evidence without waiting, including paused acquisition',()=>{
  expect(recordingWorkOutcome(ready)).toBeNull();expect(recordingWorkOutcome({...ready,paused:true})).toBeNull();
  expect(recordingWorkOutcome({...ready,identityPending:true})).toBeNull();
  expect(recordingWorkOutcome({...ready,identityBlocked:true})).toBeNull();
 });
 it('waits for actual identity work even before a scan row exists',()=>{
  expect(recordingWorkOutcome({...ready,fresh:false,scanExists:false,identityAvailable:false,identityPending:true})).toEqual({outcome:'identity_pending',temporary:true});
 });
 it('does not wait for a terminal missing identity',()=>{
  expect(recordingWorkOutcome({...ready,fresh:false,identityAvailable:false,error:'identity_unavailable'})).toEqual({outcome:'identity_unavailable',temporary:false});
 });
 it('waits when recovered identity will reopen its scan on the next sweep',()=>{
  expect(recordingWorkOutcome({...ready,fresh:false,error:'identity_unavailable'})).toEqual({outcome:'recording_scan_pending',temporary:true});
 });
 it.each([{paused:true,outcome:'metadata_paused'},{error:'identity-review',outcome:'identity_review_required'},
  {identityBlocked:true,outcome:'identity_dependency_blocked'},
  {attempts:6,outcome:'recording_scan_exhausted'},{localFailures:20,outcome:'recording_scan_exhausted'},
  {sourceEnabled:false,outcome:'source_disabled'},{error:'not-ready',outcome:'recording_configuration_required'},
  {error:'invalid-data',outcome:'recording_scan_invalid'}])('does not mistake a hold for a running job: %j',({outcome,...extra})=>{
  expect(recordingWorkOutcome({...ready,fresh:false,...extra})).toEqual({outcome,temporary:false});
 });
 it('keeps finite delivery waiting for pending work and transient SQL failure',()=>{
  for(const error of [null,'busy','maintenance','local_deferred','generation-changed'])
   expect(recordingWorkOutcome({...ready,fresh:false,error})).toEqual({outcome:'recording_scan_pending',temporary:true});
 });
});
