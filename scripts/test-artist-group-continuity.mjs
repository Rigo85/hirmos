// Disposable schema only. Never connects to a library/provider or dev/prod.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readdirSync,readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {ArtistUnions} from '../apps/api/dist/metadata/enrichment/artist-unions.js';
import {artistUnionKey} from '../apps/api/dist/metadata/enrichment/artist-name-normalization.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {publishArtistIdentity} from '../apps/api/dist/metadata/enrichment/artist-identity-publication.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {EnrichmentJobs,assertEnrichmentLease} from '../apps/api/dist/metadata/enrichment/enrichment-jobs.js';
import {ArtistImageRepository} from '../apps/api/dist/metadata/enrichment/artist-image-repository.js';
import {CacheRepository} from '../apps/api/dist/cache/cache-repository.js';
import {ObjectStore} from '../apps/api/dist/cache/object-store.js';
import {PublishedArtistReader} from '../apps/api/dist/metadata/enrichment/published-artist-reader.js';
import {ReviewReports} from '../apps/api/dist/metadata/enrichment/review-reports.js';
import {localMusicBrainzLinks} from '../apps/api/dist/metadata/enrichment/musicbrainz-local-links.js';
import {CatalogRepository} from '../apps/api/dist/activity/catalog-repository.js';
const url=new URL('postgresql://postgres@127.0.0.1:55447/hirmos_crossreview');const admin=createDatabase(url.href);
assert.equal((await admin.query('SELECT current_database() db')).rows[0].db,'hirmos_crossreview');
const schema='continuity_'+randomUUID().replaceAll('-','');await admin.query('CREATE SCHEMA '+schema);url.searchParams.set('options','-c search_path='+schema+',public');const db=createDatabase(url.href);
const source=randomUUID(),selection='continuity-test',svc=new ArtistUnions(db),repo=new ArtistIdentityRepository(db),er=new EnrichmentRepository(db),jobs=new EnrichmentJobs(db);
const dir=mkdtempSync(join(tmpdir(),'hirmos-continuity-')),store=new ObjectStore(dir);await store.initialize();const images=new ArtistImageRepository(db,store),cache=new CacheRepository(db);
let checks=0;const pass=name=>console.log('PASS '+ ++checks+' '+name);
const add=(id,name)=>db.query('INSERT INTO catalog_artists(source_id,remote_artist_id,name) VALUES($1,$2,$3)',[source,id,name]);
const prep=id=>prepareArtist(db,source,id,selection);
const gone=(ids,value=true)=>db.query('UPDATE catalog_artists SET missing_since=CASE WHEN $3 THEN clock_timestamp() ELSE NULL END WHERE source_id=$1 AND remote_artist_id=ANY($2::text[])',[source,ids,value]);
const getAudit=async key=>(await db.query('SELECT id FROM artist_union_audit WHERE normalized_key=$1 ORDER BY created_at DESC LIMIT 1',[key])).rows[0].id;
async function review(id,action='confirm',mbid=randomUUID()){
 const p=await prep(id),links=await repo.links(source,id,selection),reference={namespace:'musicbrainz',kind:'artist',id:mbid};
 const result=await repo.review({requestId:randomUUID(),sourceId:source,requestedId:id,selectionRevision:selection,
  expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,expectedLinkRevision:links.find(l=>l.namespace==='musicbrainz')?.revision??null,
  reference,action,reviewer:'operator:test',reason:'Reviewed isolated fixture',evidence:[{reference,sha256:'a'.repeat(64),localTrackIds:[]}]});return {...result,mbid};
}
const authority=async id=>(await prep(id)).context.confirmedIdentities.filter(i=>i.authority==='manual');
try{
 for(const f of readdirSync(new URL('../database/migrations/',import.meta.url)).filter(f=>/^\d.*\.sql$/.test(f)).sort())await db.transaction(tx=>tx.query(readFileSync(new URL('../database/migrations/'+f,import.meta.url),'utf8')));
 await db.query(`INSERT INTO music_sources(id,name,adapter_type,base_url,credential_ciphertext,encryption_key_version,enabled) VALUES($1,'Isolated','opensubsonic','https://example.invalid',$2,1,true)`,[source,Buffer.alloc(0)]);
 const names=['DONNA SUMMER','DONNA  SUMMER','Παντελής Παντελίδης','ΠΑΝΤΕΛΗΣ ΠΑΝΤΕΛΙΔΗΣ','Émile','E\u0301mile','Йога','Иога','Ёлка','Елка','が','か','हिंदी','हिदी','FE\uFEFF NAME'];
 for(const name of names)assert.equal((await db.query('SELECT hirmos_artist_union_key($1) k',[name])).rows[0].k,artistUnionKey(name),name);
 for(const [a,b] of [['Йога','Иога'],['Ёлка','Елка'],['が','か'],['हिंदी','हिदी']])assert.notEqual(artistUnionKey(a),artistUnionKey(b));pass('JS/SQL Unicode parity; other scripts retain distinguishing marks');
 for(const [id,name] of [['a',' EMILE '],['b','Émile'],['c','ÉMILE']])await add(id,name);
 const receipt=await review('a');await svc.reconcile(source);let p=await prep('a');assert.equal(p.artistId,'b');assert.equal((await new CatalogRepository(db).listArtists(source,100,0)).filter(a=>['a','b','c'].includes(a.id)).length,1);assert.equal((await authority('b'))[0].reference.id,receipt.mbid);assert.equal((await authority('b'))[0].evidenceIds[0],'review:'+receipt.reviewId);
 const manualCandidate={reference:{namespace:'musicbrainz',kind:'artist',id:receipt.mbid},name:'Émile',aliases:[],relations:{generation:'fixture-generation',links:[{artistId:receipt.mbid,type:'wikipedia',url:'https://en.wikipedia.org/wiki/Example',ended:false}]},corroboration:{comparisonComplete:true,recordings:[],reciprocalReferences:[],documents:[{url:'https://example.invalid',sha256:'a'.repeat(64)}]}};
 await publishArtistIdentity(db,p,[manualCandidate]);p=await prep('b');assert.equal((await localMusicBrainzLinks(db)({artist:p.context},receipt.mbid)).links.length,1);
 const audit=await getAudit('emile');await gone(['b']);assert.equal((await prep('b')).artistId,'c');await gone(['a']);assert.equal((await prep('a')).artistId,'c');assert.equal((await authority('c'))[0].reference.id,receipt.mbid);
 await gone(['c']);await assert.rejects(prep('a'));assert.equal((await db.query('SELECT effective_active FROM metadata_artist_identity_links WHERE review_id=$1',[receipt.reviewId])).rows[0].effective_active,false);
 await gone(['c'],false);assert.equal((await authority('c')).length,1);await gone(['b','a'],false);assert.equal((await prep('a')).artistId,'b');pass('manual receipt survives representative/origin disappearance; dormant all-missing group returns');
 assert.equal((await publishArtistIdentity(db,await prep('b'),[])).status,'retained');
 const ref={namespace:'musicbrainz',kind:'artist',id:randomUUID()};
 const cand={reference:ref,name:'Émile',aliases:[],corroboration:{comparisonComplete:true,recordings:[],reciprocalReferences:[],documents:[{url:'https://example.invalid',sha256:'b'.repeat(64)}]}};
 await publishArtistIdentity(db,await prep('b'),[cand]);assert.equal((await authority('b'))[0].reference.id,receipt.mbid);pass('automatic reevaluation never replaces protected manual authority');
 await er.configureProvider({sourceId:source,provider:'fixture',configurationRevision:'v1',capabilities:['image','identity','popular'],fetchEnabled:true,allowedOrigins:['fixture']},null);
 await jobs.enqueue(source,'b','fixture');const job=await jobs.claim('test');assert.ok(job);await svc.setPaused(source,'a','fixture',true,'operator:test');
 await assert.rejects(jobs.renew(job));await assert.rejects(assertEnrichmentLease(db,job));assert.equal(await jobs.claim('test'),null);
 await jobs.enqueue(source,'c','fixture');assert.equal(await jobs.requestIdentity(source,'c'),0);assert.equal(await jobs.requestPopular(source),0);
 await svc.undo(source,audit,'operator:test');assert.equal((await authority('a')).length,1);assert.equal((await authority('b')).length,0);
 for(const id of ['a','b','c'])assert.equal((await db.query('SELECT hirmos_metadata_paused($1,$2,$3) v',[source,id,'fixture'])).rows[0].v,true);
 await svc.setPaused(source,'a','fixture',false,'operator:test');assert.equal((await db.query('SELECT hirmos_metadata_paused($1,\'b\',\'fixture\') v',[source])).rows[0].v,true);pass('in-flight pause fences publication/renewal and survives split; resume is explicit and scoped');
 for(const [id,name] of [['x1','MIX'],['x2','Mix legacy'],['x3','mix']])await add(id,name);
 const manualUnion=await svc.linkManual(source,['x1','x2'],'Mix','x1','operator:test');const mix=await review('x1');await svc.reconcile(source);assert.equal((await authority('x3'))[0].reference.id,mix.mbid);
 const mixedAudit=await getAudit('mix');await svc.undo(source,mixedAudit,'operator:test');assert.deepEqual((await prep('x1')).context.memberIds,['x1','x2']);assert.equal((await authority('x2'))[0].reference.id,mix.mbid);assert.equal((await authority('x3')).length,0);await svc.undo(source,manualUnion.auditId,'operator:test');assert.equal((await authority('x1')).length,0);pass('mixed manual group plus automatic alias restores prior reviewed scope; manual undo invalidates');
 for(const [id,name] of [['r1','REVOKE'],['r2','Revoke']])await add(id,name);
 const revoke=await review('r1');await svc.reconcile(source);await review('r2','revoke',revoke.mbid);await svc.undo(source,await getAudit('revoke'),'operator:test');assert.equal((await authority('r1')).length,0);pass('undo never resurrects a later revocation');
 for(const [id,name] of [['s1','SERIAL'],['s2','Serial']])await add(id,name);await svc.reconcile(source);const older=await getAudit('serial');await add('s3','serial');await svc.reconcile(source);const newer=await getAudit('serial');await assert.rejects(svc.undo(source,older,'operator:test'),/Union changed/);await svc.undo(source,newer,'operator:test');await svc.undo(source,older,'operator:test');pass('sequential extensions reverse in order without stale-receipt mutation');
 for(const [id,name] of [['q1','TEACH-IN'],['q2','TEACH IN'],['q3','Teach-In']])await add(id,name);await svc.reconcile(source);await svc.reject(source,'q1','q2','operator:test');await svc.propose(source,'q3','q2','shared_external_identity',{});await svc.reconcile(source);assert.ok(!(await svc.proposals(source)).some(p=>['q1','q3'].includes(p.left_id)&&p.right_id==='q2'||p.left_id==='q2'&&['q1','q3'].includes(p.right_id)));pass('rejected group pairs cannot return through shared-MBID proposals or aliases');
 for(const [id,name] of [['n1','CHANGE'],['n2','Change']])await add(id,name);await review('n1');await svc.reconcile(source);await db.query("UPDATE catalog_artists SET name='A different artist' WHERE remote_artist_id='n2'");assert.equal((await authority('n1')).length,0);pass('substantive name changes invalidate authority rather than expanding the exception');
 await svc.reconcile(source);let nameReviews=await svc.nameReviews(source,['n1']);assert.equal(nameReviews.length,1);
 assert.equal(nameReviews[0].evidence.auditId,await getAudit('change'));assert.equal(nameReviews[0].evidence.action,'review-existing-union');
 assert.deepEqual((await prep('n1')).context.memberIds,['n1','n2']);assert.ok(!(await svc.proposals(source)).some(r=>r.reason==='normalized_name_changed'));
 const stamp=(await db.query("SELECT updated_at FROM artist_union_proposals WHERE reason='normalized_name_changed' AND left_id='n1'")).rows[0].updated_at;
 await svc.reconcile(source);assert.deepEqual((await db.query("SELECT updated_at FROM artist_union_proposals WHERE reason='normalized_name_changed' AND left_id='n1'")).rows[0].updated_at,stamp);
 const renamed=await prep('n1'),reviewJobs=new EnrichmentJobs(db,{sourceId:source,artistIds:[renamed.artistId]});
 await reviewJobs.enqueue(source,renamed.artistId,'fixture');const reviewJob=await reviewJobs.claim('rename-report');assert.ok(reviewJob);
 await new ReviewReports(db).record(renamed,reviewJob,[],{capability:'identity',result:{status:'unresolved',reason:'no_supported_candidate'}},
  {status:'confirmed',reason:'artist-catalog-v4',links:1},true);
 const nameCase=(await db.query('SELECT state,reason,payload FROM metadata_review_cases WHERE source_id=$1 AND remote_artist_id=$2',[source,renamed.artistId])).rows[0];
 assert.equal(nameCase.state,'data');assert.equal(nameCase.reason,'normalized_name_changed');assert.equal(nameCase.payload.unionReviews.length,1);
 assert.match(nameCase.payload.action,/unión automática existente/);await reviewJobs.finish(reviewJob,null,null);
 pass('rename produces an idempotent existing-union review with receipt, never an automatic split or merge suggestion');
 await db.query("UPDATE catalog_artists SET name='  Chánge  ' WHERE remote_artist_id='n2'");await svc.reconcile(source);assert.equal((await svc.nameReviews(source,['n1'])).length,0);
 await db.query("UPDATE catalog_artists SET name='Other again' WHERE remote_artist_id='n2'");await svc.reconcile(source);assert.equal((await svc.nameReviews(source,['n1'])).length,1);
 await svc.undo(source,await getAudit('change'),'operator:test');assert.equal((await svc.nameReviews(source,['n1'])).length,0);await svc.reconcile(source);assert.equal((await svc.nameReviews(source,['n1'])).length,0);
 pass('corrected spelling clears warning; explicit undo does not recreate it or rejoin members');
 for(const id of ['edge1','edge2','edge3','edge4'])await add(id,'Same Name');await svc.reconcile(source);
 await db.query("UPDATE catalog_artists SET name='Different Name' WHERE remote_artist_id IN ('edge3','edge4')");await svc.reconcile(source);
 assert.ok((await svc.nameReviews(source,['edge1','edge2','edge3','edge4'])).length>0);
 await gone(['edge1','edge2','edge3','edge4']);await svc.reconcile(source);assert.equal((await svc.nameReviews(source,['edge1','edge2','edge3','edge4'])).length,0);
 await gone(['edge1'],false);await svc.reconcile(source);assert.ok((await svc.nameReviews(source,['edge1'])).length>0);
 pass('two equal subgroups cannot conceal divergence; all missing is dormant and return reopens review');
 for(const [id,name] of [['base1','Original Alias'],['base2','Official Pseudonym'],['extra1','ORIGINAL ALIAS']])await add(id,name);
 await svc.linkManual(source,['base1','base2'],'Original Alias','base1','operator:test');await svc.reconcile(source);assert.equal((await svc.nameReviews(source,['base1'])).length,0);
 await db.query("UPDATE catalog_artists SET name='Unrelated Name' WHERE remote_artist_id='extra1'");await svc.reconcile(source);assert.equal((await svc.nameReviews(source,['extra1'])).length,1);
 await svc.linkManual(source,['base1','base2','extra1'],'Original Alias','base1','operator:test');await svc.reconcile(source);assert.equal((await svc.nameReviews(source,['base1'])).length,0);
 pass('manual aliases are exempt; automatic extension reviewed separately and explicit manual union resolves it');
 // Real image bytes with original provenance, timestamps and publication pause.
 await add('i1','IMAGE');const imageReceipt=await review('i1');p=await prep('i1');
 const bytes=await sharp({create:{width:64,height:64,channels:3,background:'#d9a74b'}}).png().toBuffer();
 const observation={capability:'image',result:{status:'found',value:{locator:{kind:'source-cover',sourceId:source,coverArtId:'fixture-image'}},provenance:{provider:'fixture',observedAt:'2026-11-01T00:00:00.000Z',origin:{certainty:'declared',providers:['fixture'],evidence:['isolated']},attribution:[{name:'Fixture',url:null,license:null}],persistence:'allowed'}}};
 const key=enrichmentContextKey(['en'],'US'),ticket=await er.begin(p,'fixture','image',key,p.revision,60000,true);assert.equal(ticket.status,'started');await er.complete(ticket.ticket,observation,720);
 const staged=await images.stage(p,observation,async()=>({status:200,body:new ReadableStream({start(c){c.enqueue(bytes);c.close();}}),contentType:'image/png',contentLength:String(bytes.length),contentRange:null,acceptRanges:null,etag:null}),AbortSignal.timeout(5000));await images.publish(p,key,staged,['fixture']);
 const first=await images.read(p);assert.ok(first);await first.media.body.cancel();
 await db.query(`INSERT INTO metadata_enrichment_selections(source_id,remote_artist_id,capability,identity_hash,selected,published_at)
  SELECT source_id,remote_artist_id,'biography',identity_hash,$3,'2026-11-01' FROM metadata_enrichment_targets WHERE source_id=$1 AND remote_artist_id=$2`,[source,'i1',JSON.stringify({value:{text:'Preserved description',language:'en',url:null},provenance:observation.result.provenance})]);
 await db.query("UPDATE metadata_enrichment_selections SET publication_paused=true WHERE remote_artist_id='i1'");
 await db.query(`INSERT INTO metadata_enrichment_selections(source_id,remote_artist_id,capability,identity_hash,selected)
  SELECT source_id,remote_artist_id,'popular',identity_hash,'{}' FROM metadata_enrichment_targets WHERE source_id=$1 AND remote_artist_id='i1'`,[source]);
 await add('i2','Image');await svc.reconcile(source);await gone(['i1']);
 assert.ok((await new PublishedArtistReader(db,store,selection).imageReferences(source,['i2'])).has('i2'));
 p=await prep('i2');assert.equal((await db.query("SELECT count(*)::int n FROM metadata_enrichment_selections WHERE remote_artist_id='i2' AND capability='popular'")).rows[0].n,0);const second=await images.read(p);assert.ok(second);assert.deepEqual(second.selection,first.selection);assert.equal((await new PublishedArtistReader(db,store,selection).detail(source,'i2')).biography,'Preserved description');await second.media.body.cancel();
 assert.equal((await db.query("SELECT selected->'value'->>'text' text,publication_paused FROM metadata_enrichment_selections WHERE remote_artist_id='i2' AND capability='biography'")).rows[0].text,'Preserved description');
 assert.ok(!(await cache.evictionCandidates(1000)).some(e=>e.contentHash===first.selection.value.contentHash));
 // Simulate a subsequent pointer renewal owned by the new representative.
 await db.query("UPDATE cache_entries SET image_owner_artist_id='i2' WHERE remote_entity_id=$1",[first.selection.remoteId]);
 await gone(['i1'],false);await svc.undo(source,await getAudit('image'),'operator:test');await gone(['i2']);p=await prep('i1');const returned=await images.read(p);assert.ok(returned);await returned.media.body.cancel();assert.equal((await authority('i1'))[0].reference.id,imageReceipt.mbid);assert.ok(!(await cache.evictionCandidates(1000)).some(e=>e.contentHash===first.selection.value.contentHash));pass('verified bytes/text/provenance/timestamps survive move, missing origin and reversal; GC protected');
 for(const [id,name] of [['k1','CORRECTION'],['k2','Correction']])await add(id,name);await review('k1');await svc.reconcile(source);const corrected=await review('k2');await svc.undo(source,await getAudit('correction'),'operator:test');assert.equal((await authority('k1'))[0].reference.id,corrected.mbid);assert.equal((await authority('k2')).length,0);pass('corrected authority returns to the original anchor, never to a stale receipt');
 for(const [id,name] of [['z1','DORMANT'],['z2','Dormant'],['z3','Unrelated']])await add(id,name);const dormant=await review('z1');await svc.reconcile(source);await gone(['z1','z2']);await review('z3','confirm',dormant.mbid);await gone(['z2'],false);assert.equal((await authority('z2')).length,0);assert.equal((await authority('z3')).length,1);pass('returning dormant group cannot steal an externally reassigned identity');
 // Durable pause closes a report even when no old per-job error marker exists.
 await db.query("UPDATE background_jobs SET status='completed',last_error_code=NULL,lease_owner=NULL,lease_expires_at=NULL");
 await jobs.enqueue(source,'z3','fixture');const reports=new ReviewReports(db);await reports.enroll(source);
 await db.query(`INSERT INTO metadata_artist_pauses(source_id,remote_artist_id,provider,reviewer) VALUES($1,'z3','fixture','operator:test') ON CONFLICT DO NOTHING`,[source]);
 await reports.closeReady();const report=await reports.report(source);assert.ok(report);assert.notEqual(report.pass.state,'running');assert.equal(report.unionProposalsScope,'current');assert.ok(report.unionProposalsAsOf);assert.ok(report.unionReviews.length);pass('group pause closes blocked reports; current proposals and union reviews are explicitly timestamped');
 console.log(JSON.stringify({checks,status:'passed'}));
}finally{await db.close();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.close();rmSync(dir,{recursive:true,force:true});}
