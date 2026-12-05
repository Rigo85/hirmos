import type {Database} from '../../db/database.js';
import {TopSongsRepository,type TopSongsRefreshControl,type TopSongsQueueStats} from '../../cache/top-songs-repository.js';
import {EnrichmentJobs,type EnrichmentScope} from './enrichment-jobs.js';

/** Existing admin API and projection, with work owned by the new coordinator. */
export class EnrichmentRefreshControl implements TopSongsRefreshControl {
  constructor(private readonly db:Database,private readonly scope?:EnrichmentScope,private readonly wake:()=>void=()=>{}){}
  async enqueueAll(sourceId:string):Promise<number>{
    const queued=await new EnrichmentJobs(this.db,this.scope).requestPopular(sourceId);
    // Queue is already durable; a scheduling hint cannot undo the accepted request.
    if(queued)try{this.wake();}catch{}
    return queued;
  }
  async stats(sourceId?:string):Promise<TopSongsQueueStats>{
    let current=await new TopSongsRepository(this.db).stats(sourceId);
    const rows=(await this.db.query<{status:string;n:string}>(`SELECT j.status,count(*)::text n
      FROM background_jobs j JOIN metadata_enrichment_providers p
        ON p.source_id=(j.payload->>'sourceId')::uuid AND p.provider=j.payload->>'provider'
      WHERE j.kind='metadata_enrichment' AND 'popular'=ANY(p.capabilities)
        AND ($1::uuid IS NULL OR p.source_id=$1)
        AND ($2::jsonb IS NULL OR j.payload->>'sourceId'=$2->>'sourceId' AND ($2->'artistIds') ? (j.payload->>'remoteId'))
      GROUP BY j.status`,[sourceId??null,this.scope?JSON.stringify(this.scope):null])).rows;
    if(this.scope){
      const totals=(await this.db.query<{artists:string;useful:string;empty:string;stale:string}>(`SELECT count(*)::text artists,
        count(*) FILTER(WHERE EXISTS(SELECT 1 FROM artist_top_songs_items i WHERE i.source_id=a.source_id AND i.remote_artist_id=a.remote_artist_id))::text useful,
        count(*) FILTER(WHERE s.last_check_outcome='empty')::text empty,
        count(*) FILTER(WHERE s.next_refresh_at<=clock_timestamp())::text stale
        FROM catalog_artists a LEFT JOIN artist_top_songs_state s USING(source_id,remote_artist_id)
        WHERE a.source_id=$1 AND a.remote_artist_id=ANY($2::text[]) AND a.missing_since IS NULL
          AND ($3::uuid IS NULL OR a.source_id=$3)`,[this.scope.sourceId,this.scope.artistIds,sourceId??null])).rows[0];
      current={...current,artists:Number(totals?.artists??0),useful:Number(totals?.useful??0),
        empty:Number(totals?.empty??0),stale:Number(totals?.stale??0)};
    }
    const counts=new Map(rows.map(r=>[r.status,Number(r.n)]));
    return {...current,pending:counts.get('pending')??0,running:counts.get('running')??0,
      completed:counts.get('completed')??0,failed:counts.get('failed')??0};
  }
}
