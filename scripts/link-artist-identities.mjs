// Server-only operation, audited under the exclusive Hirmos catalog gate.
import {createDatabase} from '../apps/api/dist/db/database.js';
import {ArtistUnions} from '../apps/api/dist/metadata/enrichment/artist-unions.js';
const required=name=>{if(!process.env[name])throw Error('Missing '+name);return process.env[name];};
const db=createDatabase(required('DATABASE_URL'));
try{
 const source=(await db.query(`SELECT id FROM music_sources WHERE enabled AND ($1::uuid IS NULL OR id=$1) ORDER BY updated_at DESC LIMIT 1`,[process.env.HIRMOS_SOURCE_ID??null])).rows[0];
 if(!source)throw Error('Enabled Hirmos source not found');
 const ids=[...new Set(required('HIRMOS_ARTIST_IDS').split(',').map(id=>id.trim()).filter(Boolean))];
 console.log(JSON.stringify(await new ArtistUnions(db).linkManual(source.id,ids,required('HIRMOS_CANONICAL_ARTIST_NAME'),process.env.HIRMOS_PREFERRED_ARTIST_ID?.trim()||null,required('HIRMOS_REVIEWER'))));
}finally{await db.close();}
