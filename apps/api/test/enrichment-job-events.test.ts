import {afterEach,expect,it,vi} from 'vitest';
import type {Database} from '../src/db/database.js';
import {EnrichmentCoordinator} from '../src/metadata/enrichment/enrichment-coordinator.js';
import {EnrichmentJobs} from '../src/metadata/enrichment/enrichment-jobs.js';
import {EnrichmentRepository} from '../src/metadata/enrichment/enrichment-repository.js';
import {ReviewReports} from '../src/metadata/enrichment/review-reports.js';
import * as catalog from '../src/metadata/enrichment/catalog-context.js';

afterEach(()=>vi.restoreAllMocks());
const job=(id:string)=>({id:'job-'+id,sourceId:'source',artistId:id,provider:'listenbrainz',owner:'worker',
  attempts:2,failures:0,deadlineAt:Date.now()+60000,refreshRequest:null,reselectRequest:null});
function fixture(){
  const events:Record<string,unknown>[]=[];
  const runner=new EnrichmentCoordinator({transaction:vi.fn().mockRejectedValue(new Error('no test database'))} as unknown as Database,async()=>{throw Error('unexpected fetch');},
    {revision:'v1',providerOrder:[]},e=>events.push({...e}));
  vi.spyOn(EnrichmentJobs.prototype,'finish').mockResolvedValue(undefined);
  vi.spyOn(ReviewReports.prototype,'closeReady').mockResolvedValue(undefined);
  return {runner,events};
}
it('keeps overlapping jobs attributable without claiming a different catalog artist',async()=>{
  const {runner,events}=fixture();
  vi.spyOn(EnrichmentJobs.prototype,'claim').mockResolvedValueOnce(job('a')).mockResolvedValueOnce(job('b'));
  vi.spyOn(catalog,'prepareArtist').mockImplementation(async(_db,_source,id)=>
    ({artistId:id,context:{name:id==='a'?'Ana':'Björk'}} as catalog.PreparedArtist));
  vi.spyOn(EnrichmentRepository.prototype,'providerConfiguration').mockResolvedValue(null);
  await Promise.all([runner.runNext('one'),runner.runNext('two')]);
  for(const [id,name] of [['a','Ana'],['b','Björk']]){
    const pair=events.filter(e=>e.jobId==='job-'+id);
    expect(pair.map(e=>e.outcome)).toEqual(['started','context_changed']);
    for(const e of pair)expect(e).toMatchObject({sourceId:'source',artistId:id,artistName:name,attempt:2,provider:'listenbrainz'});
  }
});
it('retains the job ID on preparation failure, and emits nothing for an empty queue',async()=>{
  const {runner,events}=fixture();
  vi.spyOn(EnrichmentJobs.prototype,'claim').mockResolvedValueOnce(job('a')).mockResolvedValueOnce(null);
  vi.spyOn(catalog,'prepareArtist').mockRejectedValue(new Error('private provider data'));
  await runner.runNext('one');
  expect(await runner.runNext('one')).toBe(false);
  expect(events.map(e=>e.outcome)).toEqual(['started','enrichment_failed']);
  for(const e of events)expect(e).toMatchObject({artistId:'a',artistName:null,jobId:'job-a'});
  expect(JSON.stringify(events)).not.toContain('private provider data');
});
