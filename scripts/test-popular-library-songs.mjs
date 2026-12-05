import assert from 'node:assert/strict';
import {resolveCatalogRanking,validPopularIds} from '../apps/api/dist/metadata/enrichment/popular-resolution.js';
import {EnrichmentRepository} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {PopularRepository} from '../apps/api/dist/metadata/enrichment/popular-repository.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';

export async function testPopularLibrarySongs(db){
 const source=(await db.query('SELECT id FROM music_sources WHERE enabled')).rows[0].id;
 let checks=0;
 for(const name of ['Queen','Bon Jovi','Dio','Santana','David "Rock" Feinstein','Soda Stereo']){
  const a=(await db.query('SELECT remote_artist_id FROM catalog_artists WHERE source_id=$1 AND name=$2 AND missing_since IS NULL',[source,name])).rows[0];assert.ok(a);
  const p=await prepareArtist(db,source,a.remote_artist_id,'metadata-en-sql-v4');
  const e=(await db.query("SELECT positive,context_key FROM metadata_enrichment_evidence WHERE source_id=$1 AND remote_artist_id=$2 AND provider='listenbrainz' AND capability='popular'",[source,a.remote_artist_id])).rows[0];
  const selection=(await db.query("SELECT selected FROM metadata_enrichment_selections WHERE source_id=$1 AND remote_artist_id=$2 AND capability='popular'",[source,a.remote_artist_id])).rows[0]?.selected;
  const r=await resolveCatalogRanking(db,p.context,e.positive.value,selection?.value.trackIds??[]);
  assert.equal(r.policy,'popular-library-song-v4');assert.ok(r.trackIds.length);
  const wanted={'Queen':1,'Bon Jovi':1,'Dio':1,'Santana':5,'David "Rock" Feinstein':4,'Soda Stereo':1}[name];assert.ok(r.matches.some(m=>m.position===wanted&&m.localTrackId),name+' required hit');
  const receipt=await new EnrichmentRepository(db).begin(p,'listenbrainz','popular',e.context_key,p.revision,60000,true);assert.equal(receipt.status,'started');await new EnrichmentRepository(db).complete(receipt.ticket,{capability:'popular',result:{status:'found',...e.positive}},168);
  const input=JSON.stringify(e.positive.value),decision=await new PopularRepository(db).publish(p,e.context_key,['listenbrainz']);assert.ok(['published','validated','already_observed'].includes(decision),name+': '+decision);
  const published=(await new PopularRepository(db).read(p)).selection.value;
  assert.ok(published.trackIds.length);assert.equal(published.trackIds.length,new Set(published.trackIds).size);
  assert.deepEqual(published.trackIds,published.entries.map(e=>e.trackId));
  let last=0;for(const entry of published.entries){const original=e.positive.value.entries.find(v=>v.position===entry.position);assert.ok(original);assert.ok(entry.position>last);last=entry.position;assert.equal(entry.value,original.value);assert.deepEqual(entry.reference,original.recording.reference);}
  assert.equal(JSON.stringify(e.positive.value),input);checks++;
  const fallback=published.entries.find(e=>e.proof.songSelection);
  if(!fallback)continue;
  const isolated={...published,trackIds:[fallback.trackId],entries:[fallback]};assert.equal((await validPopularIds(db,p.context,isolated)).size,1);
  const rollback=new Error('rollback fixture');
  async function mutate(action,verify){try{await db.transaction(async tx=>{await action(tx);await verify(tx);throw rollback;});}catch(e){if(e!==rollback)throw e;}}
  await mutate(tx=>tx.query('UPDATE catalog_tracks SET title=title||\' changed\' WHERE source_id=$1 AND remote_track_id=$2',[source,fallback.trackId]),async tx=>assert.equal((await validPopularIds(tx,p.context,isolated)).size,0));checks++;
  const missing=structuredClone(isolated);missing.entries[0].proof.songSelection.evidenceSha256='0'.repeat(64);assert.equal((await validPopularIds(db,p.context,missing)).size,0);checks++;
  assert.equal((await validPopularIds(db,{...p.context,confirmedIdentities:[]},isolated)).size,0);checks++;
  const linked=(await db.query('SELECT review_id FROM metadata_recording_identity_links WHERE source_id=$1 AND remote_track_id=$2',[source,fallback.trackId])).rows[0];
  if(linked){await mutate(tx=>tx.query("UPDATE metadata_recording_identity_links SET state='revoked' WHERE source_id=$1 AND remote_track_id=$2",[source,fallback.trackId]),async tx=>{assert.equal((await validPopularIds(tx,p.context,isolated)).size,0);assert.ok(!(await resolveCatalogRanking(tx,p.context,e.positive.value)).trackIds.includes(fallback.trackId));});checks++;}
 }
 console.log(JSON.stringify({checks,passed:true,realData:true}));return checks;
}
