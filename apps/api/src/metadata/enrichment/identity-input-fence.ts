import {createHash} from 'node:crypto';
import {artistIdentityPolicy} from './artist-identity-resolution.js';
import type {Database} from '../../db/database.js';
import type {ArtistContext,IdentityLocalTrack} from './contracts.js';
import type {PreparedArtist} from './catalog-context.js';
import type {ObservationTicket} from './enrichment-repository.js';

export function identityInputHash(context:ArtistContext,catalog:readonly IdentityLocalTrack[]=[]):string {
  const {catalogRevision:_epoch,requestedId:_entry,...identity}=context;
  return createHash('sha256').update(JSON.stringify({identity,catalog,policy:artistIdentityPolicy})).digest('hex');
}
/** Reusing a due decision never changes its success date or response body.
 * The attempt timestamp binds this fence to exactly the completed observation. */
export async function identityInputNotDue(tx:Pick<Database,'query'>,p:PreparedArtist,provider:string,providerRevision:string,key:string,hash:string):Promise<boolean>{
  return !!(await tx.query(`UPDATE metadata_enrichment_evidence SET attempt_target_revision=$7
    WHERE source_id=$1 AND remote_artist_id=$2
    AND provider=$3 AND capability='identity' AND context_key=$4 AND attempt_provider_revision=$5
    AND attempt_id IS NULL AND last_outcome<>'pending' AND next_attempt_at>clock_timestamp()
    AND identity_input_fence->>'hash'=$6
    AND (identity_input_fence->>'attemptAt')::timestamptz=last_attempt_at RETURNING 1`,
    [p.sourceId,p.artistId,provider,key,providerRevision,hash,p.revision])).rowCount;
}
export async function saveIdentityInputFence(tx:Pick<Database,'query'>,ticket:ObservationTicket,hash:string):Promise<void>{
  await tx.query(`UPDATE metadata_enrichment_evidence SET identity_input_fence=jsonb_build_object('hash',$6::text,'attemptAt',last_attempt_at),
      artist_input_revision=(SELECT context->>'inputRevision' FROM metadata_enrichment_targets WHERE source_id=$1 AND remote_artist_id=$2)
    WHERE source_id=$1 AND remote_artist_id=$2 AND provider=$3 AND capability='identity' AND context_key=$4
      AND attempt_provider_revision=$5 AND attempt_id IS NULL`,[ticket.sourceId,ticket.artistId,ticket.provider,ticket.contextKey,ticket.providerRevision,hash]);
}
