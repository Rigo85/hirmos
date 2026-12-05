// Server-side administrative CLI. No credentials in arguments or output.
import {createDatabase} from '../apps/api/dist/db/database.js';
import {ArtistUnions} from '../apps/api/dist/metadata/enrichment/artist-unions.js';
const [command='list',auditId,other]=process.argv.slice(2);
if(!['list','undo','reject','pause','resume'].includes(command))throw Error('Usage: review-artist-unions.mjs list | undo AUDIT_ID | reject LEFT RIGHT | pause ARTIST PROVIDER | resume ARTIST PROVIDER');
const source=process.env.HIRMOS_SOURCE_ID;
if(!source||!process.env.DATABASE_URL)throw Error('DATABASE_URL and HIRMOS_SOURCE_ID are required');
const db=createDatabase(process.env.DATABASE_URL);
try{
 if(!(await db.query('SELECT 1 FROM music_sources WHERE id=$1',[source])).rowCount)throw Error('Hirmos source not found');
 const service=new ArtistUnions(db);
 if(command==='list')console.log(JSON.stringify({
  unions:(await db.query('SELECT * FROM artist_union_audit WHERE source_id=$1 ORDER BY created_at,id',[source])).rows,
  proposals:await service.proposals(source),
  unionReviews:await service.nameReviews(source),
  separations:(await db.query('SELECT * FROM artist_union_separations WHERE source_id=$1',[source])).rows,
 },null,2));
 else{
  if(!auditId||!process.env.HIRMOS_REVIEWER)throw Error('An audit ID and HIRMOS_REVIEWER are required');
  const reviewer=process.env.HIRMOS_REVIEWER;
  if(command!=='undo'&&!other)throw Error('Second argument required');
  console.log(JSON.stringify(command==='undo'?await service.undo(source,auditId,reviewer):command==='reject'?await service.reject(source,auditId,other,reviewer):await service.setPaused(source,auditId,other,command==='pause',reviewer)));
 }
}finally{await db.close();}
