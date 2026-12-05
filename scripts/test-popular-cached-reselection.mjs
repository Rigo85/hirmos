import assert from 'node:assert/strict';
import {prepareArtist,transactionDatabase} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {PopularRepository} from '../apps/api/dist/metadata/enrichment/popular-repository.js';

// Run on a disposable real-data database. Every mutation rolls back.
export async function testPopularCachedReselection(db){
 const a=(await db.query("SELECT source_id,remote_artist_id FROM catalog_artists WHERE name='ABBA' AND missing_since IS NULL")).rows[0];assert.ok(a);
 let checks=0;const rollback=new Error('rollback cached reselection test');
 for(const scenario of ['valid','expired','changed_provider','changed_identity']){
  try{await db.transaction(async tx=>{
   const scoped=transactionDatabase(tx),p=await prepareArtist(scoped,a.source_id,a.remote_artist_id,'metadata-en-sql-v4');
   await tx.query("UPDATE metadata_enrichment_evidence SET attempt_target_revision=$3::bigint-1 WHERE source_id=$1 AND remote_artist_id=$2 AND provider='listenbrainz' AND capability='popular'",[a.source_id,a.remote_artist_id,p.revision]);
   if(scenario==='expired')await tx.query("UPDATE metadata_enrichment_evidence SET positive_expires_at=clock_timestamp()-interval '1 day' WHERE source_id=$1 AND remote_artist_id=$2 AND provider='listenbrainz' AND capability='popular'",[a.source_id,a.remote_artist_id]);
   if(scenario==='changed_provider')await tx.query("UPDATE metadata_enrichment_evidence SET attempt_provider_revision=attempt_provider_revision-1 WHERE source_id=$1 AND remote_artist_id=$2 AND provider='listenbrainz' AND capability='popular'",[a.source_id,a.remote_artist_id]);
   if(scenario==='changed_identity')await tx.query("UPDATE metadata_enrichment_evidence SET positive_identity_hash=repeat('0',64) WHERE source_id=$1 AND remote_artist_id=$2 AND provider='listenbrainz' AND capability='popular'",[a.source_id,a.remote_artist_id]);
   const read=async()=> (await tx.query("SELECT context_key,positive,last_success_at::text,positive_expires_at::text,last_attempt_at::text,attempt_target_revision::text,attempt_provider_revision::text,positive_identity_hash FROM metadata_enrichment_evidence WHERE source_id=$1 AND remote_artist_id=$2 AND provider='listenbrainz' AND capability='popular'",[a.source_id,a.remote_artist_id])).rows[0];
   const before=await read(),repo=new PopularRepository(scoped);
   assert.equal(await repo.publish(p,before.context_key,['listenbrainz']),'retained');
   const result=await repo.reselectCached(p,before.context_key,['listenbrainz']);
   if(scenario==='valid'){
    assert.ok(['published','validated','already_observed'].includes(result));const current=await repo.read(p);assert.ok(current.selection.value.entries.some(e=>e.position===2));
    // The first repeat records previous_copy for a newly chosen copy; content is stable.
    assert.ok(['validated','already_observed'].includes(await repo.reselectCached(p,before.context_key,['listenbrainz'])));
    const after=await repo.read(p);assert.deepEqual(after.selection.value.trackIds,current.selection.value.trackIds);
    assert.deepEqual(after.selection.value.entries.map(e=>[e.position,e.value,e.reference]),current.selection.value.entries.map(e=>[e.position,e.value,e.reference]));
    assert.equal(await repo.reselectCached(p,before.context_key,['listenbrainz']),'already_observed');
   }else assert.equal(result,'retained');
   assert.deepEqual(await read(),before,'reselection must not refresh provider observation or expiry');checks++;
   throw rollback;
  });}catch(e){if(e!==rollback)throw e;}
 }
 return checks;
}
