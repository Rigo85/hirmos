// Faults run only inside the disposable schema created by test-popular-enrichment.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {RecordingIdentityRepository,recordingFingerprint,recordingCatalogColumns} from '../apps/api/dist/metadata/enrichment/recording-identity-repository.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {PopularRepository} from '../apps/api/dist/metadata/enrichment/popular-repository.js';
import {EnrichmentRepository} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {ListenBrainzMetadataProvider} from '../apps/api/dist/metadata/enrichment/listenbrainz-provider.js';
export async function testRecordingIdentities({db,fixture,policy,key,pass}){
 const d=fixture.decisions.find(d=>d.preferredId===fixture.testRecordingArtistId);assert.ok(d);
 const source=d.sourceId,artist=d.preferredId,records=new RecordingIdentityRepository(db),popular=new PopularRepository(db),repo=new EnrichmentRepository(db);
 const context=()=>prepareArtist(db,source,artist,policy);
 const row=async id=>(await db.query(`SELECT ${recordingCatalogColumns} FROM catalog_tracks WHERE source_id=$1 AND remote_track_id=$2`,[source,id])).rows[0];
 const link=async id=>(await db.query("SELECT revision::text,state FROM metadata_recording_identity_links WHERE source_id=$1 AND remote_track_id=$2 AND namespace='musicbrainz'",[source,id])).rows[0];
 async function input(s,action='confirm'){
  const p=await context(),t=await row(s.localCandidates[0].trackId),l=await link(t.remote_track_id);
  return {requestId:randomUUID(),sourceId:source,requestedId:artist,selectionRevision:policy,trackId:t.remote_track_id,
   expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedTrackFingerprint:recordingFingerprint(t),
   expectedLinkRevision:l?.revision??null,reference:{namespace:'musicbrainz',kind:'recording',id:s.recordingId},action,
   reviewer:'Controlled persistence test',reason:'Archived recording reference; test approval exercises mechanics, not production identity adjudication.',
   evidence:[{sha256:s.recordingBodySha256,reference:{namespace:'musicbrainz',kind:'recording',id:s.recordingId}}]};
 }
 const provider=new ListenBrainzMetadataProvider(()=>'offline-replay-token',async()=>Response.json(d.ranking));
 await repo.configureProvider({sourceId:source,provider:provider.id,configurationRevision:'test-recording-v1',capabilities:['popular'],fetchEnabled:true,allowedOrigins:['listenbrainz']},null);
 async function publish(){const p=await context(),observation=(await provider.observe({artist:p.context,capabilities:['popular'],languages:['es','en'],region:'US',providerRevision:'test-recording-v1',deadlineAt:Date.now()+10000}))[0];
  assert.equal(observation.result.status,'found');const a=await repo.begin(p,provider.id,'popular',key,p.revision,60000,true);assert.equal(a.status,'started');
  assert.equal(await repo.complete(a.ticket,observation,168),'applied');return popular.publish(p,key,[provider.id]);}
 const ids=async()=>(await popular.read(await context()))?.selection.value.trackIds??[];
 const supports=fixture.testRecordingMappings;assert.ok(supports.length>=2);
 const one=supports[0],two=supports[1],id=one.localCandidates[0].trackId;
 await db.query('DELETE FROM artist_top_songs_items WHERE source_id=$1 AND remote_artist_id=$2',[source,artist]);
 await db.query('DELETE FROM artist_top_songs_state WHERE source_id=$1 AND remote_artist_id=$2',[source,artist]);
 assert.equal(await publish(),'needs_review');assert.deepEqual(await ids(),[]);
 const review=await input(one),results=await Promise.all([records.review(review),records.review(review)]);
 assert.deepEqual(results.map(r=>r.status).sort(),['applied','replayed']);
 await assert.rejects(records.review({...review,reason:'Changed replay'}),/conflicts/);
 assert.equal(await publish(),'published');assert.deepEqual(await ids(),[id]);
 let selected=await popular.read(await context());assert.ok(selected.selection.value.coverage.unresolved>0);
 assert.equal(selected.selection.provenance.provider,'listenbrainz');
 pass('one reviewed recording can publish within a partial real ranking; replay is idempotent and altered replay conflicts');
 const durationInput=await input(one),localRow=await row(id);
 const edition={release:{namespace:'musicbrainz',kind:'release',id:'test-reviewed-release'},sha256:'a'.repeat(64),
  durationMs:localRow.duration_ms,disc:localRow.disc_number??1,position:localRow.track_number};
 await assert.rejects(records.review({...durationInput,editionDuration:edition}),/Invalid recording identity review/);
 durationInput.evidence.push({sha256:edition.sha256,reference:edition.release});
 await assert.rejects(records.review({...durationInput,editionDuration:{...edition,position:edition.position+1}}),/conflicts/);
 await assert.rejects(records.review({...durationInput,editionDuration:{...edition,durationMs:edition.durationMs+30000}}),/conflicts/);
 await records.review({...durationInput,editionDuration:edition});
 // A durable edition proof survives reload; removing it restores generic checking.
 const mismatch=structuredClone(d.ranking);const generic=mismatch.find(r=>r.recording_mbid===one.recordingId);
 generic.length=localRow.duration_ms+30000;
 const {parseListenBrainzRanking}=await import('../apps/api/dist/metadata/enrichment/listenbrainz-provider.js');
 const {resolveCatalogRanking}=await import('../apps/api/dist/metadata/enrichment/popular-resolution.js');
 assert.ok((await resolveCatalogRanking(db,(await context()).context,parseListenBrainzRanking(mismatch,d.externalArtist.id))).trackIds.includes(id));
 await records.review(await input(one));
 assert.ok(!(await resolveCatalogRanking(db,(await context()).context,parseListenBrainzRanking(mismatch,d.externalArtist.id))).trackIds.includes(id));
 pass('edition duration requires release hash, matching local disc/position/duration and a current reviewed recording; removing proof removes exemption');
 const bad=await input(two);await assert.rejects(records.review({...bad,expectedTrackFingerprint:'0'.repeat(64)}),/conflicts/);
 const foreign=(await db.query('SELECT remote_track_id FROM catalog_tracks WHERE source_id=$1 AND remote_artist_id<>$2 AND missing_since IS NULL LIMIT 1',[source,artist])).rows[0].remote_track_id;
 await assert.rejects(records.review({...bad,trackId:foreign,expectedTrackFingerprint:recordingFingerprint(await row(foreign))}),/conflicts/);
 await records.review(bad);assert.equal(await publish(),'published');assert.equal((await ids()).length,2);
 pass('stale evidence and foreign artist tracks cannot be approved; a second confirmed match extends the partial selection');
 // An unresolved provider row cannot remove an existing valid match.
 let p=await context();const observation=(await provider.observe({artist:p.context,capabilities:['popular'],languages:['es','en'],region:'US',providerRevision:'test-recording-v1',deadlineAt:Date.now()+10000}))[0];
 const entry=observation.result.value.entries.find(e=>e.recording.reference.value.id===one.recordingId);entry.issues.push('artist_credit_unconfirmed');
 let a=await repo.begin(p,provider.id,'popular',key,p.revision,60000,true);await repo.complete(a.ticket,observation,168);
 assert.equal(await popular.publish(p,key,[provider.id]),'needs_review');assert.equal((await ids()).length,2);
 await records.review(await input(one,'revoke'));assert.equal((await ids()).includes(id),false);
 await records.review(review);assert.equal((await link(id)).state,'revoked');
 assert.equal(await publish(),'published');assert.equal((await ids()).length,1);
 pass('partial refresh conserves prior valid songs; explicit revocation is immediate and replay cannot revive it');
 await records.review(await input(one));await publish();assert.equal((await ids()).includes(id),true);
 const original=await row(id);
 await db.query('UPDATE catalog_tracks SET last_seen_at=clock_timestamp() WHERE source_id=$1 AND remote_track_id=$2',[source,id]);
 assert.equal((await ids()).includes(id),true);
 await db.query('UPDATE catalog_tracks SET duration_ms=duration_ms+1 WHERE source_id=$1 AND remote_track_id=$2',[source,id]);
 await db.query('UPDATE catalog_tracks SET duration_ms=$3 WHERE source_id=$1 AND remote_track_id=$2',[source,id,original.duration_ms]);
 assert.equal((await ids()).includes(id),false);assert.equal((await link(id)).state,'needs_review');
 await records.review(await input(one));await publish();assert.equal((await ids()).includes(id),true);
 pass('routine observation preserves a review; local metadata A→B→A requires a new review and publication');
 const artists=new ArtistIdentityRepository(db);p=await context();const al=(await artists.links(source,artist,policy)).find(l=>l.namespace==='musicbrainz');
 const revoke={requestId:randomUUID(),sourceId:source,requestedId:artist,selectionRevision:policy,expectedTargetRevision:p.revision,
  expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:al.revision,reference:d.externalArtist,action:'revoke',reviewer:fixture.reviewer,reason:'Controlled revoke',evidence:[]};
 await artists.review(revoke);assert.equal((await ids()).includes(id),false);
 p=await context();const revoked=(await artists.links(source,artist,policy)).find(l=>l.namespace==='musicbrainz');
 await artists.review({...revoke,requestId:randomUUID(),expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,
  expectedLinkRevision:revoked.revision,action:'confirm',evidence:d.evidence});
 assert.equal((await ids()).includes(id),false);
 await records.review(await input(one));await publish();assert.equal((await ids()).includes(id),true);
 pass('revoking/reconfirming the artist does not revive recording reviews tied to the previous identity review');
}
