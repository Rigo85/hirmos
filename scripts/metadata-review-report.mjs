// Administrative, read-only export. Requires server-owned DB credentials; no
// public HTTP endpoint, automatic destination, or metadata/identity mutation.
import {createDatabase} from '../apps/api/dist/db/database.js';
import {ReviewReports} from '../apps/api/dist/metadata/enrichment/review-reports.js';
import {parseArgs} from 'node:util';
const {values}=parseArgs({options:{source:{type:'string'},pass:{type:'string'},json:{type:'boolean',default:false}}});
const sourceId=values.source,passId=values.pass,format=values.json?'json':'text',uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
if(!sourceId||!uuid.test(sourceId)||passId&&!uuid.test(passId)||!process.env.DATABASE_URL)
 throw Error('Usage: DATABASE_URL=… node scripts/metadata-review-report.mjs --source SOURCE_UUID [--pass PASS_UUID] [--json]');
const db=createDatabase(process.env.DATABASE_URL);
try{
 const report=await db.transaction(async tx=>{await tx.query('SET TRANSACTION READ ONLY');await tx.query("SET LOCAL statement_timeout='10s'");
  return new ReviewReports({query:tx.query,close:async()=>{}}).report(sourceId,passId);});
 if(!report)throw Error('No report for the requested source/pass');
 if(format==='json')console.log(JSON.stringify(report,null,2));
 else{
  console.log(`Hirmos: pase ${report.pass.id} (${report.pass.state})\n${JSON.stringify(report.pass.summary)}\n`);
  for(const i of report.items){const p=i.payload;console.log(p?`${p.artist}: ${p.state} / ${p.reason} [${i.change}]\n${p.action}\nCandidatos: ${p.candidates.map(c=>`${c.name} (${c.reference.id})`).join('; ')}\n`:'Resultado aún incompleto.');
   if(!p)continue;
   for(const s of p.suspensions??[])console.log(`  Identidad suspendida: ${s.namespace}:${s.external_id}; ${s.reason}; propuestas: ${s.proposed_references.map(r=>r.namespace+':'+r.id).join(', ')||'ninguna'}`);
   for(const c of p.candidates??[]){
    for(const d of c.discovery??[])console.log(`  Crédito: ${d.creditedAs}; posición ${d.creditPosition??'?'}; grabación https://musicbrainz.org/recording/${d.recordingId}${d.releaseId?' ; edición https://musicbrainz.org/release/'+d.releaseId:''}`);
    for(const h of c.diagnosticSuggestions??[]){const local=p.tracks?.find(t=>t.id===h.localTrackId);
     console.log(`  SUGERENCIA, NO EVIDENCIA: «${local?.title??h.localTrackId}» (${local?.durationMs??'?'} ms) / «${h.title}» (${h.durationMs??'?'} ms). Palabras: ${h.sharedWords.join(', ')}. https://musicbrainz.org/recording/${h.recordingId}`);}
   }
  }
  console.log(`Propuestas vigentes al ${report.unionProposalsAsOf}; no forman parte del resultado histórico del pase.`);
  for(const p of report.unionProposals??[])console.log(`PROPUESTA DE UNIÓN, REVISIÓN MANUAL: ${p.left_name} (${p.left_id}) / ${p.right_name} (${p.right_id}); ${p.reason}`);
  for(const p of report.unionReviews??[])console.log(`REVISAR UNIÓN EXISTENTE: ${p.left_name} (${p.left_id}) / ${p.right_name} (${p.right_id}); recibo ${p.evidence.auditId}. No se separó automáticamente.`);
 }
}finally{await db.close();}
