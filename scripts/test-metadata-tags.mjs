// Run against a disposable database populated with a real catalog snapshot.
// No network providers are contacted. Each run mutates only its own schema.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createDatabase } from '../apps/api/dist/db/database.js';
import { TagRepository } from '../apps/api/dist/metadata/tag-repository.js';
import { ArtistTagService } from '../apps/api/dist/metadata/artist-tag-service.js';

const url = new URL(process.env.HIRMOS_TEST_DATABASE_URL ?? '');
assert.ok(['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/hirmos_metadata_test');
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const schema = `hirmos_tags_${randomUUID().replaceAll('-', '')}`;
await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set('options', `-c search_path=${schema},public -c statement_timeout=15000 -c lock_timeout=5000`);
const db = createDatabase(url.href);
const mutableTables = ['music_sources', 'metadata_tag_aliases', 'metadata_provider_cache', 'metadata_tag_evidence', 'resolved_entity_tags'];
let count = 0;
const pass = message => { count++; console.log(`PASS ${message}`); };
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
try {
  for (const table of mutableTables) {
    await db.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);
    await db.query(`INSERT INTO ${schema}.${table} SELECT * FROM public.${table}`);
  }
  const repo = new TagRepository(db);
  const positive = (await db.query(`SELECT c.source_id, c.remote_entity_id FROM metadata_provider_cache c
    WHERE c.provider='lastfm' AND EXISTS(SELECT 1 FROM metadata_tag_evidence e
      WHERE e.source_id=c.source_id AND e.remote_entity_id=c.remote_entity_id AND e.provider=c.provider)
    ORDER BY c.source_id,c.remote_entity_id LIMIT 1`)).rows[0];
  assert.ok(positive, 'Requires real historical Last.fm evidence');
  const source = positive.source_id, id = positive.remote_entity_id;
  const artistRow = (await db.query('SELECT * FROM public.catalog_artists WHERE source_id=$1 AND remote_artist_id=$2',[source,id])).rows[0];
  assert.ok(artistRow);
  const artist = { id, name:artistRow.name, musicBrainzId:artistRow.musicbrainz_artist_id, albums:[] };
  const key = [source,id,'lastfm'];
  const rawCache = async () => (await db.query(`SELECT row_to_json(c) AS value FROM metadata_provider_cache c
    WHERE source_id=$1 AND entity_type='artist' AND remote_entity_id=$2 AND provider=$3`,key)).rows[0].value;
  const rawEvidence = async () => (await db.query(`SELECT row_to_json(e) AS value FROM metadata_tag_evidence e
    WHERE source_id=$1 AND entity_type='artist' AND remote_entity_id=$2 AND provider=$3 ORDER BY raw_name`,key)).rows.map(r=>r.value);
  const rawResolved = async () => (await db.query(`SELECT row_to_json(t) AS value FROM resolved_entity_tags t
    WHERE source_id=$1 AND entity_type='artist' AND remote_entity_id=$2 ORDER BY rank`,[source,id])).rows.map(r=>r.value);
  const expire = async () => db.query(`UPDATE metadata_provider_cache SET expires_at=now()-interval '1 day',
    next_refresh_at=now()-interval '1 second' WHERE source_id=$1 AND entity_type='artist' AND remote_entity_id=$2 AND provider=$3`,key);
  const original = await repo.artistEvidence(source,id,'lastfm');
  await expire();
  const before = await rawCache(), evidenceBefore = await rawEvidence();
  assert.equal(await repo.putArtistEvidence(source,id,'lastfm',[],12,original.revision),'retained_empty');
  const retained = await rawCache();
  for (const field of ['content_hash','fetched_at','validated_at','expires_at']) assert.equal(retained[field],before[field]);
  assert.deepEqual(await rawEvidence(),evidenceBefore);
  assert.equal((await repo.artistEvidence(source,id,'lastfm')).refreshDue,false);
  assert.ok(Date.parse(retained.next_refresh_at) > Date.now()+11*3600000);
  pass('valid empty retains exact historical evidence/hash/success dates and schedules a separate recheck');

  const resolved = await repo.resolveArtistTags(source,id);
  assert.ok(resolved.length);
  assert.ok((await new ArtistTagService(repo,[]).resolve(source,artist)).length);
  assert.deepEqual((await repo.artistEvidence(source,id,'lastfm')).evidence,original.evidence);
  pass('disabled fetching still publishes real historical evidence without provider traffic');

  const concurrentSnapshot = await repo.artistEvidence(source,id,'lastfm');
  const outcomes = await Promise.all([1,2].map(() => new TagRepository(db).putArtistEvidence(
    source,id,'lastfm',concurrentSnapshot.evidence,720,concurrentSnapshot.revision)));
  assert.equal(outcomes.filter(x=>x==='unchanged').length,1);
  assert.equal(outcomes.filter(x=>x==='superseded').length,1);
  pass('competing writers from the same revision have one winner');

  await expire();
  const started=gate(), release=gate();
  const lateService = new ArtistTagService(new TagRepository(db),[{name:'lastfm',find:async()=>{
    started.resolve(); await release.promise; return original.evidence.map(e=>({name:e.rawName,score:20}));
  }}]);
  const late = lateService.resolve(source,artist);
  await started.promise;
  let winnerEvidence;
  try {
    await new ArtistTagService(new TagRepository(db),[{name:'lastfm',find:async()=>original.evidence.map(e=>({name:e.rawName,score:70}))}])
      .resolve(source,artist);
    winnerEvidence = await rawEvidence();
  } finally { release.resolve(); }
  await late;
  assert.deepEqual(await rawEvidence(),winnerEvidence);
  pass('a delayed real service request cannot overwrite newer committed provider evidence');

  const faultRepository = fragment => new TagRepository({ ...db, transaction: operation => db.transaction(tx => operation({
    query: async (sql, values) => { if (sql.includes(fragment)) throw Error('injected write failure'); return tx.query(sql,values); },
  })) });
  for (const fragment of ['INSERT INTO metadata_tag_evidence','INSERT INTO metadata_provider_cache']) {
    const snapshot=await repo.artistEvidence(source,id,'lastfm'), oldEvidence=await rawEvidence(), oldCache=await rawCache();
    const changed=snapshot.evidence.map(e=>({...e,score:e.score+1}));
    await assert.rejects(faultRepository(fragment).putArtistEvidence(source,id,'lastfm',changed,720,snapshot.revision),/injected/);
    assert.deepEqual(await rawEvidence(),oldEvidence); assert.deepEqual(await rawCache(),oldCache);
  }
  pass('failure after evidence deletion or before cache publication rolls back all changes');
  const oldResolved=await rawResolved();
  await assert.rejects(faultRepository('INSERT INTO resolved_entity_tags').resolveArtistTags(source,id),/injected/);
  assert.deepEqual(await rawResolved(),oldResolved);
  pass('failed resolved-tag replacement preserves all previous rows atomically');

  const deleted=gate(), finish=gate();
  const delayed = new TagRepository({...db, transaction:operation=>db.transaction(tx=>operation({query:async(sql,values)=>{
    const result=await tx.query(sql,values);
    if(sql.includes('DELETE FROM resolved_entity_tags')) { deleted.resolve(); await finish.promise; }
    return result;
  }}))});
  const publication=delayed.resolveArtistTags(source,id);
  await deleted.promise;
  try { assert.deepEqual(await rawResolved(),oldResolved); } finally { finish.resolve(); }
  await publication;
  pass('a concurrent reader never observes the transient gap between DELETE and INSERT');

  // A resolved positive without usable evidence must not be erased by an empty computation.
  await db.transaction(async tx=>{
    await tx.query("DELETE FROM metadata_tag_evidence WHERE source_id=$1 AND remote_entity_id=$2 AND entity_type='artist'",[source,id]);
  });
  const orphanedResolved=await rawResolved();
  assert.ok(orphanedResolved.length);
  await repo.resolveArtistTags(source,id);
  assert.deepEqual(await rawResolved(),orphanedResolved);
  pass('an empty computed result cannot erase an already published positive');

  // Reset only this disposable schema's copies for the full-catalog conservation run.
  for(const table of mutableTables.slice(2)) {
    await db.query(`TRUNCATE ${schema}.${table}`);
    await db.query(`INSERT INTO ${schema}.${table} SELECT * FROM public.${table}`);
  }
  const allHistory=await db.query('SELECT row_to_json(e) AS value FROM metadata_tag_evidence e ORDER BY source_id,remote_entity_id,provider,raw_name');
  const active=(await db.query(`SELECT source_id,remote_artist_id,name,musicbrainz_artist_id FROM public.catalog_artists WHERE missing_since IS NULL ORDER BY source_id,remote_artist_id`)).rows;
  const baseline=(await db.query(`SELECT DISTINCT source_id,remote_entity_id FROM resolved_entity_tags`)).rows;
  const disabled = new ArtistTagService(repo,[]);
  for(const a of active) await disabled.resolve(a.source_id,{ id:a.remote_artist_id,name:a.name,musicBrainzId:a.musicbrainz_artist_id,albums:[] });
  assert.deepEqual((await db.query('SELECT row_to_json(e) AS value FROM metadata_tag_evidence e ORDER BY source_id,remote_entity_id,provider,raw_name')).rows,allHistory.rows);
  const afterKeys=new Set((await db.query('SELECT DISTINCT source_id,remote_entity_id FROM resolved_entity_tags')).rows.map(r=>JSON.stringify(r)));
  assert.ok(baseline.every(r=>afterKeys.has(JSON.stringify(r))));
  pass(`all ${active.length} active artists retain historical evidence and no positive genre field becomes empty`);

  const noEvidence=(await db.query(`SELECT c.source_id,c.remote_entity_id,c.provider FROM metadata_provider_cache c
    WHERE NOT EXISTS(SELECT 1 FROM metadata_tag_evidence e WHERE e.source_id=c.source_id AND e.entity_type=c.entity_type
      AND e.remote_entity_id=c.remote_entity_id AND e.provider=c.provider) LIMIT 1`)).rows[0];
  assert.ok(noEvidence);
  const negative = await repo.artistEvidence(noEvidence.source_id,noEvidence.remote_entity_id,noEvidence.provider);
  await repo.putArtistEvidence(noEvidence.source_id,noEvidence.remote_entity_id,noEvidence.provider,[],12,negative.revision);
  assert.deepEqual((await repo.artistEvidence(noEvidence.source_id,noEvidence.remote_entity_id,noEvidence.provider)).evidence,[]);
  pass('a genuinely empty history can still be negatively cached');
  assert.throws(()=>new TagRepository({query:db.query,close:db.close}).resolveArtistTags(source,id),/transactional/);
  pass('transaction support is required; no unsafe fallback writes');
  console.log(JSON.stringify({ checks:count, activeArtists:active.length, realEvidenceRows:allHistory.rowCount }));
} finally {
  await db.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
}
