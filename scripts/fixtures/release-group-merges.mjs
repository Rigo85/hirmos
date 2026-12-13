import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Only these group/edition identities and FK moves come from packet 31/190936.
// The tracks, extra editions and local library are synthetic controls.
const moves=[
 ['Bella Ciao (English)',5094379,'79615749-9e00-45d1-aff9-a7933b8351c0',5172381,'ffa53da9-4068-44b7-bb3d-9c317539a1cc',6124638,'a48e22af-f615-4d36-b684-1b9e16854147'],
 ['Unity',1815221,'d64c1e5d-f167-44d1-8834-2965e94af35b',205888,'92d5a3a1-a2c4-33cc-80ea-3e58ba4d0cbd',1978001,'d0648b2d-721c-4783-854d-14d30e346f0e'],
 ["In A World We Don't Belong (Pt.1)",4602997,'68ca60dc-b274-4865-9cba-7b16e7950837',4765169,'64d9a1fe-674a-477a-b250-b333e427d95f',5518617,'62aba29d-5afe-471c-8eec-64e08703bfaa'],
];

export async function verifyReleaseGroupMerges({db,mb,source,refresh,generation}){
 await mb.query(`CREATE TABLE musicbrainz.release_group(id int PRIMARY KEY,gid uuid UNIQUE);
  ALTER TABLE musicbrainz.release ADD release_group int REFERENCES musicbrainz.release_group;
  CREATE TABLE musicbrainz.release_group_gid_redirect(gid uuid PRIMARY KEY,new_id int REFERENCES musicbrainz.release_group);
  CREATE TABLE musicbrainz.release_group_secondary_type(id int PRIMARY KEY,name text);
  CREATE TABLE musicbrainz.release_group_secondary_type_join(release_group int,secondary_type int)`);
 const unrelated=randomUUID(),ids=[];
 await mb.query('INSERT INTO musicbrainz.release_group VALUES(800,$1)',[unrelated]);
 for(const [i,[album,old,oldGid,target,newGid,release,releaseGid]] of moves.entries()){
  const song='Fixture song '+i,base=100+i*10;
  await db.query("INSERT INTO catalog_tracks(source_id,remote_track_id,remote_artist_id,title,artist_name,album_name,duration_ms) VALUES($1,$2,'artist',$3,'Artist',$4,100000)",[source,'group-'+i,song,album]);
  await mb.query('INSERT INTO musicbrainz.release_group VALUES($1,$2),($3,$4)',[old,oldGid,target,newGid]);
  // Second case: same group after the merge but two distinct recordings.
  // Third case: a third unrelated group keeps the same album name.
  const rec=randomUUID();ids.push(rec);
  await mb.query("INSERT INTO musicbrainz.recording VALUES($1,$2,$3,100000,'',1)",[base,rec,song]);
  if(i===1)await mb.query("INSERT INTO musicbrainz.recording VALUES($1,$2,$3,100000,'',1)",[base+1,randomUUID(),song]);
  for(const [j,group] of (i===2?[old,target,800]:[old,target]).entries()){
   const n=base+j,r=j===0?release:n;
   await mb.query('INSERT INTO musicbrainz.release VALUES($1,$2,$3,$4)',[r,j===0?releaseGid:randomUUID(),album,group]);
   await mb.query("INSERT INTO musicbrainz.medium VALUES($1,$2,'',1)",[n,r]);
   await mb.query('INSERT INTO musicbrainz.track VALUES($1,$2,$3,100000,$4,1,$1,1)',[n,randomUUID(),song,i===1?base+j:base]);
  }
 }
 const latest=async()=>(await db.query('SELECT sha256,document FROM metadata_recording_correspondence_evidence WHERE source_id=$1 ORDER BY observed_at DESC LIMIT 1',[source])).rows[0];
 const decision=(doc,i)=>doc.decisions.find(d=>d.trackId==='group-'+i);
 const groupFor=(doc,release)=>doc.observations.find(o=>o.edition?.id===release)?.edition.groupId;
 await generation();await refresh();const before=await latest();
 for(const [i,[,,oldGid,,,,releaseGid]] of moves.entries()){
  assert.equal(groupFor(before.document,releaseGid),oldGid);
  assert.equal(decision(before.document,i).localEdition.reason,'album_homonyms');
 }
 await mb.query('BEGIN');
 try{
  for(const [,old,oldGid,target,,release] of moves){
   assert.equal((await mb.query('UPDATE musicbrainz.release SET release_group=$1 WHERE id=$2 AND release_group=$3',[target,release,old])).rowCount,1);
   await mb.query('DELETE FROM musicbrainz.release_group WHERE id=$1',[old]);
   await mb.query('INSERT INTO musicbrainz.release_group_gid_redirect VALUES($1,$2)',[oldGid,target]);
  }
  await generation();await mb.query('COMMIT');
 }catch(e){await mb.query('ROLLBACK');throw e;}
 await refresh();const after=await latest();
 assert.notEqual(after.document.generation,before.document.generation);
 for(const [i,[album,,,,newGid,,releaseGid]] of moves.entries()){
  assert.equal(groupFor(after.document,releaseGid),newGid);
  const d=decision(after.document,i);
  if(i===0){assert.equal(d.localEdition.state,'known');assert.equal(d.recordingId,ids[i]);}
  if(i===1){assert.equal(d.localEdition.state,'known');assert.equal(d.candidates.length,2);assert.equal(d.recordingId,null);}
  if(i===2){assert.equal(d.localEdition.reason,'album_homonyms');assert.ok(after.document.observations.some(o=>o.edition?.groupId===unrelated));}
  console.log('PASS release-group merge:',album);
 }
 assert.deepEqual((await db.query('SELECT document FROM metadata_recording_correspondence_evidence WHERE sha256=$1',[before.sha256])).rows[0].document,before.document);
 console.log('PASS group changes leave prior scan evidence intact');
}
