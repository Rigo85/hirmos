import {describe,it,expect} from 'vitest';
import {IdentityDiagnostics} from '../src/metadata/enrichment/identity-diagnostics.js';
import {validateObservation,MetadataEvidenceValidationError} from '../src/metadata/enrichment/evidence-validation.js';
describe('review suggestions',()=>{
 it('normalizes absent SQL comments before persistence and diagnoses schema fields without rejected content',()=>{
  for(const description of ['', '  ', null]){
   const d=new IdentityDiagnostics([{id:'local',title:'Kedves Ureg Hold',album:'Compilation',durationMs:246000}]);
   d.consider(1,{recordingId:'r',title:'Kedves öreg hold',description,durationMs:244893});
   const observation={capability:'identity' as const,result:{status:'found' as const,value:[{reference:{namespace:'musicbrainz',kind:'artist' as const,id:'artist'},name:'Example',aliases:[],diagnosticSuggestions:d.forArtist(1)}],
    provenance:{provider:'test-provider',observedAt:new Date().toISOString(),origin:{certainty:'declared' as const,providers:['musicbrainz'],evidence:[]},attribution:[],persistence:'allowed' as const}}};
   expect(d.forArtist(1)[0]?.description).toBeNull();expect(()=>validateObservation(observation,'test-provider')).not.toThrow();
   observation.result.value[0]!.diagnosticSuggestions[0]!.description='';
   try{validateObservation(observation,'test-provider');throw Error('Expected rejection');}catch(error){
    expect(error).toBeInstanceOf(MetadataEvidenceValidationError);expect((error as MetadataEvidenceValidationError).fields).toEqual(['0.diagnosticSuggestions.0.description']);
    expect(JSON.stringify(error)).not.toContain('Kedves');
   }
  }
 });
 it('uses literal common words without turning spelling/version differences into matches',()=>{
  const d=new IdentityDiagnostics([{id:'local',title:'Kedves Ureg Hold (Extended Version)',album:'Compilation',durationMs:246000}]);
  d.consider(1,{recordingId:'r',title:'Kedves öreg hold',description:null,durationMs:244893});
  expect(d.forArtist(1)).toEqual([{localTrackId:'local',recordingId:'r',title:'Kedves öreg hold',description:null,durationMs:244893,sharedWords:['hold','kedves']}]);
  d.consider(2,{recordingId:'same',title:'Kedves Ureg Hold',description:null,durationMs:246000});
  expect(d.forArtist(2)).toEqual([]);
 });
 it('bounds hints and yields the same choices in either retrieval order',()=>{
  const catalog=Array.from({length:60},(_,i)=>({id:`local-${i}`,title:`Common Word Song ${i}`,album:'Album',durationMs:200000}));
  const rows=Array.from({length:100},(_,i)=>({artist:i%10,recordingId:`r-${String(i).padStart(3,'0')}`,title:`Common Word Different ${i}`,description:null,durationMs:200000}));
  const a=new IdentityDiagnostics(catalog),b=new IdentityDiagnostics(catalog);
  for(const r of rows)a.consider(r.artist,r);
  for(const r of rows.toReversed())b.consider(r.artist,r);
  let total=0;
  for(let i=0;i<10;i++){const hints=a.forArtist(i);total+=hints.length;expect(hints).toEqual(b.forArtist(i));expect(hints.length).toBeLessThanOrEqual(20);
   for(const t of catalog)expect(hints.filter(h=>h.localTrackId===t.id).length).toBeLessThanOrEqual(3);
  }
  expect(total).toBeLessThanOrEqual(100);
 });
});
