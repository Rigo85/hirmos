// Real catalog and archived Wikipedia responses in a disposable schema; no HTTP.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import pg from 'pg';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {prepareArtist,CatalogContextChanged} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {EnrichmentRepository,enrichmentContextKey} from '../apps/api/dist/metadata/enrichment/enrichment-repository.js';
import {EnrichmentCoordinator} from '../apps/api/dist/metadata/enrichment/enrichment-coordinator.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {WikimediaMetadataProvider} from '../apps/api/dist/metadata/enrichment/wikimedia-provider.js';
import {selectBiography} from '../apps/api/dist/metadata/enrichment/biography-selection.js';

const f=JSON.parse(readFileSync(process.env.HIRMOS_BIOGRAPHY_FIXTURE,'utf8'));
const url=new URL(process.env.HIRMOS_TEST_DATABASE_URL??'');
assert.ok(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/hirmos_metadata_test');
const admin=new pg.Client({connectionString:url.href});await admin.connect();
const schema=`hirmos_biography_${randomUUID().replaceAll('-','')}`;await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options',`-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db=createDatabase(url.href),repo=new EnrichmentRepository(db);
const tables=['music_sources','catalog_artists','catalog_albums','catalog_tracks','canonical_artists','canonical_artist_members','catalog_sync_runs','background_jobs'];
const source=f.decision.sourceId,id=f.decision.preferredId,alias=f.decision.memberIds.find(x=>x!==id),policy='language-test-v1';
const prepare=()=>prepareArtist(db,source,id,policy),key=enrichmentContextKey(['en'],'US');
let checks=0,fail=false,calls=0;const pass=text=>{checks++;console.log(`PASS ${text}`);};
const events=[],requests=[];
try{
 for(const table of tables){await db.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);await db.query(`INSERT INTO ${schema}.${table} OVERRIDING SYSTEM VALUE SELECT * FROM public.${table}`);}
 for(const name of ['0027_metadata_enrichment.sql','0035_metadata_biography_language_reviews.sql','0028_metadata_catalog_coordination.sql','0029_metadata_artist_identities.sql','0045_metadata_identity_suspensions.sql','0046_normalized_artist_unions.sql'])
  await db.transaction(tx=>tx.query(readFileSync(new URL(`../database/migrations/${name}`,import.meta.url),'utf8')));
 const baseline=async()=>Object.fromEntries(await Promise.all(tables.filter(t=>t!=='background_jobs').map(async t=>[t,
  createHash('sha256').update(JSON.stringify((await db.query(`SELECT row_to_json(t) value FROM ${t} t ORDER BY to_jsonb(t)::text`)).rows)).digest('hex')])));
 const before=await baseline(),p0=await prepare();
 await new ArtistIdentityRepository(db).review({requestId:randomUUID(),sourceId:source,requestedId:id,selectionRevision:policy,
  expectedTargetRevision:p0.revision,expectedIdentityRevision:p0.context.identityRevision,expectedLinkRevision:null,
  reference:{namespace:'wikidata',kind:'artist',id:f.en.body.wikibase_item},action:'confirm',reviewer:'Isolated evidence replay',
  reason:'Reviewed identity from the private real-data fixture',evidence:[{sha256:f.en.sha256,reference:{namespace:'wikidata',kind:'artist',id:f.en.body.wikibase_item},localTrackIds:[]}]});
 await repo.configureProvider({sourceId:source,provider:'wikimedia',configurationRevision:'replay-v1',capabilities:['biography'],fetchEnabled:true,allowedOrigins:['wikimedia']},null);
 const provider=new WikimediaMetadataProvider(async target=>{
  calls++;const u=new URL(target);assert.ok(['www.wikidata.org','es.wikipedia.org','en.wikipedia.org'].includes(u.hostname));
  if(fail)return new Response(null,{status:403});
  return Response.json(u.hostname==='www.wikidata.org'?f.entity.body:u.hostname.startsWith('es.')?f.es.body:f.en.body);
 });
 const coordinator=new EnrichmentCoordinator(db,async()=>({id:provider.id,capabilities:provider.capabilities,observe:async r=>{
  requests.push(r.languages);return provider.observe(r);
 }}),{revision:policy,providerOrder:['wikimedia']},e=>events.push(e));
 const refresh=async()=>{
  await db.query("UPDATE metadata_enrichment_evidence SET next_attempt_at=clock_timestamp()-interval '1 second'");
  await coordinator.enqueue(source,id,'wikimedia');assert.equal(await coordinator.runNext('biography-test'),true);
 };
 const p=await prepare();
 const legacy=await repo.legacyBiography(p);assert.ok(legacy?.value.text);assert.equal(legacy.value.language,null);
 assert.equal(await repo.biographyView(p),null);pass('untagged historical biography remains stored and is not displayed as English');
 await refresh();const english=await repo.biography(await prepare());
 assert.equal(english.selected.value.language,'en');assert.equal(english.selected.value.text,f.en.body.extract);
 assert.deepEqual(requests.at(-1),['en']);assert.ok(english.selected.provenance.attribution.some(a=>a.url?.startsWith('https://en.wikipedia.org/')&&a.license==='CC-BY-SA-4.0'));
 pass('global policy requests English through the real Wikimedia adapter, retaining text and attribution together');
 const spanish={...english.selected,value:{...english.selected.value,text:f.es.body.extract,language:'es'}};
 assert.equal(selectBiography([spanish],english.selected,['wikimedia']),english.selected);
 assert.equal(selectBiography([],spanish,['wikimedia']),null);
 assert.equal(selectBiography([{...spanish,value:{...spanish.value,language:null}}],null,['wikimedia']),null);
 assert.equal(selectBiography([english.selected],spanish,['wikimedia']),english.selected);
 pass('Spanish and unknown candidates and retained selections cannot become fallback');
 const beforeEvidence=await repo.evidence(await prepare(),'biography',key);fail=true;await refresh();
 assert.deepEqual(await repo.biography(await prepare()),english);
 assert.deepEqual((await repo.evidence(await prepare(),'biography',key))[0].last_success_at,beforeEvidence[0].last_success_at);
 assert.deepEqual((await repo.biographyView(await prepare())).value,english.selected.value);
 pass('authorization failure preserves English text and its original success date');
 fail=false;await db.query("UPDATE metadata_enrichment_providers SET blocked_reason=NULL,retry_at=NULL");
 const current=await prepare();
 for(const result of [{status:'failed',reason:'temporary',retryAt:null},{status:'empty',provenance:english.selected.provenance}]){
  const ticket=(await repo.begin(current,'wikimedia','biography',key,current.revision,60000,true)).ticket;
  assert.ok(ticket);await repo.complete(ticket,{capability:'biography',result},24);
  await repo.publishBiography(current,current.revision,key,['wikimedia']);assert.deepEqual(await repo.biography(current),english);
 }
 pass('timeout/temporary and genuine empty results never remove the last valid English selection');
 await db.query("UPDATE metadata_enrichment_selections SET selected=$3 WHERE source_id=$1 AND remote_artist_id=$2 AND capability='biography'",[source,id,JSON.stringify(spanish)]);
 assert.equal(await repo.biographyView(current),null);assert.deepEqual((await repo.biography(current)).selected,spanish);
 await db.query("UPDATE metadata_enrichment_selections SET selected=$3 WHERE source_id=$1 AND remote_artist_id=$2 AND capability='biography'",[source,id,JSON.stringify(english.selected)]);
 pass('a persisted non-English selection is hidden without deleting its raw value');
 const oldKey=enrichmentContextKey(['es','en'],'US');
 const stale=(await repo.begin(current,'wikimedia','biography',oldKey,current.revision,60000,true)).ticket;
 const newPolicy=await prepareArtist(db,source,id,policy+'-next');
 assert.equal(await repo.complete(stale,{capability:'biography',result:{status:'found',...spanish}},24),'superseded');
 assert.deepEqual(await repo.biography(newPolicy),english);
 pass('responses captured under an older policy revision are rejected');
 assert.deepEqual((await prepareArtist(db,source,alias,policy+'-next')).context,newPolicy.context);
 assert.equal(newPolicy.context.biographyLanguage,undefined);
 assert.deepEqual(await repo.legacyBiography(newPolicy),legacy);assert.deepEqual(await baseline(),before);
 pass('aliases share the global policy; all real catalog rows and historical text remain unchanged');
 console.log(JSON.stringify({checks,calls,externalHttp:0,events:events.map(e=>e.outcome)}));
}finally{await db.close();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
