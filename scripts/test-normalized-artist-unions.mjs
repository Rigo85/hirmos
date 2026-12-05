// Isolated PostgreSQL invariants; no dev/prod connections or external providers.
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readdirSync,readFileSync} from 'node:fs';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {ArtistUnions} from '../apps/api/dist/metadata/enrichment/artist-unions.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {identityCatalog,publishArtistIdentity} from '../apps/api/dist/metadata/enrichment/artist-identity-publication.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {EnrichmentRepository} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
import {ReviewReports} from '../apps/api/dist/metadata/enrichment/review-reports.js';
const url=new URL('postgresql://postgres@127.0.0.1:55447/hirmos_crossreview'),admin=createDatabase(url.href);
assert.equal((await admin.query('SELECT current_database() db')).rows[0].db,'hirmos_crossreview');
const schema='unions_'+randomUUID().replaceAll('-','');await admin.query('CREATE SCHEMA '+schema);
url.searchParams.set('options','-c search_path='+schema+',public');const db=createDatabase(url.href);
const source=randomUUID(),selection='union-tests';let checks=0;
const pass=name=>{checks++;console.log('PASS '+name);};
const ref={namespace:'musicbrainz',kind:'artist',id:randomUUID()};
const candidate=(p,tracks=[])=>({reference:ref,name:p.context.name,aliases:p.context.aliases,corroboration:{comparisonComplete:true,recordings:[],reciprocalReferences:[],
 documents:[{url:'https://example.invalid/evidence',sha256:'a'.repeat(64)}],catalog:{exhausted:true,checkedTrackIds:tracks.map(t=>t.id),matches:tracks.map(t=>({localTrackId:t.id,recordingId:randomUUID(),title:t.title,durationMs:t.durationMs}))}}});
const add=(id,name)=>db.query('INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,$2,$3)',[source,id,name]);
async function review(id,reference=ref,reviewer='automatic:artist-catalog-v4'){
 const p=await prepareArtist(db,source,id,selection);
 await new ArtistIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:id,selectionRevision:selection,
  expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:null,
  reference,action:'confirm',reviewer,reason:'Test prior decision',evidence:[{reference,sha256:'a'.repeat(64),localTrackIds:[]}]});
}
try{
 for(const file of readdirSync(new URL('../database/migrations/',import.meta.url)).filter(f=>/^\d.*\.sql$/.test(f)).sort())
  await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/'+file,import.meta.url),'utf8')));
 await db.query(`INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled)
  VALUES($1,'Isolated tests','opensubsonic','https://example.invalid',$2,1,true)`,[source,Buffer.alloc(0)]);
 for(const [id,name] of [['d1','DONNA SUMMER'],['d2','DONNA  SUMMER'],['g1','ΠΑΝΤΕΛΗΣ ΠΑΝΤΕΛΙΔΗΣ'],['g2','Παντελής Παντελίδης'],
  ['t1','TEACH-IN'],['t2','TEACH IN'],['u1','[Unknown Artist]'],['u2','[unknown artist]'],['v1','Various Artists'],['v2','VARIOUS  ARTISTS'],
  ['n1','THE SHOCKING BLUE'],['n2','SHOCKING BLUE'],['b1','DSCHINGIS'],['b2','DSCHINGHIS']])await add(id,name);
 for(const id of ['d1','d2'])await db.query(`INSERT INTO catalog_tracks(source_id,remote_track_id,remote_artist_id,title,artist_name,album_name,duration_ms)
  VALUES($1,$2,$3,'Distinct Song','Donna Summer','Compilation',240000)`,[source,'track-'+id,id]);
 const tracksHash=async()=>createHash('sha256').update(JSON.stringify((await db.query('SELECT * FROM catalog_tracks ORDER BY remote_track_id')).rows)).digest('hex');
 const before=await tracksHash();await review('d1');const service=new ArtistUnions(db);
 assert.equal((await service.reconcile(source)).united,2);
 const p=await prepareArtist(db,source,'d2',selection),tracks=await identityCatalog(db,p);
 assert.equal(p.artistId,'d1');assert.deepEqual(p.context.memberIds,['d1','d2']);assert.equal(tracks.length,2);assert.equal(await tracksHash(),before);
 assert.equal(p.context.confirmedIdentities.length,0);
 assert.equal((await publishArtistIdentity(db,p,[candidate(p,tracks)])).status,'confirmed');
 pass('normalized unions keep tracks/albums intact, deterministic preference and full reevaluation');
 assert.equal((await service.reconcile(source)).united,0);
 assert.equal((await db.query('SELECT count(*)::int n FROM artist_union_audit')).rows[0].n,2);
 const hints=await service.proposals(source);assert.ok(hints.some(h=>h.reason==='article'));assert.ok(hints.some(h=>h.reason==='spelling_hint'));
 assert.ok(hints.some(h=>h.left_id==='t1'&&h.right_id==='t2'));assert.equal((await db.query("SELECT count(*)::int n FROM canonical_artist_members WHERE remote_artist_id IN ('u1','u2','v1','v2','t1','t2')")).rows[0].n,0);
 pass('idempotent; placeholders excluded; punctuation/articles/typos only proposed');
 const audit=(await db.query("SELECT id FROM artist_union_audit WHERE normalized_key='donna summer'")).rows[0].id;
 assert.equal((await service.undo(source,audit,'test-operator')).status,'reversed');
 assert.equal((await service.undo(source,audit,'test-operator')).status,'already_reversed');
 await add('d3','Donna Summer');assert.equal((await service.reconcile(source)).united,0);
 assert.deepEqual((await prepareArtist(db,source,'d1',selection)).context.memberIds,['d1']);assert.equal(await tracksHash(),before);
 pass('audited undo is idempotent; separation survives a third variant, no transitive remerge');
 // Existing group extensions preserve preference; two existing groups are proposals.
 for(const [id,name] of [['e1','Example'],['e2',' EXAMPLE '],['f1','Other'],['f2','OTHER']])await add(id,name);
 const c1=randomUUID(),c2=randomUUID(),c3=randomUUID();
 await db.query('INSERT INTO canonical_artists(id,display_name) VALUES($1,\'Example\'),($2,\'Other\'),($3,\'Other\')',[c1,c2,c3]);
 await db.query(`INSERT INTO canonical_artist_members(canonical_artist_id,source_id,remote_artist_id,linked_by,preferred_for_navigation)
  VALUES($1,$4,'e1','manual',true),($2,$4,'f1','manual',true),($3,$4,'f2','manual',true)`,[c1,c2,c3,source]);
 await service.reconcile(source);
 assert.equal((await prepareArtist(db,source,'e2',selection)).artistId,'e1');
 assert.ok((await service.proposals(source)).some(p=>p.reason==='different_canonical_groups'));
 const eAudit=(await db.query("SELECT id FROM artist_union_audit WHERE normalized_key='example'")).rows[0].id;
 await db.query("UPDATE canonical_artist_members SET linked_by='manual' WHERE remote_artist_id='e2'");
 await assert.rejects(service.undo(source,eAudit,'test-operator'),/Union changed/);
 pass('one existing group is extended; two groups and undo after manual change require review');
 // An automatic union preserves the original manual receipt without issuing another review.
 await add('m1','Manual Artist');await add('m2','MANUAL  ARTIST');const manualRef={...ref,id:randomUUID()};await review('m1',manualRef,'operator:test');
 await service.reconcile(source);const manual=await prepareArtist(db,source,'m1',selection);
 assert.equal((await publishArtistIdentity(db,manual,[{...candidate(manual),reference:manualRef}])).status,'retained');
 pass('manual external decisions remain protected after local membership changes');
 await add('p1','Protected Peer');await add('p2','PROTECTED  PEER');const peerRef={...ref,id:randomUUID()};await review('p2',peerRef,'operator:test');
 await service.reconcile(source);const peer=await prepareArtist(db,source,'p1',selection);
 assert.equal((await publishArtistIdentity(db,peer,[{...candidate(peer),reference:peerRef}])).status,'retained');
const reviewed=await prepareArtist(db,source,'p1',selection);
 assert.equal((await publishArtistIdentity(db,reviewed,[{...candidate(reviewed),reference:peerRef}])).status,'retained');
 pass('a manual decision on a non-preferred member cannot be bypassed; explicit group review resolves it');
 await add('h1','Held Peer');await add('h2','HELD  PEER');await review('h2',{...ref,id:randomUUID()});
 await service.reconcile(source);const held=await prepareArtist(db,source,'h1',selection),replacement={...ref,id:randomUUID()};
 assert.equal((await publishArtistIdentity(db,held,[{...candidate(held),reference:replacement}])).reason,'automatic_reference_change_review');
 const again=await prepareArtist(db,source,'h1',selection);
 assert.equal((await publishArtistIdentity(db,again,[{...candidate(again),reference:replacement}])).reason,'automatic_reference_change_review');
 pass('changing a non-preferred automatic identity requires a durable review across retries');
 // Runtime coordinator applies the rule before admitting identity jobs.
 await add('r1','Runtime Variant');await add('r2','RUNTIME  VARIANT');const repo=new EnrichmentRepository(db);
 await repo.configureProvider({sourceId:source,provider:'test-identity',configurationRevision:'1',capabilities:['identity'],fetchEnabled:true,allowedOrigins:['test']},null);
 const co=new EnrichmentCoordinator(db,async()=>({id:'test-identity',capabilities:['identity'],observe:async()=>[]}),
  {revision:selection,providerOrder:[],identityProviders:['test-identity'],normalizedArtistUnions:true},()=>{},undefined,{sourceId:source,artistIds:['r1','r2']});
 await co.enqueueDue();
 const jobs=(await db.query("SELECT payload->>'remoteId' id FROM background_jobs WHERE payload->>'remoteId' IN ('r1','r2') AND status='pending'")).rows;
 assert.deepEqual(jobs,[{id:'r1'}]);pass('composition reconciles variants before queuing identity, one preferred job');
 // Shared external identity is a reviewable local-union proposal, not a silent merge.
 const shared={...ref,id:randomUUID()};await review('t1',shared,'operator:test');
 await repo.configureProvider({sourceId:source,provider:'same-id',configurationRevision:'1',capabilities:['identity'],fetchEnabled:true,allowedOrigins:['test']},null);
 const sharedProvider={id:'same-id',capabilities:['identity'],observe:async request=>[{capability:'identity',result:{status:'found',
  value:[{...candidate({context:request.artist}),reference:shared}],provenance:{provider:'same-id',observedAt:new Date().toISOString(),persistence:'allowed',attribution:[],origin:{certainty:'declared',providers:['test'],evidence:[]}}}}]};
 const same=new EnrichmentCoordinator(db,async()=>sharedProvider,{revision:selection,providerOrder:[],identityProviders:['same-id']},()=>{},undefined,{sourceId:source,artistIds:['t2']});
 await same.enqueueDue(['same-id']);await same.runNext('union-report',undefined,['same-id']);
 const report=await new ReviewReports(db).report(source);
 const item=report.items.find(i=>i.payload?.reason==='external_identity_already_assigned');assert.ok(item);
 assert.ok(item.payload.unionProposals.some(p=>p.reason==='same_musicbrainz_identity'&&p.left_id==='t1'&&p.right_id==='t2'));
 assert.match(item.payload.action,/unión/);assert.deepEqual((await prepareArtist(db,source,'t2',selection)).context.memberIds,['t2']);
 pass('shared MBID is reported with both local artists and a union action, never auto-merged');
 await db.query('UPDATE music_sources SET enabled=false WHERE id=$1',[source]);
 await co.enqueueDue();assert.notEqual((await new ReviewReports(db).report(source)).pass.state,'running');
 pass('disabled source still closes its report with automatic unions enabled');
 console.log(JSON.stringify({checks,tracksUnchanged:await tracksHash()===before}));
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();}
