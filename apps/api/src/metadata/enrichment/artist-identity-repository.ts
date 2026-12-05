import {createHash} from 'node:crypto';
import {manualLinks} from './manual-identity.js';
import {z} from 'zod';
import type {Database} from '../../db/database.js';
import {catalogTransaction,prepareArtist,transactionDatabase} from './catalog-context.js';

const text=z.string().trim().min(1).max(4000).regex(/^[^\x00-\x1f\x7f]+$/);
const id=text.max(500);
const revision=z.string().regex(/^[1-9][0-9]{0,18}$/);
const digest=z.string().regex(/^[0-9a-f]{64}$/);
const namespace=z.string().regex(/^[a-z][a-z0-9-]{1,63}$/);
const evidence=z.object({
  sha256:digest,
  reference:z.object({namespace,kind:z.enum(['artist','recording']),id}).strict(),
  localTrackIds:z.array(id).max(10000),
  usesTrackPosition:z.boolean().optional(),
  usesAlbumContext:z.boolean().optional(),
}).strict();
const reviewSchema=z.object({
  requestId:z.uuid(),sourceId:z.uuid(),requestedId:id,selectionRevision:text.max(200),
  expectedTargetRevision:revision,expectedLinkRevision:revision.nullable(),
  expectedIdentityRevision:digest,
  reference:z.object({namespace,kind:z.literal('artist'),id}).strict(),
  action:z.enum(['confirm','revoke']),reviewer:text.max(200),reason:text,
  evidence:z.array(evidence).max(200),
}).strict().refine(value=>value.action==='revoke'||value.evidence.length>0);

export type ArtistIdentityReview=z.infer<typeof reviewSchema>;
export function validateArtistIdentityReview(value:unknown):ArtistIdentityReview {
  const parsed=reviewSchema.safeParse(value);
  if(!parsed.success)throw new Error('Invalid artist identity review');
  if(new Set(parsed.data.evidence.map(e=>e.sha256)).size!==parsed.data.evidence.length)
    throw new Error('Duplicate artist identity evidence');
  return parsed.data;
}
export class ArtistIdentityConflict extends Error {
  constructor(){super('Artist identity review conflicts with current catalog or confirmation');this.name='ArtistIdentityConflict';}
}
interface LinkRow {revision:string;external_id:string;state:'confirmed'|'revoked'|'needs_review';review_id:string}

/** Internal operation only. The host authorizes either an operator or the
 * separate artist identity publisher; provider observations/public requests cannot approve identities.
 * Evidence digests identify reviewed artifacts; they are not automatic proof.
 */
export class ArtistIdentityRepository {
  public constructor(private readonly db:Database){}

  public async review(input:ArtistIdentityReview):Promise<{status:'applied'|'replayed';reviewId:string;revision:string}> {
    const value=validateArtistIdentityReview(input);
    const requestHash=createHash('sha256').update(JSON.stringify(value)).digest('hex');
    try {
      return await catalogTransaction(this.db,value.sourceId,null,async tx=>{
        const replay=(await tx.query<{request_hash:string;revision:string}>(`SELECT request_hash,revision::text
          FROM metadata_artist_identity_reviews WHERE request_id=$1`,[value.requestId])).rows[0];
        if(replay){
          if(replay.request_hash!==requestHash)throw new ArtistIdentityConflict();
          // Replay acknowledges the historical operation; it never reactivates it.
          return {status:'replayed',reviewId:value.requestId,revision:replay.revision};
        }
        const scoped=transactionDatabase(tx);
        const prepared=await prepareArtist(scoped,value.sourceId,value.requestedId,value.selectionRevision);
        if(prepared.revision!==value.expectedTargetRevision || prepared.context.identityRevision!==value.expectedIdentityRevision)
          throw new ArtistIdentityConflict();
        const grants=await manualLinks(tx,value.sourceId,prepared.context.memberIds);
        const grant=grants.find(g=>g.namespace===value.reference.namespace);
        const origin=grant?.remote_artist_id??prepared.artistId;
        const keys=[value.sourceId,origin,value.reference.namespace];
        const current=(await tx.query<LinkRow>(`SELECT revision::text,external_id,state,review_id
          FROM metadata_artist_identity_links WHERE source_id=$1 AND remote_artist_id=$2 AND namespace=$3 FOR UPDATE`,keys)).rows[0];
        if((current?.revision??null)!==value.expectedLinkRevision)throw new ArtistIdentityConflict();
        if(value.action==='revoke' && (!current || current.external_id!==value.reference.id))throw new ArtistIdentityConflict();
        const tracks=[...new Set(value.evidence.flatMap(e=>e.localTrackIds))];
        if(tracks.length){
          const matched=await tx.query(`SELECT remote_track_id FROM catalog_tracks WHERE source_id=$1
            AND remote_track_id=ANY($2::text[]) AND remote_artist_id=ANY($3::text[]) AND missing_since IS NULL`,
          [value.sourceId,tracks,prepared.context.memberIds]);
          if(matched.rowCount!==tracks.length)throw new ArtistIdentityConflict();
        }
        const nextRevision=(BigInt(current?.revision??'0')+1n).toString();
        await tx.query(`INSERT INTO metadata_artist_identity_reviews
          (request_id,request_hash,source_id,remote_artist_id,namespace,external_id,revision,action,
            local_identity_revision,catalog_revision,reviewer,reason,evidence)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [value.requestId,requestHash,...keys,value.reference.id,nextRevision,value.action,
          prepared.context.identityRevision,prepared.epoch,value.reviewer,value.reason,JSON.stringify(value.evidence)]);
        await tx.query(`INSERT INTO metadata_artist_identity_links
          (source_id,remote_artist_id,namespace,external_id,revision,local_identity_revision,state,review_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
          ON CONFLICT (source_id,remote_artist_id,namespace) DO UPDATE SET external_id=EXCLUDED.external_id,
            revision=EXCLUDED.revision,local_identity_revision=EXCLUDED.local_identity_revision,
            state=EXCLUDED.state,review_id=EXCLUDED.review_id,effective_active=true,suspension_id=NULL,updated_at=clock_timestamp()`,
        [...keys,value.reference.id,nextRevision,prepared.context.identityRevision,
          value.action==='confirm'?'confirmed':'revoked',value.requestId]);
        if(!value.reviewer.startsWith('automatic:')){
          await tx.query(`UPDATE metadata_manual_identity_grants SET valid=false WHERE source_id=$1
            AND origin_id=ANY($2::text[]) AND namespace=$3 AND valid`,[value.sourceId,prepared.context.memberIds,value.reference.namespace]);
          if(value.action==='confirm'){
            const base=grant?.base_members??(await tx.query<{ids:string[]}>(`SELECT array_agg(m.remote_artist_id ORDER BY m.remote_artist_id COLLATE "C") ids
              FROM canonical_artist_members o JOIN canonical_artist_members m USING(source_id,canonical_artist_id)
              WHERE o.source_id=$1 AND o.remote_artist_id=$2 AND o.linked_by<>'normalized-name' AND m.linked_by<>'normalized-name'`,[value.sourceId,origin])).rows[0]?.ids??[origin];
            await tx.query(`INSERT INTO metadata_manual_identity_grants(review_id,source_id,origin_id,namespace,external_id,base_members)
              VALUES($1,$2,$3,$4,$5,$6)`,[value.requestId,...keys,value.reference.id,base]);
          }
        }
        // Materialize the new authoritative context before any later publication.
        await prepareArtist(scoped,value.sourceId,value.requestedId,value.selectionRevision);
        return {status:'applied',reviewId:value.requestId,revision:nextRevision};
      },true);
    } catch(error){
      if(error instanceof Error && 'code' in error && error.code==='23505')throw new ArtistIdentityConflict();
      throw error;
    }
  }

  public async links(sourceId:string,requestedId:string,selectionRevision:string){
    return catalogTransaction(this.db,sourceId,null,async tx=>{
      const prepared=await prepareArtist(transactionDatabase(tx),sourceId,requestedId,selectionRevision);
      return (await tx.query<LinkRow & {namespace:string;local_identity_revision:string}>(`SELECT namespace,external_id,revision::text,
        state,review_id,local_identity_revision FROM metadata_artist_identity_links
        WHERE source_id=$1 AND (remote_artist_id=$2 AND NOT EXISTS(SELECT 1 FROM metadata_manual_identity_grants g
          JOIN metadata_artist_identity_links l ON l.review_id=g.review_id WHERE g.valid AND l.state='confirmed' AND l.effective_active
          AND g.source_id=$1 AND g.origin_id=ANY($3::text[]) AND g.base_members<@$3::text[] AND g.namespace=metadata_artist_identity_links.namespace)
          OR review_id IN (SELECT g.review_id FROM metadata_manual_identity_grants g WHERE g.source_id=$1 AND g.valid AND g.origin_id=ANY($3::text[])
          AND g.base_members<@$3::text[])) ORDER BY namespace`,[sourceId,prepared.artistId,prepared.context.memberIds])).rows;
    });
  }
}
