import type {EnrichmentRequest,MetadataObservation,MetadataProvider,Provenance} from './contracts.js';
import {identityPlaceholder} from './identity-catalog-policy.js';
import {resolveArtistIdentity} from './artist-identity-resolution.js';
import {MusicBrainzSqlError,type MusicBrainzSqlReader,snapshotKey} from './musicbrainz-sql-session.js';
import {readArtistEvidence} from './musicbrainz-sql-catalog.js';

/** Replaces the HTTP identity provider in runtime composition. An unavailable
 * local database is a technical failure, never permission to fall back to HTTP. */
export class MusicBrainzSqlIdentityProvider implements MetadataProvider {
 readonly id='musicbrainz-identity';readonly capabilities=['identity'] as const;
 readonly identitySchedule='on-change' as const;
 readonly execution='local-sql' as const;
 readonly implementationRevision='sql-identity-v4-revalidation-4';
 constructor(private readonly reader:MusicBrainzSqlReader|null){}
 async generation(signal?:AbortSignal){
  if(!this.reader)throw new MusicBrainzSqlError('not-ready');
  return this.reader.read(Date.now()+5000,signal,async session=>{
   await probeIdentityAccess(session);return snapshotKey(session.snapshot);
  });
 }
 async observe(request:EnrichmentRequest):Promise<readonly MetadataObservation[]>{
  if(!request.capabilities.includes('identity'))return [];
  if(identityPlaceholder(request.artist.name))return [{capability:'identity',result:{status:'unresolved',reason:'placeholder'}}];
  try{
   if(!this.reader)throw new MusicBrainzSqlError('not-ready');
   const evidence=await this.reader.read(request.deadlineAt,request.signal,session=>{
    if(request.dataGeneration&&request.dataGeneration!==snapshotKey(session.snapshot))throw new MusicBrainzSqlError('generation-changed');
    return readArtistEvidence(session,request);
   },request.onProgress);
   const provenance:Provenance={provider:this.id,observedAt:new Date().toISOString(),persistence:'allowed',attribution:[],
    origin:{certainty:'declared',providers:['musicbrainz'],evidence:[`musicbrainz-sql:${evidence.generation}`]}};
   const decision=resolveArtistIdentity(request.artist,evidence.candidates,request.identityCatalog);
   // Save locally sourced relations with the confirmed candidate. External QID
   // validation/content fetching is separate from selecting the MB identity.
   const manual=request.artist.confirmedIdentities.find(i=>i.authority==='manual'&&i.reference.namespace==='musicbrainz'&&i.identityRevision===request.artist.identityRevision);
   const selected=manual?evidence.candidates.find(c=>c.reference.id===manual.reference.id):decision.status==='confirmed'?decision.candidate:null;
   if(selected)selected.relations={generation:evidence.generation,links:evidence.relations};
   return [{capability:'identity',result:evidence.candidates.length?{status:'found',value:evidence.candidates,provenance}:{status:'empty',provenance}}];
  }catch(error){request.signal?.throwIfAborted();
   if(!(error instanceof MusicBrainzSqlError))throw error;
   return [{capability:'identity',result:{status:'failed',reason:error.code==='not-ready'?'configuration':error.code==='limit'?'permanent':'temporary',diagnostic:`sql-${error.code}`,retryAt:null}}];
  }
 }
}

/** Readiness must prove the access used by identity, not only profile access.
 * WHERE false checks privileges/columns without reading the MusicBrainz corpus. */
async function probeIdentityAccess(s:import('./musicbrainz-sql-session.js').MusicBrainzSqlSession){
 await s.query(`SELECT hirmos_mb_search.key_v1(''),hirmos_mb_search.album_key_v1('')`);
 await s.query(`SELECT a.id,a.gid,a.name,a.comment,a.type,a.area,a.begin_date_year,a.end_date_year,
  al.id,al.artist,al.name,al.type,al.locale,al.primary_for_locale,aty.name,alt.name,ar.name,
  c.artist,c.artist_credit,c.name,c.position,r.id,r.gid,r.name,r.comment,r.length,r.artist_credit,
  t.id,t.gid,t.name,t.length,t.artist_credit,t.recording,t.medium,t.position,
  m.id,m.release,m.position,m.track_count,rel.id,rel.gid,rel.name,rel.artist_credit,
  urel.id,urel.entity0,urel.entity1,urel.link,l.id,l.link_type,l.ended,lt.id,lt.name,u.id,u.url
  FROM musicbrainz.artist a,musicbrainz.artist_alias al,musicbrainz.artist_type aty,
   musicbrainz.artist_alias_type alt,musicbrainz.area ar,musicbrainz.artist_credit_name c,
   musicbrainz.recording r,musicbrainz.track t,musicbrainz.medium m,musicbrainz.release rel,
   musicbrainz.l_artist_url urel,musicbrainz.link l,musicbrainz.link_type lt,musicbrainz.url u WHERE false`);
}
