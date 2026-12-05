import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {Database} from '../../db/database.js';
import {prepareArtist,catalogTransaction,transactionDatabase,CatalogContextChanged} from './catalog-context.js';

const text=z.string().trim().min(1).max(4000).regex(/^[^\x00-\x1f\x7f]+$/);
const schema=z.object({requestId:z.uuid(),sourceId:z.uuid(),requestedId:text.max(500),selectionRevision:text.max(200),
  expectedTargetRevision:z.string().regex(/^[1-9][0-9]*$/),expectedIdentityHash:z.string().regex(/^[a-f0-9]{64}$/),
  language:z.literal('en').nullable(),reviewer:text.max(200),reason:text,
  evidence:z.array(z.object({sha256:z.string().regex(/^[a-f0-9]{64}$/),url:z.url().refine(value=>{
    const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password;
  })}).strict()).min(1).max(20),
}).strict();
export type BiographyLanguageReview=z.infer<typeof schema>;

/** Historical audit utility, retired from the active runtime. New audit records
 * do not override the global English policy. Kept for old experiment receipts;
 * no public route or current worker invokes this writer.
 */
export class BiographyLanguageReviews {
  public constructor(private readonly db:Database){}
  public async review(input:BiographyLanguageReview):Promise<'applied'|'replayed'>{
    const value=schema.parse(input),requestHash=createHash('sha256').update(JSON.stringify(value)).digest('hex');
    return catalogTransaction(this.db,value.sourceId,null,async tx=>{
      const replay=(await tx.query<{request_hash:string}>('SELECT request_hash FROM metadata_biography_language_reviews WHERE request_id=$1',[value.requestId])).rows[0];
      if(replay){if(replay.request_hash!==requestHash)throw new CatalogContextChanged();return 'replayed';}
      const scoped=transactionDatabase(tx),p=await prepareArtist(scoped,value.sourceId,value.requestedId,value.selectionRevision);
      const target=(await tx.query<{identity_hash:string}>(`SELECT identity_hash FROM metadata_enrichment_targets
        WHERE source_id=$1 AND remote_artist_id=$2 FOR UPDATE`,[value.sourceId,p.artistId])).rows[0];
      if(p.revision!==value.expectedTargetRevision||target?.identity_hash!==value.expectedIdentityHash)throw new CatalogContextChanged();
      await tx.query(`INSERT INTO metadata_biography_language_reviews
        (request_id,request_hash,source_id,remote_artist_id,identity_hash,language,reviewer,reason,evidence)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[value.requestId,requestHash,value.sourceId,p.artistId,target.identity_hash,
        value.language,value.reviewer,value.reason,JSON.stringify(value.evidence)]);
      await prepareArtist(scoped,value.sourceId,p.artistId,value.selectionRevision);
      return 'applied';
    },true);
  }
}
