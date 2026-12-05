// Mechanics and faults over a real catalog, inside the caller's disposable schema.
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {RecordingIdentityRepository,recordingCatalogColumns,recordingFingerprint} from '../apps/api/dist/metadata/enrichment/recording-identity-repository.js';
import {EnrichmentRepository} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {PopularRepository} from '../apps/api/dist/metadata/enrichment/popular-repository.js';
export async function testPopularSongSelection({db,fixture,policy,key,pass}){
 const d=fixture.decisions.find(d=>d.preferredId===fixture.testSongArtistId);assert.ok(d);
 const source=d.sourceId,artist=d.preferredId,repo=new EnrichmentRepository(db),popular=new PopularRepository(db),reviews=new RecordingIdentityRepository(db);
 const mappings=fixture.testSongMappings;assert.ok(mappings.length>10);
 const sameRecording=mappings.find(m=>mappings.some(n=>n.trackId!==m.trackId&&n.recordingId===m.recordingId));assert.ok(sameRecording);
 const copies=mappings.filter(m=>m.recordingId===sameRecording.recordingId);
 const performance=mappings.find(m=>m.songReference.id!==sameRecording.songReference.id&&mappings.some(n=>n.recordingId!==m.recordingId&&n.songReference.id===m.songReference.id));assert.ok(performance);
 const versions=mappings.filter(m=>m.songReference.id===performance.songReference.id).filter((m,i,all)=>all.findIndex(n=>n.recordingId===m.recordingId)===i).slice(0,2);
 assert.equal(versions.length,2);
 const chosen=[...copies,...versions],p=()=>prepareArtist(db,source,artist,policy);
 const row=async id=>(await db.query(`SELECT ${recordingCatalogColumns} FROM catalog_tracks WHERE source_id=$1 AND remote_track_id=$2`,[source,id])).rows[0];
 const snapshot=async()=>createHash('sha256').update(JSON.stringify((await db.query('SELECT to_jsonb(t) t FROM catalog_tracks t ORDER BY remote_track_id')).rows)).digest('hex');
 const before=await snapshot();
 async function review(m,extra={}){
  const ctx=await p(),t=await row(m.trackId),current=(await db.query("SELECT revision::text FROM metadata_recording_identity_links WHERE source_id=$1 AND remote_track_id=$2 AND namespace='musicbrainz'",[source,m.trackId])).rows[0];
  return {requestId:randomUUID(),sourceId:source,requestedId:artist,selectionRevision:policy,trackId:m.trackId,
   expectedTargetRevision:ctx.revision,expectedIdentityRevision:ctx.context.identityRevision,expectedTrackFingerprint:recordingFingerprint(t),
   expectedLinkRevision:current?.revision??null,reference:{namespace:'musicbrainz',kind:'recording',id:m.recordingId},action:'confirm',
   reviewer:'Controlled grouping test',reason:'Real archived recording/work relationship; isolated publication mechanics only.',
   evidence:m.evidence,songReference:m.songReference,...extra};
 }
 const invalid=await review(chosen[0],{evidence:[chosen[0].evidence[0]]});
 await assert.rejects(reviews.review(invalid),/Invalid recording identity review/);
 for(const m of chosen)await reviews.review(await review(m));
 pass('song relationships require reviewed work evidence and reuse artist/fingerprint/revision authorization');
 const provider='song-test';await repo.configureProvider({sourceId:source,provider,configurationRevision:'v1',capabilities:['popular'],fetchEnabled:true,allowedOrigins:['lab-local']},null);
 const entries=[];
 for(const m of [copies[0],...versions]){const t=await row(m.trackId);entries.push({position:entries.length+1,value:100-entries.length,issues:[],recording:{
  reference:{kind:'external',value:{namespace:'musicbrainz',kind:'recording',id:m.recordingId}},title:t.title,durationMs:t.duration_ms,album:t.album_name,
  credits:[{name:null,reference:d.externalArtist}],version:{status:'unverified',description:null}}});}
 const ranking={context:{metric:'controlled-order',unit:'listens',population:'lab',period:null,region:null,limit:null,hasMore:false},entries};
 async function publish(value=ranking,result=null){
  const ctx=await p(),ticket=await repo.begin(ctx,provider,'popular',key,ctx.revision,60000,true);
  assert.equal(ticket.status,'started');await repo.complete(ticket.ticket,{capability:'popular',result:result??{status:'found',value,provenance:{provider,
   observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['lab-local'],evidence:['controlled-publication']},attribution:[],persistence:'allowed'}}},168);
  return popular.publish(ctx,key,[provider]);
 }
 // Clean only this artist's projection inside the disposable schema.
 await db.query('DELETE FROM artist_top_songs_items WHERE source_id=$1 AND remote_artist_id=$2',[source,artist]);
 await db.query('DELETE FROM artist_top_songs_state WHERE source_id=$1 AND remote_artist_id=$2',[source,artist]);
 assert.equal(await publish(),'published');let selected=(await popular.read(await p())).selection;
 assert.equal(selected.value.trackIds.length,2);assert.equal(selected.value.coverage.represented,1);
 assert.equal(selected.value.entries[1].position,2);assert.equal(selected.value.entries[1].value,99);
 assert.deepEqual(selected.value.entries[0].choice.representedTrackIds,copies.map(m=>m.trackId).sort());
 const first=selected.value.trackIds[0];assert.equal(await snapshot(),before);
 assert.ok(['validated','already_observed'].includes(await publish()));
 assert.equal((await popular.read(await p())).selection.value.trackIds[0],first);
 const firstMapping=chosen.find(m=>m.trackId===first);await reviews.review(await review(firstMapping,{reason:'Refined edition evidence, same confirmed recording and song.'}));
 assert.equal((await popular.read(await p())).selection.value.trackIds[0],first);
 pass('real copies and separate performances occupy one slot per song, keep original rank/value, and leave the catalog intact');
 const partial=structuredClone(ranking);partial.entries.push({...structuredClone(partial.entries[0]),position:4,
  recording:{...partial.entries[0].recording,reference:{kind:'external',value:{namespace:'musicbrainz',kind:'recording',id:'unresolved'}}}});
 partial.entries.at(-1).issues=['artist_credit_unconfirmed'];
 assert.ok(['published','validated'].includes(await publish(partial)));
 // Changing the best available performance legitimately represents the old one.
 const reordered=structuredClone(partial);[reordered.entries[1],reordered.entries[2]]=[reordered.entries[2],reordered.entries[1]];
 reordered.entries.forEach((e,i)=>e.position=i+1);assert.equal(await publish(reordered),'published');
 selected=(await popular.read(await p())).selection;assert.equal(selected.value.trackIds[1],versions[1].trackId);
 const outside=structuredClone(partial);outside.entries.splice(2,1); // Old chosen performance is no longer in the ranking window.
 assert.equal(await publish(outside),'published');assert.equal((await popular.read(await p())).selection.value.trackIds[1],versions[0].trackId);
 await publish(reordered);selected=(await popular.read(await p())).selection;
 // An unrelated unresolved song still prevents partial replacement.
 const broken=structuredClone(reordered);broken.entries[0].issues=['artist_credit_unconfirmed'];
 assert.equal(await publish(broken),'needs_review');assert.deepEqual((await popular.read(await p())).selection,selected);
 await publish(null,{status:'failed',reason:'temporary',retryAt:null});assert.deepEqual((await popular.read(await p())).selection,selected);
 pass('verified representation changes survive unrelated ambiguity; missing unrelated songs and network errors preserve the prior selection');
 const revoked=versions[1];await reviews.review(await review(revoked,{action:'revoke'}));
 assert.equal((await popular.read(await p())).selection.value.trackIds.includes(revoked.trackId),false);
 // Current selection is versioned; a stale context cannot publish after a review.
 const stale=await p();await reviews.review(await review(revoked));
 await assert.rejects(popular.publish(stale,key,[provider]),/Metadata catalog context changed/);
 await publish();const current=(await popular.read(await p())).selection;
 assert.equal(current.value.trackIds.includes(revoked.trackId),false); // Earlier ranked performance wins again.
 assert.equal(await snapshot(),before);
 pass('revocation hides the selected proof immediately, re-review invalidates stale publication, and no source track is rewritten');
}
