import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {CatalogRepository} from '../apps/api/dist/activity/catalog-repository.js';
import {transactionDatabase} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
export async function testCanonicalCards({db,fixture,pass}){
 const d=fixture.decisions.find(d=>d.memberIds.length>1),repo=new CatalogRepository(db),source=d.sourceId;
 const before=(await db.query('SELECT count(*)::int n FROM catalog_artists WHERE source_id=$1 AND missing_since IS NULL',[source])).rows[0].n;
 const expected=before-d.memberIds.length+1;
 assert.equal((await repo.stats(source)).artists,expected);
 const pages=[];for(let offset=0;offset<expected+11;offset+=11)pages.push(...await repo.listArtists(source,11,offset));
 assert.equal(pages.length,expected);assert.equal(new Set(pages.map(a=>a.id)).size,expected);
 assert.deepEqual(pages.filter(a=>d.memberIds.includes(a.id)).map(a=>a.id),[d.preferredId]);
 const names=(await db.query('SELECT name FROM catalog_artists WHERE source_id=$1 AND remote_artist_id=ANY($2::text[])',[source,d.memberIds])).rows;
 for(const {name} of names){const r=await repo.search(source,name,0);assert.deepEqual(r.artists.filter(a=>d.memberIds.includes(a.id)).map(a=>a.id),[d.preferredId]);}
 const lib=await repo.artistLibrary(source,d.memberIds);assert.equal(pages.find(a=>a.id===d.preferredId).albumCount,lib.albums.length);
 assert.equal((await repo.search(randomUUID(),names[0].name,0)).artists.length,0);
 pass('canonical cards group before pagination/counting, retain all aliases and do not cross sources');
 const rollback=new Error('rollback-canonical-faults');
 await assert.rejects(db.transaction(async tx=>{
  const r=new CatalogRepository(transactionDatabase(tx));
  await tx.query('UPDATE canonical_artist_members SET preferred_for_navigation=false WHERE source_id=$1',[source]);
  assert.equal((await r.stats(source)).artists,before);
  // A matching name without an explicit union must remain independently visible.
  const foreign=(await tx.query('SELECT remote_artist_id FROM catalog_artists WHERE source_id=$1 AND remote_artist_id<>ALL($2::text[]) AND missing_since IS NULL LIMIT 1',[source,d.memberIds])).rows[0].remote_artist_id;
  await tx.query('UPDATE catalog_artists SET name=$3 WHERE source_id=$1 AND remote_artist_id=$2',[source,foreign,names[0].name]);
  assert.ok((await r.search(source,names[0].name,0)).artists.some(a=>a.id===foreign));
  throw rollback;
 }),e=>e===rollback);
 assert.equal((await repo.stats(source)).artists,expected);
 pass('no preference or a matching name cannot invent an artist merge; fault experiment rolled back');
}
