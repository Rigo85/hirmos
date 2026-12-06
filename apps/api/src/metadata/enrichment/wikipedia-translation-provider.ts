import type {Database} from '../../db/database.js';
import type {ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import type {BiographyTranslator} from './biography-translation.js';
import type {EnrichmentRequest,MetadataObservation,MetadataProvider} from './contracts.js';
import {MusicBrainzLinksProvider} from './musicbrainz-links-provider.js';
import {localMusicBrainzLinks} from './musicbrainz-local-links.js';

/** Its own durable provider policy/queue: a translation quota or credential
 * failure must never suspend Wikimedia photos or original English biographies. */
export class WikipediaTranslationProvider implements MetadataProvider {
  readonly id='wikipedia-translation';readonly capabilities=['biography'] as const;
  readonly requestBudgetMs=30000;
  readonly identityRequirements={biography:{namespace:'musicbrainz',kind:'artist'}} as const;
  private readonly linked:MusicBrainzLinksProvider;
  constructor(private readonly db:Database,translator:BiographyTranslator,fetcher:typeof fetch=fetch,telemetry?:ThirdPartyTelemetry){
    this.linked=new MusicBrainzLinksProvider(fetcher,telemetry,localMusicBrainzLinks(db),translator);
  }
  async observe(request:EnrichmentRequest):Promise<readonly MetadataObservation[]>{
    if(!request.capabilities.includes('biography'))return [];
    request.signal?.throwIfAborted();
    const original=await this.db.query(`SELECT 1 FROM metadata_enrichment_selections s JOIN metadata_enrichment_targets t
      USING(source_id,remote_artist_id) WHERE s.source_id=$1 AND s.remote_artist_id=$2 AND s.capability='biography'
      AND s.identity_hash=t.identity_hash AND s.selected->'value'->>'language'='en'
      AND NOT (s.selected->'value' ? 'translation') AND length(btrim(s.selected->'value'->>'text'))>0`,
      [request.artist.sourceId,request.artist.preferredId]);
    if(original.rowCount)return [{capability:'biography',result:{status:'unsupported'}}];
    const [observation]=await this.linked.observe({...request,capabilities:['biography'],languages:['en']});
    if(!observation)return [{capability:'biography',result:{status:'failed',reason:'invalid_response',retryAt:null}}];
    if(observation.result.status==='found'||observation.result.status==='empty'){
      if(observation.capability==='biography'&&observation.result.status==='found'&&!observation.result.value.translation)
        return [{capability:'biography',result:{status:'unsupported'}}];
      observation.result.provenance.provider=this.id;
    }
    return [observation];
  }
}
