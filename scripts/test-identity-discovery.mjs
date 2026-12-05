// Real catalog; controlled provider evidence only in a disposable test schema.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist,CatalogContextChanged} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {identityCatalog,publishArtistIdentity} from '../apps/api/dist/metadata/enrichment/artist-identity-publication.js';
import {EnrichmentRepository} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {correctArtistIdentity} from '../apps/api/dist/metadata/enrichment/artist-identity-correction.js';
import {PostgresArtistSearchProgress} from '../apps/api/dist/metadata/enrichment/artist-search-progress.js';
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema=`hirmos_discovery_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href),policy='discovery-test-v1',repo=new EnrichmentRepository(db);
const tables=['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members','catalog_sync_runs','background_jobs'];
let checks=0;const pass=t=>{checks++;console.log(`PASS ${t}`);};
try{
 for(const t of tables){await db.query(`CREATE TABLE ${schema}.${t} (LIKE public.${t} INCLUDING ALL)`);if(t!=='background_jobs')await db.query(`INSERT INTO ${schema}.${t} OVERRIDING SYSTEM VALUE SELECT * FROM public.${t}`);}
 for(const f of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql','0036_metadata_automatic_identity_invalidation.sql','0037_metadata_identity_input_fence.sql','0038_metadata_identity_track_positions.sql','0040_metadata_artist_search_progress.sql','0041_metadata_identity_corrections.sql','0042_metadata_catalog_identity.sql','0043_metadata_sql_identity.sql','0044_metadata_review_reports.sql'])
  await db.transaction(tx=>tx.query(readFileSync(new URL(`../database/migrations/${f}`,import.meta.url),'utf8')));
 const baseline=async()=>Object.fromEntries(await Promise.all(tables.filter(t=>t!=='background_jobs').map(async t=>[t,
  createHash('sha256').update(JSON.stringify((await db.query(`SELECT row_to_json(t) value FROM ${t} t ORDER BY to_jsonb(t)::text`)).rows)).digest('hex')])));
 const before=await baseline(),united=(await db.query('SELECT source_id,remote_artist_id FROM canonical_artist_members WHERE preferred_for_navigation LIMIT 1')).rows[0];
 const source=united.source_id,id=united.remote_artist_id,prepare=id=>prepareArtist(db,source,id,policy);
 const p0=await prepare(id),alias=p0.context.memberIds.find(x=>x!==id);assert.ok(alias);
 const catalog=await identityCatalog(db,p0);assert.ok(catalog.length>5);
 assert.equal(catalog.length,(await db.query('SELECT count(*)::int n FROM catalog_tracks WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) AND missing_since IS NULL',[source,p0.context.memberIds])).rows[0].n);
 assert.deepEqual(await identityCatalog(db,await prepare(alias)),catalog);pass('complete real artist union is the same from either alias and matches the source count');
 const makeEvidence=async(p,external=randomUUID())=>[{reference:{namespace:'musicbrainz',kind:'artist',id:external},name:p.context.name,aliases:p.context.aliases,
  corroboration:{comparisonComplete:true,documents:[{url:'https://example.invalid/controlled-test-evidence',sha256:'a'.repeat(64)}],
   reciprocalReferences:[{namespace:'wikidata',kind:'artist',id:`Q${Math.floor(Math.random()*100000)+1}`}],
   recordings:[],catalog:{checkedTrackIds:(await identityCatalog(db,p)).map(t=>t.id),matches:[],exhausted:true}}}];
 const proof=await makeEvidence(p0),events=[];
 await repo.configureProvider({sourceId:source,provider:'discovery-test',configurationRevision:'v1',capabilities:['identity'],fetchEnabled:true,allowedOrigins:['test']},null);
 let providerAction=async()=>{};
 const coordinator=new EnrichmentCoordinator(db,async()=>({id:'discovery-test',capabilities:['identity'],observe:async r=>{
  assert.ok(r.identityCatalog.length>0);await providerAction();return [{capability:'identity',result:{status:'found',value:proof,provenance:{provider:'discovery-test',
   observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['test'],evidence:[]},attribution:[],persistence:'allowed'}}}];
 }}),{revision:policy,providerOrder:[],identityProviders:['discovery-test']},e=>events.push(e));
 await coordinator.enqueue(source,alias,'discovery-test');await coordinator.runNext('identity-test');
 assert.equal(events.at(-1).outcome,'completed');assert.deepEqual(events.at(-1).identity,{status:'confirmed',reason:'artist-catalog-v4',links:2});
 assert.equal((await db.query('SELECT count(*)::int n FROM metadata_artist_identity_reviews')).rows[0].n,2);
 const persisted=await new ArtistIdentityRepository(db).links(source,id,policy);assert.equal(persisted.length,2);
 assert.deepEqual(await baseline(),before);pass('coordinator atomically confirms two references and leaves catalog, tracks and union byte-equivalent');
 await coordinator.enqueue(source,id,'discovery-test');await coordinator.runNext('identity-test');
 assert.equal(events.at(-1).outcome,'not_due');assert.equal((await db.query('SELECT count(*)::int n FROM metadata_artist_identity_reviews')).rows[0].n,2);
 pass('repeat job does not duplicate audit or issue another provider request');
 const options=(await db.query(`SELECT remote_artist_id FROM catalog_tracks WHERE source_id=$1 AND remote_artist_id<>ALL($2::text[]) AND missing_since IS NULL
  GROUP BY remote_artist_id HAVING count(DISTINCT title)>=10 ORDER BY count(*) DESC LIMIT 4`,[source,p0.context.memberIds])).rows;
 const other=options[0].remote_artist_id,otherP=await prepare(other),collision=await makeEvidence(otherP,proof[0].reference.id);
 assert.equal((await publishArtistIdentity(db,otherP,collision)).reason,'external_identity_already_assigned');
 assert.equal((await new ArtistIdentityRepository(db).links(source,other,policy)).length,0);pass('same external identity cannot silently merge another local artist');
 const rollbackP=await prepare(other),rollbackProof=await makeEvidence(rollbackP);
 const failing={...db,transaction:fn=>db.transaction(tx=>fn({query:async(sql,args)=>{const result=await tx.query(sql,args);
  if(sql.includes('INSERT INTO metadata_artist_identity_links'))throw Error('injected failure after link');return result;}}))};
 const epoch=(await db.query('SELECT revision::text FROM metadata_enrichment_revisions WHERE source_id=$1',[source])).rows[0].revision;
 await assert.rejects(publishArtistIdentity(failing,rollbackP,rollbackProof),/injected failure/);
 assert.equal((await new ArtistIdentityRepository(db).links(source,other,policy)).length,0);
 assert.equal((await db.query('SELECT revision::text FROM metadata_enrichment_revisions WHERE source_id=$1',[source])).rows[0].revision,epoch);
 pass('failure after first link rolls back every reference, audit and catalog revision');
 const manualP=await prepare(other),manualProof=await makeEvidence(manualP),identities=new ArtistIdentityRepository(db),reference=manualProof[0].reference;
 const review=async(action)=>{const p=await prepare(other),links=await identities.links(source,other,policy);return identities.review({requestId:randomUUID(),sourceId:source,requestedId:other,
  selectionRevision:policy,expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:links.find(l=>l.namespace===reference.namespace)?.revision??null,
  reference,action,reviewer:'manual-test',reason:'Explicit test decision',evidence:[{sha256:'b'.repeat(64),reference,localTrackIds:[]}]});};
 await review('confirm');await review('revoke');
 assert.equal((await publishArtistIdentity(db,await prepare(other),manualProof)).reason,'existing_decision');
 assert.equal((await identities.links(source,other,policy))[0].state,'revoked');pass('automatic discovery cannot revive a manual revocation');
 const freshness=async()=>(await db.query("SELECT last_attempt_at,last_success_at,next_attempt_at,positive FROM metadata_enrichment_evidence WHERE provider='discovery-test'")).rows;
 const freshnessBefore=await freshness();
 await coordinator.enqueue(source,id,'discovery-test');await coordinator.runNext('identity-test');
 assert.equal(events.at(-1).outcome,'not_due');pass('another artist identity change does not bypass this artist input cache');
 assert.deepEqual(await freshness(),freshnessBefore);
 const acknowledged=(await db.query(`SELECT e.attempt_target_revision=t.revision ok FROM metadata_enrichment_evidence e
   JOIN metadata_enrichment_targets t USING(source_id,remote_artist_id) WHERE e.provider='discovery-test'`)).rows;
 assert.ok(acknowledged.every(r=>r.ok));
 await coordinator.enqueueDue(['discovery-test']);
 assert.equal((await db.query("SELECT status FROM background_jobs WHERE payload->>'provider'='discovery-test' AND payload->>'remoteId'=$1",[id])).rows[0].status,'completed');
 // The sweep also discovered other artists; keep the remaining existing scenarios scoped.
 await db.query("UPDATE background_jobs SET status='completed' WHERE payload->>'provider'='discovery-test' AND payload->>'remoteId'<>$1",[id]);
 pass('unchanged identity acknowledges target revision once; next sweep skips it without renewing freshness');
 // Also verify the negative result, which has no positive identity hash.
 let negativeCalls=0;
 await repo.configureProvider({sourceId:source,provider:'discovery-negative',configurationRevision:'v1',capabilities:['identity'],fetchEnabled:true,allowedOrigins:[]},null);
 const negative=new EnrichmentCoordinator(db,async()=>({id:'discovery-negative',capabilities:['identity'],observe:async()=>{
  negativeCalls++;return [{capability:'identity',result:{status:'unresolved',reason:'incomplete'}}];
 }}),{revision:policy,providerOrder:[],identityProviders:['discovery-negative'],identityRetryHours:48});
 await negative.enqueue(source,id,'discovery-negative');await negative.runNext('negative-test');assert.equal(negativeCalls,1);
 await db.query("UPDATE metadata_enrichment_revisions SET revision=revision+1 WHERE source_id=$1",[source]);
 await negative.enqueue(source,id,'discovery-negative');await negative.runNext('negative-test');assert.equal(negativeCalls,1);
 pass('unresolved results also retain their TTL across unrelated source generations');
 const negativeHours=Number((await db.query("SELECT extract(epoch FROM next_attempt_at-last_attempt_at)/3600 hours FROM metadata_enrichment_evidence WHERE provider='discovery-negative'")).rows[0].hours);
 assert.ok(negativeHours>=47.9&&negativeHours<=54.1);pass('operator-configured semantic retry cadence reaches durable scheduling');
 await repo.configureProvider({sourceId:source,provider:'discovery-placeholder',configurationRevision:'v1',capabilities:['identity'],fetchEnabled:true,allowedOrigins:[]},null);
 const placeholder=new EnrichmentCoordinator(db,async()=>({id:'discovery-placeholder',capabilities:['identity'],observe:async()=>[
  {capability:'identity',result:{status:'unresolved',reason:'placeholder'}}]}),{revision:policy,providerOrder:[],identityProviders:['discovery-placeholder']});
 await placeholder.enqueue(source,id,'discovery-placeholder');await placeholder.runNext('placeholder-test');
 assert.equal((await db.query("SELECT next_attempt_at='infinity'::timestamptz stopped FROM metadata_enrichment_evidence WHERE provider='discovery-placeholder'")).rows[0].stopped,true);
 pass('placeholder waits for changed input, policy or manual action instead of weekly network probes');
 // Candidate retrieval is not a confirmed identity and cannot impose a 30-day TTL.
 await repo.configureProvider({sourceId:source,provider:'discovery-candidates',configurationRevision:'v1',capabilities:['identity'],fetchEnabled:true,allowedOrigins:['test']},null);
 const candidateOnly=new EnrichmentCoordinator(db,async()=>({id:'discovery-candidates',capabilities:['identity'],observe:async r=>{
  const p=await prepare(r.artist.preferredId),evidence=await makeEvidence(p);evidence.push({...structuredClone(evidence[0]),reference:{namespace:'musicbrainz',kind:'artist',id:randomUUID()}});
  return [{capability:'identity',result:{status:'found',value:evidence,provenance:{provider:'discovery-candidates',observedAt:new Date().toISOString(),origin:{certainty:'declared',providers:['test'],evidence:[]},attribution:[],persistence:'allowed'}}}];
 }}),{revision:policy,providerOrder:[],identityProviders:['discovery-candidates']});
 await candidateOnly.enqueue(source,options[2].remote_artist_id,'discovery-candidates');await candidateOnly.runNext('candidates-test');
 const pendingEvidence=(await db.query("SELECT last_outcome,last_reason,positive IS NOT NULL kept,extract(epoch FROM next_attempt_at-last_attempt_at)/3600 hours FROM metadata_enrichment_evidence WHERE provider='discovery-candidates'")).rows[0];
 assert.equal(pendingEvidence.last_outcome,'unresolved');assert.equal(pendingEvidence.last_reason,'no-evidence');assert.equal(pendingEvidence.kept,true);
 assert.ok(Number(pendingEvidence.hours)>167.9&&Number(pendingEvidence.hours)<174.1);pass('unconfirmed candidates retain evidence but retry after 7 days, not a positive identity TTL');
 const pendingId=options[1].remote_artist_id,staleP=await prepare(pendingId),staleProof=await makeEvidence(staleP),tracks=await identityCatalog(db,staleP);
 await db.query('UPDATE catalog_tracks SET title=title||$3 WHERE source_id=$1 AND remote_track_id=$2',[source,tracks[0].id,' test']);
 await assert.rejects(publishArtistIdentity(db,staleP,staleProof),CatalogContextChanged);
 await db.query('UPDATE catalog_tracks SET title=$3 WHERE source_id=$1 AND remote_track_id=$2',[source,tracks[0].id,tracks[0].title]);
 assert.equal((await identities.links(source,pendingId,policy)).length,0);pass('a catalog change during HTTP rejects captured evidence even after A to B to A');
 const ambiguous=await prepare(pendingId),a=await makeEvidence(ambiguous),b=await makeEvidence(ambiguous);
 assert.equal((await publishArtistIdentity(db,ambiguous,[...a,...b])).reason,'no-evidence');
 assert.equal((await identities.links(source,pendingId,policy)).length,0);pass('two supported homonyms stay pending');
 await db.query('UPDATE catalog_tracks SET last_seen_at=last_seen_at,missing_syncs=missing_syncs WHERE source_id=$1',[source]);
 assert.ok((await identities.links(source,id,policy)).every(l=>l.state==='confirmed'));
 pass('routine full catalog upserts do not invalidate automatic evidence');
 const positionId=options[3].remote_artist_id,positionP=await prepare(positionId),positionProof=await makeEvidence(positionP);
 assert.equal((await publishArtistIdentity(db,positionP,positionProof)).status,'confirmed');
 const supportId=(await identityCatalog(db,await prepare(positionId)))[0].id;
 const original=(await db.query('SELECT track_number,disc_number FROM catalog_tracks WHERE source_id=$1 AND remote_track_id=$2',[source,supportId])).rows[0];
 await db.query('UPDATE catalog_tracks SET track_number=COALESCE(track_number,0)+1 WHERE source_id=$1 AND remote_track_id=$2',[source,supportId]);
 assert.ok((await identities.links(source,positionId,policy)).every(l=>l.state==='confirmed'));
 await db.query('UPDATE catalog_tracks SET track_number=$3 WHERE source_id=$1 AND remote_track_id=$2',[source,supportId,original.track_number]);
 assert.ok((await identities.links(source,positionId,policy)).every(l=>l.state==='confirmed'));pass('position edits do not invalidate an artist lookup independent of tracks');
 const solo=(await db.query(`SELECT remote_artist_id FROM catalog_tracks WHERE source_id=$1 AND missing_since IS NULL AND track_number>0
  GROUP BY remote_artist_id HAVING count(*)=1 ORDER BY remote_artist_id LIMIT 1`,[source])).rows[0];
 const soloP=await prepare(solo.remote_artist_id),soloCatalog=await identityCatalog(db,soloP),soloProof=await makeEvidence(soloP);
 // One compilation track with no recording/release evidence is enough to exist
 // in the catalog; its artist lookup does not depend on that song's metadata.
 const t=soloCatalog.find(t=>t.trackNumber>0);
 assert.equal((await publishArtistIdentity(db,soloP,soloProof)).status,'confirmed');
 await db.query('UPDATE catalog_tracks SET title=title||$3,disc_number=COALESCE(disc_number,1)+1 WHERE source_id=$1 AND remote_track_id=$2',[source,t.id,' changed']);
 assert.ok((await identities.links(source,soloP.artistId,policy)).every(l=>l.state==='confirmed'));
 await db.query('UPDATE catalog_tracks SET title=$3,disc_number=$4 WHERE source_id=$1 AND remote_track_id=$2',[source,t.id,t.title,t.discNumber]);
 pass('single compilation track publishes without song evidence and edits cannot invalidate that independent lookup');
 // Old reviews keep their actual dependencies; migration must not invent new
 // provenance or silently convert legacy track proofs to name-only reviews.
 const installLegacyProof=async(artistId,trackId,usesTrackPosition)=>{
  for(const link of await identities.links(source,artistId,policy)){
   const current=await prepare(artistId);
   await identities.review({requestId:randomUUID(),sourceId:source,requestedId:artistId,selectionRevision:policy,
    expectedTargetRevision:current.revision,expectedIdentityRevision:current.context.identityRevision,expectedLinkRevision:link.revision,
    reference:{namespace:link.namespace,kind:'artist',id:link.external_id},action:'confirm',reviewer:'automatic:repertoire-v2',reason:'Legacy evidence regression',
    evidence:[{sha256:'b'.repeat(64),reference:{namespace:link.namespace,kind:'artist',id:link.external_id},localTrackIds:[trackId],usesTrackPosition}]});
  }
 };
 await installLegacyProof(soloP.artistId,t.id,true);
 const originalDisc=t.discNumber;
 await db.query('UPDATE catalog_tracks SET disc_number=COALESCE(disc_number,1)+1 WHERE source_id=$1 AND remote_track_id=$2',[source,t.id]);
 assert.ok((await identities.links(source,soloP.artistId,policy)).every(l=>l.state==='needs_review'));
 await db.query('UPDATE catalog_tracks SET disc_number=$3 WHERE source_id=$1 AND remote_track_id=$2',[source,t.id,originalDisc]);
 assert.ok((await identities.links(source,soloP.artistId,policy)).every(l=>l.state==='needs_review'));
 const reevaluatedSolo=structuredClone(soloProof);reevaluatedSolo[0].corroboration.documents[0].sha256='d'.repeat(64);
 assert.equal((await publishArtistIdentity(db,await prepare(soloP.artistId),reevaluatedSolo)).status,'confirmed');
 pass('disc edit/restore stays suspended until a complete new comparison renews the same identity');
 const supporting=catalog[0];
 await installLegacyProof(id,supporting.id,false);
 await db.query('UPDATE catalog_tracks SET title=title||$3 WHERE source_id=$1 AND remote_track_id=$2',[source,supporting.id,' changed']);
 assert.ok((await identities.links(source,id,policy)).every(l=>l.state==='needs_review'));
 await db.query('UPDATE catalog_tracks SET title=$3 WHERE source_id=$1 AND remote_track_id=$2',[source,supporting.id,supporting.title]);
 assert.equal((await prepare(id)).context.confirmedIdentities.length,0);
 const reevaluated=structuredClone(proof);reevaluated[0].corroboration.documents[0].sha256='e'.repeat(64);
 assert.equal((await publishArtistIdentity(db,await prepare(id),reevaluated)).status,'confirmed');
 assert.ok((await identities.links(source,id,policy)).every(l=>l.state==='confirmed'));
 await negative.enqueue(source,id,'discovery-negative');await negative.runNext('negative-test');assert.equal(negativeCalls,2);
 pass('legacy track evidence remains historical; complete fresh comparison can renew the same reference');
 const beforeCorrection=await prepare(positionId),oldLinks=await identities.links(source,positionId,policy),newId=randomUUID();
 const correction={requestId:randomUUID(),sourceId:source,requestedId:positionId,selectionRevision:policy,
  expectedTargetRevision:beforeCorrection.revision,expectedIdentityRevision:beforeCorrection.context.identityRevision,
  expectedLinkRevision:oldLinks.find(l=>l.namespace==='musicbrainz').revision,
  reference:{namespace:'musicbrainz',kind:'artist',id:newId},action:'confirm',reviewer:'operator:test',reason:'Explicit correction test',
  evidence:[{sha256:'c'.repeat(64),reference:{namespace:'musicbrainz',kind:'artist',id:newId},localTrackIds:[]}]};
 const corrected=await correctArtistIdentity(db,correction);assert.equal(corrected.revokedDependencies,1);
 assert.equal((await correctArtistIdentity(db,correction)).status,'replayed');
 await assert.rejects(correctArtistIdentity(db,{...correction,reason:'Changed replay'}));
 const correctedLinks=await identities.links(source,positionId,policy);
 assert.equal(correctedLinks.find(l=>l.namespace==='musicbrainz').external_id,newId);
 assert.equal(correctedLinks.find(l=>l.namespace==='wikidata').state,'revoked');
 await assert.rejects(publishArtistIdentity(db,beforeCorrection,positionProof),CatalogContextChanged);
 const newProof=await makeEvidence(await prepare(positionId),newId);
 assert.equal((await publishArtistIdentity(db,await prepare(positionId),newProof)).status,'confirmed');
 assert.equal((await identities.links(source,positionId,policy)).find(l=>l.namespace==='wikidata').external_id,newProof[0].corroboration.reciprocalReferences[0].id);
 pass('atomic operator correction revokes dependent identity, rejects stale publication, safely rebuilds and replays');
 // New catalog-backed proof and dependency lifetime, using real local tracks.
 const newP=await prepare(pendingId),newCatalog=await identityCatalog(db,newP);
 const support=newCatalog.find(t=>t.durationMs>0&&t.trackNumber>0&&t.albumArtist&&t.albumTrackCount);
 assert.ok(support);
 const catalogProof=await makeEvidence(newP),rival=await makeEvidence(newP);
 for(const c of [...catalogProof,...rival])c.corroboration.catalog={checkedTrackIds:newCatalog.map(t=>t.id),matches:[],exhausted:true};
 catalogProof[0].corroboration.catalog.matches=[{localTrackId:support.id,recordingId:randomUUID(),title:support.title,description:null,durationMs:support.durationMs,
  release:{id:randomUUID(),title:support.album,date:null,position:support.trackNumber,medium:support.discNumber??1,mediumCount:1,
   trackCount:support.albumTrackCount,artistNames:[support.albumArtist]}}];
 const pair=[...catalogProof,...rival];
 assert.equal((await publishArtistIdentity(db,newP,pair)).status,'confirmed');
 const recorded=(await db.query(`SELECT r.evidence FROM metadata_artist_identity_reviews r JOIN metadata_artist_identity_links l ON l.review_id=r.request_id
  WHERE l.source_id=$1 AND l.remote_artist_id=$2`,[source,pendingId])).rows;
 assert.ok(recorded.every(r=>r.evidence.some(e=>e.localTrackIds.includes(support.id)&&e.usesAlbumContext)));
 const originalSupport=(await db.query('SELECT * FROM catalog_tracks WHERE source_id=$1 AND remote_track_id=$2',[source,support.id])).rows[0];
 await db.query('UPDATE catalog_tracks SET release_year=COALESCE(release_year,2000)+1 WHERE source_id=$1 AND remote_track_id=$2',[source,support.id]);
 assert.ok((await identities.links(source,pendingId,policy)).every(l=>l.state==='needs_review'));
 await db.query('UPDATE catalog_tracks SET release_year=$3 WHERE source_id=$1 AND remote_track_id=$2',[source,support.id,originalSupport.release_year]);
 assert.ok((await identities.links(source,pendingId,policy)).every(l=>l.state==='needs_review'));
 assert.equal((await publishArtistIdentity(db,await prepare(pendingId),pair)).status,'confirmed');
 pass('actual proof tracks persisted; year edit/restore invalidates; fresh current-policy review can reconfirm');
 const albumId=originalSupport.remote_album_id,originalAlbum=(await db.query('SELECT * FROM catalog_albums WHERE source_id=$1 AND remote_album_id=$2',[source,albumId])).rows[0];
 await db.query('UPDATE catalog_albums SET artist_name=artist_name||$3 WHERE source_id=$1 AND remote_album_id=$2',[source,albumId,' edit']);
 assert.ok((await identities.links(source,pendingId,policy)).every(l=>l.state==='needs_review'));
 await db.query('UPDATE catalog_albums SET artist_name=$3 WHERE source_id=$1 AND remote_album_id=$2',[source,albumId,originalAlbum.artist_name]);
 assert.equal((await publishArtistIdentity(db,await prepare(pendingId),pair)).status,'confirmed');
 pass('album context edits invalidate only dependent catalog-backed identities');
 const duplicateId=randomUUID();
 await db.query(`INSERT INTO catalog_tracks SELECT (jsonb_populate_record(NULL::catalog_tracks,to_jsonb(t)||jsonb_build_object('remote_track_id',$3::text))).*
  FROM catalog_tracks t WHERE source_id=$1 AND remote_track_id=$2`,[source,support.id,duplicateId]);
 assert.ok((await identities.links(source,pendingId,policy)).every(l=>l.state==='needs_review'));
 await db.query('DELETE FROM catalog_tracks WHERE source_id=$1 AND remote_track_id=$2',[source,duplicateId]);
 assert.equal((await publishArtistIdentity(db,await prepare(pendingId),pair)).status,'confirmed');
 pass('new repertoire reopens a catalog-backed decision without touching unrelated or manual identities');
 const progress=new PostgresArtistSearchProgress(db),state={query:'example',offset:200,total:900,seenIds:[],candidates:[],documents:[],cycles:1,complete:false,reason:'continuation',boundaryScore:null,updatedAt:Date.now()};
 await progress.save(source,positionId,'a'.repeat(64),state,null);
 const checkpoint=await progress.load(source,positionId,'a'.repeat(64));assert.equal(checkpoint.state.offset,200);
 await progress.save(source,positionId,'a'.repeat(64),{...state,offset:400},checkpoint.revision);
 await assert.rejects(progress.save(source,positionId,'a'.repeat(64),state,checkpoint.revision));
 assert.equal((await progress.load(source,positionId,'a'.repeat(64))).state.offset,400);
 assert.equal(await progress.load(source,positionId,'b'.repeat(64)),null);
 pass('continuation survives reload, rejects stale writes and never crosses identity context');
 await progress.cache('c'.repeat(64),{count:0,offset:0,recordings:[]});
 assert.deepEqual(await progress.cached('c'.repeat(64)),{count:0,offset:0,recordings:[]});
 await db.query("UPDATE metadata_identity_query_cache SET expires_at=clock_timestamp()-interval '1 second'");
 assert.equal(await progress.cached('c'.repeat(64)),null);pass('shared query cache survives instances and respects expiry');
 assert.deepEqual(await baseline(),before);pass('all original catalog rows remain unchanged after fault injection and restoration');
 console.log(JSON.stringify({checks,catalogTracks:catalog.length}));
}finally{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
