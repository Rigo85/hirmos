import type {Database} from '../../db/database.js';
import type {ObjectStore} from '../../cache/object-store.js';
import type {ThirdPartyTelemetry} from '../../integrations/third-party-request.js';
import {EnrichmentCoordinator} from './enrichment-coordinator.js';
import {EnrichmentWorker} from './enrichment-worker.js';
import {EnrichmentRefreshControl} from './enrichment-refresh-control.js';
import {PublishedArtistReader} from './published-artist-reader.js';
import {ListenBrainzMetadataProvider} from './listenbrainz-provider.js';
import {ListenBrainzRelatedProvider} from './listenbrainz-related-provider.js';
import {ListenBrainzDatabaseGate} from './listenbrainz-database-gate.js';
import {MusicBrainzSqlGenresProvider} from './musicbrainz-sql-genres-provider.js';
import {MusicBrainzSqlIdentityProvider} from './musicbrainz-sql-provider.js';
import {PostgresMusicBrainzReader,type MusicBrainzSqlReader} from './musicbrainz-sql-session.js';
import {localMusicBrainzLinks,localMusicBrainzNames} from './musicbrainz-local-links.js';
import {WikimediaMetadataProvider,wikimediaImageHosts} from './wikimedia-provider.js';
import {artistImageLoader} from './artist-image-loader.js';
import type {EnrichmentScope} from './enrichment-jobs.js';
import {MusicBrainzLinksProvider} from './musicbrainz-links-provider.js';
import {ReviewNotificationWorker,type ReportDelivery} from './review-notifications.js';
import {RecordingScan} from './recording-scan.js';
import {RelatedClosingPass} from './related-closing-pass.js';
import {enrichmentContextKey} from './enrichment-repository.js';
import {biographyLanguages} from './biography-policy.js';
import {GoogleTranslationProvider} from './google-translation-provider.js';
import {CachedBiographyTranslator} from './biography-translation.js';
import {WikipediaTranslationProvider} from './wikipedia-translation-provider.js';
import type {MetadataProvider} from './contracts.js';

/** One composition for the server and isolated preview. Provider enablement and
 * origin policy remain durable operator configuration; construction does not
 * enable providers, resolve identities or start work. */
export function createEnrichmentRuntime(db:Database,store:ObjectStore,options:{
  token:()=>string|null;telemetry?:ThirdPartyTelemetry;policyRevision?:string;scope?:EnrichmentScope;
  observe?:(event:object)=>void;fetch?:typeof fetch;identityRetryHours?:number;
  musicBrainzDatabaseUrl?:string;musicBrainzReader?:MusicBrainzSqlReader;
  reportDelivery?:ReportDelivery;
  translation?:{key:string;dailyCharacters?:number};
  rejectedResponse?:(event:{provider:string;diagnostic:string;row?:number;body:string})=>void;
}){
  const fetcher=options.fetch??fetch,telemetry=options.telemetry,revision=options.policyRevision??'metadata-en-sql-v4';
  const sql=options.musicBrainzReader??(options.musicBrainzDatabaseUrl?new PostgresMusicBrainzReader(options.musicBrainzDatabaseUrl,options.observe):null);
  const listenBrainzGate=new ListenBrainzDatabaseGate(db,options.observe);
  const listenBrainzFetch:typeof fetch=(input,init)=>listenBrainzGate.fetch(fetcher,input,init);
  const providers:MetadataProvider[]=[new ListenBrainzMetadataProvider(options.token,listenBrainzFetch,telemetry,process.env['NODE_ENV']==='production'?undefined:options.rejectedResponse,localMusicBrainzNames(db,sql)),
    new ListenBrainzRelatedProvider(listenBrainzFetch,telemetry,localMusicBrainzNames(db,sql)),new MusicBrainzSqlGenresProvider(sql,localMusicBrainzLinks(db)),
    new WikimediaMetadataProvider(fetcher,telemetry),
    new MusicBrainzLinksProvider(fetcher,telemetry,localMusicBrainzLinks(db)),
    new MusicBrainzSqlIdentityProvider(sql)];
  if(options.translation)providers.push(new WikipediaTranslationProvider(db,new CachedBiographyTranslator(db,
    new GoogleTranslationProvider(options.translation.key,fetcher,telemetry),options.translation.dailyCharacters??10000),fetcher,telemetry));
  else providers.push({id:'wikipedia-translation',capabilities:['biography'],observe:async()=>[
    {capability:'biography',result:{status:'failed',reason:'configuration',retryAt:null,diagnostic:'translation_not_configured'}}]});
  const coordinator=new EnrichmentCoordinator(db,async(_source,id)=>{
    const provider=providers.find(p=>p.id===id);if(!provider)throw Error('Metadata provider factory is not configured');return provider;
  },{revision,normalizedArtistUnions:true,identityRetryHours:options.identityRetryHours,providerOrder:['musicbrainz-links','wikimedia','wikipedia-translation'],identityProviders:['musicbrainz-identity'],imageProviderOrder:['musicbrainz-links','wikimedia'],popularProviderOrder:['listenbrainz'],
    relatedProviderOrder:['listenbrainz-related'],genreRules:[{provider:'musicbrainz',baseWeight:20,voteWeight:3,maxWeight:80}]},
  options.observe,{store,load:artistImageLoader(async()=>{throw Error('Source enrichment is not enabled by this policy');},
    new Map([['wikimedia',wikimediaImageHosts],['musicbrainz-resolved',wikimediaImageHosts],['musicbrainz-links',wikimediaImageHosts]]),telemetry)},options.scope);
  // Independent services make progress while another service waits/retries.
  // SQL leases still prevent duplicate jobs across workers/processes.
  const closing=new RelatedClosingPass(db,revision,enrichmentContextKey(biographyLanguages,'US'),['listenbrainz-related'],options.scope,options.observe);
  const workers=[['musicbrainz-identity','musicbrainz','musicbrainz-links'],['wikimedia'],['listenbrainz','listenbrainz-related'],
    ['wikipedia-translation']]
    .map(group=>new EnrichmentWorker({enqueueDue:()=>coordinator.enqueueDue(group),
      runNext:async(id,signal)=>{const worked=await coordinator.runNext(id,signal,group);
        if(!worked&&group.includes('musicbrainz-identity'))await closing.run(signal);return worked;
      }},options.observe,0,group.includes('musicbrainz-identity')||group.includes('listenbrainz')?60000:3600000));
  const recordingScan=new RecordingScan(db,sql,revision,options.scope,options.observe);
  const recordingWorker=new EnrichmentWorker(recordingScan,options.observe,0,60000);
  workers.push(recordingWorker);
  const reports=options.reportDelivery?new ReviewNotificationWorker(db,options.reportDelivery,options.observe):undefined;
  const worker={start:()=>{workers.forEach(w=>w.start());reports?.start();},wake:()=>workers.forEach(w=>w.wake()),
    stop:async()=>{await Promise.all([...workers.map(w=>w.stop()),reports?.stop()]);await sql?.close();}};
  return {coordinator,recordingWorker,reader:new PublishedArtistReader(db,store,revision),
    refresh:new EnrichmentRefreshControl(db,options.scope,()=>worker.wake()),worker,
    afterCatalogSync:async()=>{recordingWorker.wake(true);await coordinator.enqueueDue(providers.map(p=>p.id));worker.wake();}};
}
