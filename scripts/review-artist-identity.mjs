// Local operator command, not a public API. Credentials come from the environment.
// Inspect first; apply the explicit review JSON with its expected revisions.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {createDatabase} from '../apps/api/dist/db/database.js';
import {identityCatalog} from '../apps/api/dist/metadata/enrichment/artist-identity-publication.js';
import {matchLevel,identityTitle,identityAlbum} from '../apps/api/dist/metadata/enrichment/identity-catalog-policy.js';
import {prepareArtist} from '../apps/api/dist/metadata/enrichment/catalog-context.js';
import {ArtistIdentityRepository} from '../apps/api/dist/metadata/enrichment/artist-identity-repository.js';
import {EnrichmentJobs} from '../apps/api/dist/metadata/enrichment/enrichment-jobs.js';
import {ReviewReports} from '../apps/api/dist/metadata/enrichment/review-reports.js';
import {correctArtistIdentity} from '../apps/api/dist/metadata/enrichment/artist-identity-correction.js';
const {values}=parseArgs({options:{source:{type:'string'},artist:{type:'string'},policy:{type:'string'},review:{type:'string'},retry:{type:'boolean',default:false},apply:{type:'boolean',default:false},json:{type:'boolean',default:false}}});
assert.ok(process.env.DATABASE_URL,'DATABASE_URL is required');
assert.match(new URL(process.env.DATABASE_URL).pathname,/^\/hirmos(?:[_-][a-zA-Z0-9_-]+)?$/);
const db=createDatabase(process.env.DATABASE_URL);
try{
 if(values.review){
  const input=JSON.parse(await readFile(values.review,'utf8'));
  if(values.apply)console.log(JSON.stringify(await correctArtistIdentity(db,input)));
  else console.log(JSON.stringify({apply:false,review:input}));
 }else{
  assert.ok(values.source&&values.artist&&values.policy,'Supply --source, --artist and --policy');
  const p=await prepareArtist(db,values.source,values.artist,values.policy);
  if(values.retry){
   assert.ok(values.apply,'--retry requires --apply; paused jobs remain paused');
   const queued=await new EnrichmentJobs(db).requestIdentity(p.sourceId,p.artistId);await new ReviewReports(db).enroll(p.sourceId);
   console.log(JSON.stringify({queued,sourceId:p.sourceId,artistId:p.artistId}));
  }
  const reviewCase=(await db.query('SELECT id,state,reason,revision,payload FROM metadata_review_cases WHERE source_id=$1 AND remote_artist_id=$2 ORDER BY last_seen_at DESC LIMIT 1',[p.sourceId,p.artistId])).rows[0];
  const links=await new ArtistIdentityRepository(db).links(values.source,values.artist,values.policy);
  const searches=(await db.query(`SELECT context_key,state,updated_at FROM metadata_artist_search_progress
   WHERE source_id=$1 AND remote_artist_id=$2 ORDER BY updated_at DESC LIMIT 5`,[p.sourceId,p.artistId])).rows;
  if(values.json)console.log(JSON.stringify({sourceId:p.sourceId,requestedId:p.artistId,selectionRevision:values.policy,
   expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,links,reviewCase,searches},null,2));
  else{
   const catalog=await identityCatalog(db,p),latest=reviewCase?{state:{reason:reviewCase.reason,catalog:{cursor:reviewCase.payload.tracks.length},
    candidates:reviewCase.payload.candidates.map(c=>({...c,corroboration:{catalog:c.catalog}})),documents:reviewCase.payload.documents}}:searches[0];
   console.log(`${p.context.name} — ${catalog.length} pistas locales`);
   console.log(`Estado: ${latest?.state.reason??'sin observación'}; progreso: ${latest?.state.catalog?.cursor??0}/${catalog.length}`);
   for(const c of latest?.state.candidates??[]){
    console.log(`\n${c.name} — ${c.attributes?.description??'sin descripción'}`);
    console.log(`${c.attributes?.type??'?'} / ${c.attributes?.country??'?'} / ${c.attributes?.begin??'?'}–${c.attributes?.end??'?'}`);
    console.log(`https://musicbrainz.org/artist/${c.reference.id}`);
    for(const m of c.corroboration?.catalog?.matches??[]){
     const local=catalog.find(t=>t.id===m.localTrackId);if(!local)continue;
     console.log(`  Local: ${local.title} | ${local.album} | ${local.releaseYear??'?'} | ${local.durationMs??'?'} ms | disco ${local.discNumber??'?'} pista ${local.trackNumber??'?'}`);
     console.log(`  Evidencia ${matchLevel(local,m)}: ${m.title} | ${m.description??''} | ${m.durationMs??'?'} ms`);
     console.log(`  https://musicbrainz.org/recording/${m.recordingId}`);
     if(m.release)console.log(`  ${m.release.title} — https://musicbrainz.org/release/${m.release.id}`);
    }
   }
   const candidates=new Set((latest?.state.candidates??[]).map(c=>c.reference.id));
   const suggestions=new Set();
   for(const doc of latest?.state.documents??[]){
    if(!/\/ws\/2\/release\/[0-9a-f-]+\?/.test(doc.url))continue;
    const body=(await db.query('SELECT body FROM metadata_identity_query_cache WHERE query_hash=$1',[createHash('sha256').update(doc.url).digest('hex')])).rows[0]?.body;
    if(!body)continue;
    for(const medium of body.media??[])for(const t of medium.tracks??[]){
     const locals=catalog.filter(l=>identityAlbum(l.album)===identityAlbum(body.title)&&identityTitle(l.title).base===identityTitle(t.title).base);
     if(!locals.length)continue;
     for(const credit of t['artist-credit']??t.recording?.['artist-credit']??[]){
      if(candidates.has(credit.artist.id))continue;
      const message=`Sugerencia para revisión, sin confirmar: ${locals[0].title} | ${body.title} → ${credit.artist.name} https://musicbrainz.org/artist/${credit.artist.id}`;
      suggestions.add(message);
     }
    }
   }
   for(const suggestion of suggestions)console.log(suggestion);
   console.log('\nPara preparar una revisión con revisiones esperadas: repetir con --json.');
  }
 }
}finally{await db.close();}
