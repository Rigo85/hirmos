import {z} from 'zod';
import {identityText} from './artist-identity-resolution.js';
import {MetadataRequestError} from './metadata-http.js';

const claim=z.object({rank:z.enum(['normal','preferred','deprecated']),mainsnak:z.object({
  snaktype:z.enum(['value','somevalue','novalue']),datavalue:z.object({value:z.unknown()}).optional()})});
const entities=z.object({entities:z.record(z.string(),z.object({id:z.string(),type:z.literal('item'),
  labels:z.record(z.string(),z.object({value:z.string()})),
  claims:z.object({P1953:z.array(claim).optional(),P434:z.array(claim).optional()})}))});
const search=z.object({continue:z.unknown().optional(),query:z.object({searchinfo:z.object({totalhits:z.number().int().nonnegative()}),
  search:z.array(z.object({title:z.string().regex(/^Q[1-9]\d*$/)})).max(2)})});

/** Follow a MusicBrainz SQL artist → Discogs identifier → Wikidata claim.
 * Search is by exact external ID, never by name; a label is only a corroboration.
 * An ambiguous search or conflicting MBID cannot be resolved by photo availability. */
export async function wikidataViaDiscogs(discogsId:string,artist:{id:string;names:readonly string[]},
  get:(url:string,operation:string)=>Promise<unknown>):Promise<{id:string;body:unknown;reason:string}|null>{
  if(!/^[1-9]\d{0,15}$/.test(discogsId))throw Error('Invalid Discogs artist ID');
  const url=new URL('https://www.wikidata.org/w/api.php');
  url.search=new URLSearchParams({action:'query',format:'json',list:'search',srsearch:`haswbstatement:P1953=${discogsId}`,srnamespace:'0',srlimit:'2'}).toString();
  const result=search.safeParse(await get(url.href,'artist-discogs-link'));
  if(!result.success)throw new MetadataRequestError('invalid_response');
  if(result.data.query.searchinfo.totalhits===0&&result.data.query.search.length===0&&!result.data.continue)return null;
  if(result.data.query.searchinfo.totalhits!==1||result.data.query.search.length!==1||result.data.continue)
    return {id:'',body:null,reason:'ambiguous'};
  const id=result.data.query.search[0]!.title,body=await get(`https://www.wikidata.org/wiki/Special:EntityData/${id}.json`,'linked-identity');
  const parsed=entities.safeParse(body),entity=parsed.success?parsed.data.entities[id]:undefined;
  if(!parsed.success||!entity||entity.id!==id||Object.keys(parsed.data.entities).length!==1)throw new MetadataRequestError('invalid_response');
  const discogs=(entity.claims.P1953??[]).filter(c=>c.rank!=='deprecated'),mbids=(entity.claims.P434??[]).filter(c=>c.rank!=='deprecated');
  const matches=discogs.length>0&&discogs.every(c=>c.mainsnak.snaktype==='value'&&c.mainsnak.datavalue?.value===discogsId)
    &&mbids.every(c=>c.mainsnak.snaktype==='value'&&c.mainsnak.datavalue?.value===artist.id)
    &&Object.values(entity.labels).some(l=>artist.names.some(n=>identityText(n)===identityText(l.value)));
  return matches?{id,body,reason:`discogs-reciprocal:${discogsId}`}:{id:'',body:null,reason:'ambiguous'};
}
