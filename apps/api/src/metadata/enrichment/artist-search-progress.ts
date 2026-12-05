import type {Database} from '../../db/database.js';
import type {IdentityCandidate} from './contracts.js';

export interface ArtistSearchState {
  query:string;offset:number;total:number|null;seenIds:string[];candidates:IdentityCandidate[];
  documents:{url:string;sha256:string}[];cycles:number;complete:boolean;reason:string;
  partition?:{prefixes:string[];index:number;rootTotal:number;priorSeen:number};
  pagination?:{pass:number;changes:number;blocked:boolean};
  boundaryScore:number|null;updatedAt:number; catalog?:{cursor:number;blocked:boolean};
}
export interface ArtistSearchCheckpoint {revision:string;state:ArtistSearchState}
export interface ArtistSearchProgress {
  cached?(key:string):Promise<unknown|null>;
  cache?(key:string,body:unknown):Promise<void>;
  evict?(keys:string[]):Promise<void>;
  load(sourceId:string,artistId:string,key:string):Promise<ArtistSearchCheckpoint|null>;
  save(sourceId:string,artistId:string,key:string,state:ArtistSearchState,revision:string|null):Promise<void>;
}
export class PostgresArtistSearchProgress implements ArtistSearchProgress {
  constructor(private readonly db:Database){}
  async cached(key:string){return (await this.db.query<{body:unknown}>(`SELECT body FROM metadata_identity_query_cache WHERE query_hash=$1 AND expires_at>clock_timestamp()`,[key])).rows[0]?.body??null;}
  async evict(keys:string[]){await this.db.query('DELETE FROM metadata_identity_query_cache WHERE query_hash=ANY($1::text[])',[keys]);}
  async cache(key:string,body:unknown){
    await this.db.query(`DELETE FROM metadata_identity_query_cache WHERE query_hash IN
      (SELECT query_hash FROM metadata_identity_query_cache WHERE expires_at<clock_timestamp() ORDER BY expires_at LIMIT 100)`);
    await this.db.query(`INSERT INTO metadata_identity_query_cache(query_hash,body,expires_at) VALUES ($1,$2,clock_timestamp()+interval '7 days')
      ON CONFLICT(query_hash) DO UPDATE SET body=EXCLUDED.body,expires_at=EXCLUDED.expires_at`,[key,JSON.stringify(body)]);
  }
  async load(sourceId:string,artistId:string,key:string){
    return (await this.db.query<ArtistSearchCheckpoint>(`SELECT revision::text,state FROM metadata_artist_search_progress
      WHERE source_id=$1 AND remote_artist_id=$2 AND context_key=$3`,[sourceId,artistId,key])).rows[0]??null;
  }
  async save(sourceId:string,artistId:string,key:string,state:ArtistSearchState,revision:string|null){
    if(Buffer.byteLength(JSON.stringify(state))>2*1024*1024)throw Error('Search checkpoint too large');
    const r=await this.db.query(`INSERT INTO metadata_artist_search_progress(source_id,remote_artist_id,context_key,state)
      SELECT $1,$2,$3,$4::jsonb WHERE $5::bigint IS NULL
      ON CONFLICT DO NOTHING RETURNING 1`,[sourceId,artistId,key,JSON.stringify(state),revision]);
    if(r.rowCount)return;
    const update=await this.db.query(`UPDATE metadata_artist_search_progress SET state=$4::jsonb,revision=revision+1,updated_at=clock_timestamp()
      WHERE source_id=$1 AND remote_artist_id=$2 AND context_key=$3 AND revision=$5::bigint RETURNING 1`,[sourceId,artistId,key,JSON.stringify(state),revision]);
    if(!update.rowCount)throw Error('Search checkpoint superseded');
  }
}
