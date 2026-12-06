import type {Database} from '../../db/database.js';
import {prepareArtist} from './catalog-context.js';
import {RelatedRepository} from './related-repository.js';
import type {EnrichmentScope} from './enrichment-jobs.js';

interface State {source_id:string;signature:string;busy:boolean}
/** Second local pass after runnable enrichment drains. Completed selections are
 * durable; the small in-memory receipt only avoids repeating idle polls. Restart
 * deliberately repeats the idempotent pass, including after an interrupted run.
 * No provider factory or HTTP client is available here. */
export class RelatedClosingPass {
  private readonly completed=new Map<string,string>();
  public constructor(private readonly db:Database,private readonly revision:string,
    private readonly key:string,private readonly order:readonly string[],private readonly scope?:EnrichmentScope,
    private readonly observe:(event:object)=>void=()=>{}){}

  public async run(signal?:AbortSignal):Promise<void>{
    for(const state of await this.states()){
      signal?.throwIfAborted();
      if(state.busy||this.completed.get(state.source_id)===state.signature)continue;
      const artists=(await this.db.query<{remote_artist_id:string}>(`SELECT DISTINCT e.remote_artist_id
        FROM metadata_enrichment_evidence e JOIN metadata_enrichment_providers p USING(source_id,provider)
        JOIN hirmos_artist_navigation n ON n.source_id=e.source_id AND n.remote_artist_id=e.remote_artist_id
        WHERE e.source_id=$1 AND e.capability='related' AND e.context_key=$2
          AND e.provider=ANY($3::text[]) AND p.fetch_enabled AND n.preferred_id=e.remote_artist_id
          AND e.positive IS NOT NULL AND e.positive_expires_at>clock_timestamp()
          AND NOT hirmos_metadata_paused(e.source_id,e.remote_artist_id,e.provider)
          AND ($4::text[] IS NULL OR e.remote_artist_id=ANY($4::text[])) ORDER BY e.remote_artist_id`,
      [state.source_id,this.key,this.order,this.scope?.artistIds??null])).rows;
      let changed=0;
      for(const artist of artists){
        signal?.throwIfAborted();
        const p=await prepareArtist(this.db,state.source_id,artist.remote_artist_id,this.revision);
        const result=await new RelatedRepository(this.db).revalidate(p,this.key,this.order);
        if(result==='published'||result==='validated')changed++;
      }
      const after=(await this.states()).find(s=>s.source_id===state.source_id);
      // Work that arrived during this pass requires another pass at the next idle.
      if(after&&!after.busy&&after.signature===state.signature){
        this.completed.set(state.source_id,state.signature);
        try{this.observe({outcome:'related_closing_completed',sourceId:state.source_id,artists:artists.length,changed});}catch{/* optional telemetry */}
      }
    }
  }

  private async states():Promise<State[]>{
    return (await this.db.query<State>(`SELECT s.id::text source_id,
      md5(jsonb_build_array(r.revision,
        (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.provider) FROM metadata_enrichment_providers p WHERE p.source_id=s.id),
        (SELECT jsonb_agg(jsonb_build_array(p.remote_artist_id,p.provider,p.active) ORDER BY p.remote_artist_id,p.provider)
          FROM metadata_artist_pauses p WHERE p.source_id=s.id),
        (SELECT jsonb_agg(jsonb_build_array(j.id,j.status,j.updated_at,j.attempts) ORDER BY j.id)
          FROM background_jobs j WHERE j.kind='metadata_enrichment' AND j.payload->>'sourceId'=s.id::text))::text) signature,
      EXISTS(SELECT 1 FROM background_jobs j
        JOIN metadata_enrichment_providers p ON p.source_id=s.id AND p.provider=j.payload->>'provider' AND p.fetch_enabled
        JOIN catalog_artists a ON a.source_id=s.id AND a.remote_artist_id=j.payload->>'remoteId' AND a.missing_since IS NULL
        WHERE j.kind='metadata_enrichment' AND j.payload->>'sourceId'=s.id::text
          AND ($2::text[] IS NULL OR a.remote_artist_id=ANY($2::text[]))
          AND NOT hirmos_metadata_paused(s.id,a.remote_artist_id,p.provider)
          AND ((j.status='running' AND j.lease_expires_at>clock_timestamp()) OR
            ((j.status IN ('pending','failed') AND j.available_at<=clock_timestamp()
              OR j.status='running' AND j.lease_expires_at<=clock_timestamp())
            AND (p.blocked_reason IS NULL OR p.retry_at<=clock_timestamp())))) busy
      FROM music_sources s JOIN metadata_enrichment_revisions r ON r.source_id=s.id
      WHERE s.enabled AND ($1::uuid IS NULL OR s.id=$1) ORDER BY s.id`,[this.scope?.sourceId??null,this.scope?.artistIds??null])).rows;
  }
}
