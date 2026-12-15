import {describe,it,expect} from 'vitest';
import {completeEditionConsensus,type CompleteMedium} from '../src/metadata/enrichment/complete-edition-consensus.js';
import {localAlbumKey} from '../src/metadata/enrichment/local-edition-evidence.js';
import {recordingConsensus,type CorrespondenceTrack} from '../src/metadata/enrichment/recording-correspondence-policy.js';
const local=():CorrespondenceTrack[]=>[1,2,3].map(n=>({id:'local'+n,sourceId:'source',albumId:'album',fingerprint:String(n).repeat(64),artistConfirmed:true,title:'Song '+n,album:'Album (Remastered / Expanded Edition)',durationMs:200000,discNumber:1,trackNumber:n}));
const medium=(release='release',mediumId=1):CompleteMedium=>({releaseId:release,groupId:'group',album:'Album',mediumId,disc:1,title:'',trackCount:3,tracks:[1,2,3].map(n=>({recordingId:'recording'+n,title:'Song '+n,durationMs:200000,version:'',artistConfirmed:true,edition:{id:release,trackId:release+n,groupId:'group',mediumId,disc:1,position:n,title:'Album',live:false}}))});
describe('complete-edition consensus',()=>{
 it('recognizes only wholly neutral combined labels, idempotently',()=>{
  expect(localAlbumKey(local()[0]!.album!)).toBe('album');
  for(const suffix of ['Remastered / Live','Remastered / Spanish version','Expanded Edition / Demo','Remastered / Unknown','Remastered /'])expect(localAlbumKey('Album ('+suffix+')')).not.toBe('album');
  expect(localAlbumKey(localAlbumKey(local()[0]!.album!))).toBe('album');
 });
 it('keeps all compatible editions and agrees on each recording, independent of order',()=>{
  const a=medium(),b=medium('other',2),l=local();
  const result=completeEditionConsensus(l,[a,b]);expect(result.size).toBe(3);expect(result.get('local1')?.releaseIds).toEqual(['other','release']);expect(result.get('local1')?.conflict).toBe(false);
  expect(completeEditionConsensus([...l].reverse(),[b,a]).get('local1')?.context).toEqual(result.get('local1')?.context);
 });
 it('never manufactures consensus from a shorter filtered inventory or duplicate positions',()=>{
  const m=medium();m.tracks.pop();expect(completeEditionConsensus(local().slice(0,2),[m]).size).toBe(0);
  m.trackCount=2;m.tracks[1]!.edition!.position=1;expect(completeEditionConsensus(local().slice(0,2),[m]).size).toBe(0);
 });
 it('does not turn a 75 percent majority into an automatic assignment',()=>{
  const m=medium();m.tracks[2]!.title='Different';expect(completeEditionConsensus(local(),[m]).size).toBe(0);
 });
 it('does not choose an edition when the recordings disagree',()=>{
  const a=medium(),b=medium('other',2);b.tracks[0]!.recordingId='rival';
  expect(completeEditionConsensus(local(),[a,b]).get('local1')?.conflict).toBe(true);
  expect(recordingConsensus(local(),[...a.tracks,...b.tracks],local(),[a,b])[0]?.reason).toBe('album_consensus_conflict');
 });
 it('does not group homonymous local albums or external release groups',()=>{
  const l=local();l[2]!.albumId='different';expect(completeEditionConsensus(l,[medium()]).size).toBe(0);
  const a=medium(),b=medium('other',2);b.groupId='homonym';expect(completeEditionConsensus(local(),[a,b]).size).toBe(0);
 });
 it('retains independent evidence when a local album is incomplete',()=>{
  const l=local().slice(0,1),m=medium();expect(completeEditionConsensus(l,[m]).size).toBe(0);
  expect(recordingConsensus(l,m.tracks,l,[m])[0]?.recordingId).toBe('recording1');
 });
 it('does not use the neighbours when a credit is unconfirmed',()=>{
  const m=medium();m.tracks[1]!.artistConfirmed=false;expect(completeEditionConsensus(local(),[m]).size).toBe(0);
  const l=local();l[1]!.artistConfirmed=false;expect(completeEditionConsensus(l,[medium()]).size).toBe(0);
 });
 it.each(['Spanish version','re-recording','demo','remix','instrumental'])('rejects an explicit incompatible %s',version=>{
  const m=medium();m.tracks[1]!.version=version;expect(completeEditionConsensus(local(),[m]).size).toBe(0);
 });
 it('keeps live performances and can corroborate an unlabelled live edition',()=>{
  const l=local(),m=medium();l[1]!.title+=' (Live/Remastered)';m.tracks[1]!.version='live';expect(completeEditionConsensus(l,[m]).size).toBe(3);
  expect(completeEditionConsensus(local(),[m]).size).toBe(3);
  expect(completeEditionConsensus(l,[medium()]).size).toBe(0);
 });
 it('does not decide between studio and unlabelled live candidates',()=>{
  const a=medium(),b=medium('other',2);b.tracks[1]!.version='live';
  expect(completeEditionConsensus(local(),[a,b]).get('local2')?.conflict).toBe(true);
 });
 it('does not bypass missing duration, extra tracks or disc-number contradictions',()=>{
  for(const change of [(l:CorrespondenceTrack[])=>l[0]!.durationMs=0,(l:CorrespondenceTrack[])=>l[0]!.discNumber=2,(l:CorrespondenceTrack[])=>l.push({...l[0]!,id:'extra'})]){const l=local();change(l);expect(completeEditionConsensus(l,[medium()]).size).toBe(0);}
 });
 it('cannot combine discs of different editions and respects a structured medium',()=>{
  const l=local();l.forEach(t=>{t.album='Album (Disc 2: Concert)';t.discNumber=2;});
  const m=medium();m.disc=2;m.title='Concert';m.tracks.forEach(o=>o.edition!.disc=2);
  expect(completeEditionConsensus(l,[medium('other',2),m]).size).toBe(3);
  l[0]!.discNumber=1;expect(completeEditionConsensus(l,[m]).size).toBe(0);
 });
 it('does not override an explicit contradictory recording tag',()=>{
  const l=local();l[0]!.recordingId='explicit-other';expect(completeEditionConsensus(l,[medium()]).get('local1')?.conflict).toBe(true);
 });
 it('changes the dependency hash if a supporting member changes',()=>{
  const l=local(),a=completeEditionConsensus(l,[medium()]).get('local1')!;l[1]!.fingerprint='f'.repeat(64);
  expect(completeEditionConsensus(l,[medium()]).get('local1')!.context.fingerprint).not.toBe(a.context.fingerprint);
 });
});
