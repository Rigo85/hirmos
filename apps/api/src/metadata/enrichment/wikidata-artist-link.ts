import {z} from 'zod';
import {identityText} from './artist-identity-resolution.js';
import {MetadataRequestError} from './metadata-http.js';

const text=z.string().trim().min(1).max(4000);
const snak=z.object({snaktype:z.enum(['value','somevalue','novalue']),datavalue:z.object({value:z.unknown()}).optional()});
const schema=z.object({entities:z.record(z.string(),z.object({id:z.string(),
  labels:z.record(z.string(),z.object({value:text})).optional(),
  claims:z.object({P434:z.array(z.object({rank:z.enum(['normal','preferred','deprecated']).default('normal'),mainsnak:snak,
    qualifiers:z.object({P1810:z.array(snak).max(100).optional()}).optional()})).max(100).optional()}).optional()}))});
export const wikidataArtistLinkPolicy='wikidata-qualified-v1';

/** Called only after repertoire confirmation and ONE explicit MusicBrainz →
 * Wikidata relationship. P1810 describes a name attached to that exact P434
 * statement; it is not a general artist-name search or permission to merge IDs.
 */
export function verifyWikidataArtistLink(body:unknown,qid:string,artist:{id:string;name:string}):{
  accepted:boolean;reason:'unique_reciprocal'|'qualified_reciprocal'|'missing_reciprocal'|'ambiguous_reciprocal'|'main_entity_mismatch';
}{
  const parsed=schema.safeParse(body),entity=parsed.success?parsed.data.entities[qid]:undefined;
  if(!entity||entity.id!==qid||!parsed.success||Object.keys(parsed.data.entities).length!==1)throw new MetadataRequestError('invalid_response');
  const claims=(entity.claims?.P434??[]).filter(c=>c.rank!=='deprecated');
  if(!claims.some(c=>c.mainsnak.snaktype==='value'&&c.mainsnak.datavalue?.value===artist.id))
    return {accepted:false,reason:'missing_reciprocal'};
  if(claims.some(c=>c.mainsnak.snaktype!=='value'||!z.uuid().safeParse(c.mainsnak.datavalue?.value).success))
    return {accepted:false,reason:'ambiguous_reciprocal'};
  if(new Set(claims.map(c=>c.mainsnak.datavalue!.value)).size===1)return {accepted:true,reason:'unique_reciprocal'};
  const primary=identityText(artist.name),labels=[entity.labels?.['en']?.value,entity.labels?.['mul']?.value].filter((v):v is string=>!!v);
  // Multi-ID entities can also describe a tribute band or related project. Only
  // their principal English/international label may support this extension;
  // aliases and substring matches cannot grant it to the related project.
  if(!labels.some(label=>identityText(label)===primary))return {accepted:false,reason:'main_entity_mismatch'};
  for(const claim of claims){
    const names=claim.qualifiers?.P1810??[];
    if(!names.length||names.some(n=>n.snaktype!=='value'||typeof n.datavalue?.value!=='string'||!identityText(n.datavalue.value)))
      return {accepted:false,reason:'ambiguous_reciprocal'};
    const matches=names.map(n=>identityText(n.datavalue!.value as string)===primary);
    if(claim.mainsnak.datavalue!.value===artist.id?!matches.every(Boolean):matches.some(Boolean))
      return {accepted:false,reason:'ambiguous_reciprocal'};
  }
  return {accepted:true,reason:'qualified_reciprocal'};
}
