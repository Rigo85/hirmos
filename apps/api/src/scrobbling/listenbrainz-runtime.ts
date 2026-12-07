import type {Database} from '../db/database.js';
import {SourceCredentialCipher} from '../music-source/source-credential-cipher.js';
import {ListenBrainzDatabaseGate} from '../metadata/enrichment/listenbrainz-database-gate.js';
import {ListenBrainzClient} from './listenbrainz-client.js';
import {ListenBrainzRepository} from './listenbrainz-repository.js';
import {ListenBrainzService,ListenBrainzWorker} from './listenbrainz-service.js';
export function createListenBrainzRuntime(db:Database,key:string,observe:(event:object)=>void=()=>{}){
  const gate=new ListenBrainzDatabaseGate(db,observe);
  const client=new ListenBrainzClient((input,init)=>gate.fetch(fetch,input,init),observe);
  const service=new ListenBrainzService(new ListenBrainzRepository(db),new SourceCredentialCipher(key),client);
  return{service,worker:new ListenBrainzWorker(service,()=>observe({provider:'listenbrainz',operation:'outbox',outcome:'database_retry'}))};
}
