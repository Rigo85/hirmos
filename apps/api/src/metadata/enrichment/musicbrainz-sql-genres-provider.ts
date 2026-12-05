import {confirmedArtistId,type EnrichmentRequest,type MetadataObservation,type MetadataProvider,type Provenance} from './contracts.js';
import {MusicBrainzSqlError,type MusicBrainzSqlReader,snapshotKey} from './musicbrainz-sql-session.js';

/** Same genre whitelist/votes as MusicBrainz inc=genres, from the snapshot that
 * established this identity. Raw folksonomy tags are not all musical genres. */
export class MusicBrainzSqlGenresProvider implements MetadataProvider {
 readonly id='musicbrainz';readonly capabilities=['genres'] as const;
 readonly identityRequirements={genres:{namespace:'musicbrainz',kind:'artist'}} as const;
 constructor(private readonly reader:MusicBrainzSqlReader|null,
  private readonly identitySnapshot:(request:EnrichmentRequest,id:string)=>Promise<{generation:string}|null>){}
 async generation(signal?:AbortSignal){
  if(!this.reader)throw new MusicBrainzSqlError('not-ready');
  return this.reader.read(Date.now()+5000,signal,async s=>{
   // Probe table/column access too: the identity profile alone cannot prove
   // that the genre import and reader privileges are present.
   await s.query(`SELECT g.name,t.count FROM musicbrainz.artist_tag t JOIN musicbrainz.tag ON tag.id=t.tag
    JOIN musicbrainz.genre g ON g.name=tag.name WHERE false`);
   return snapshotKey(s.snapshot);
  });
 }
 async observe(request:EnrichmentRequest):Promise<readonly MetadataObservation[]>{
  request.signal?.throwIfAborted();if(!request.capabilities.includes('genres'))return [];
  const id=confirmedArtistId(request.artist,'musicbrainz');
  if(!id)return [{capability:'genres',result:{status:'unresolved',reason:'identity_required'}}];
  try{
   if(!this.reader)throw new MusicBrainzSqlError('not-ready');
   const identity=await this.identitySnapshot(request,id);
   if(!identity)return [{capability:'genres',result:{status:'unresolved',reason:'identity_required'}}];
   const {value,generation}=await this.reader.read(request.deadlineAt,request.signal,async s=>{
    const generation=snapshotKey(s.snapshot);
    if(generation!==identity.generation||request.dataGeneration&&generation!==request.dataGeneration)
     throw new MusicBrainzSqlError('generation-changed');
    const artists=await s.query('SELECT id FROM musicbrainz.artist WHERE gid=$1::uuid',[id]);
    if(artists.length!==1)throw new MusicBrainzSqlError('invalid-data');
    // MusicBrainz Server Data::EntityTag::find_genres_for_entities uses this
    // exact tag.name=genre.name join. Preserve positive votes as Hirmos did.
    const rows=await s.query<{name:string;score:number}>(`SELECT g.name,t.count score FROM musicbrainz.artist_tag t
     JOIN musicbrainz.tag ON tag.id=t.tag JOIN musicbrainz.genre g ON g.name=tag.name
     WHERE t.artist=$1 ORDER BY g.name COLLATE "C" LIMIT 501`,[artists[0]!.id]);
    if(rows.length>500)throw new MusicBrainzSqlError('limit');
    const names=new Set<string>();
    for(const row of rows){const key=row.name.normalize('NFKC').toLowerCase();
     if(!row.name.trim()||row.name.length>4000||!Number.isSafeInteger(row.score)||names.has(key))throw new MusicBrainzSqlError('invalid-data');
     names.add(key);
    }
    return {value:rows.filter(r=>r.score>0),generation};
   });
   const provenance:Provenance={provider:this.id,observedAt:new Date().toISOString(),persistence:'allowed',
    origin:{certainty:'declared',providers:['musicbrainz'],evidence:[`musicbrainz-sql:${generation}`]},
    attribution:[{name:'MusicBrainz',url:`https://musicbrainz.org/artist/${id}`,license:'CC-BY-NC-SA-3.0'}]};
   return [{capability:'genres',result:value.length?{status:'found',value,provenance}:{status:'empty',provenance}}];
  }catch(error){request.signal?.throwIfAborted();if(!(error instanceof MusicBrainzSqlError))throw error;
   if(error.code==='generation-changed')return [{capability:'genres',result:{status:'unresolved',reason:'identity_pending'}}];
   return [{capability:'genres',result:{status:'failed',reason:error.code==='not-ready'?'configuration':
    error.code==='limit'||error.code==='invalid-data'?'invalid_response':'temporary',diagnostic:`sql-${error.code}`,retryAt:null}}];
  }
 }
}
