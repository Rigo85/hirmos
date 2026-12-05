import {createHash} from 'node:crypto';
import type {Database} from '../../db/database.js';
import {catalogTransaction,prepareArtist,transactionDatabase} from './catalog-context.js';
import {ArtistIdentityRepository,ArtistIdentityConflict,validateArtistIdentityReview,type ArtistIdentityReview} from './artist-identity-repository.js';

/** Operator-only transaction. An MB correction revokes dependent namespaces;
 * old evidence remains auditable but cannot be displayed under the new identity.
 * Same request ID retries acknowledge history, never undo a later correction. */
export async function correctArtistIdentity(db:Database,input:ArtistIdentityReview){
  const value=validateArtistIdentityReview(input);
  if(value.reference.namespace!=='musicbrainz'||!/^operator:/.test(value.reviewer))throw Error('Operator MusicBrainz review required');
  const digest=createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return catalogTransaction(db,value.sourceId,null,async tx=>{
    const receipt=(await tx.query<{request_hash:string;result:{reviewId:string;revokedDependencies:number}}>(
      'SELECT request_hash,result FROM metadata_artist_identity_corrections WHERE request_id=$1',[value.requestId])).rows[0];
    if(receipt){if(receipt.request_hash!==digest)throw new ArtistIdentityConflict();return {...receipt.result,status:'replayed' as const};}
    const scoped=transactionDatabase(tx),repository=new ArtistIdentityRepository(scoped);
    let p=await prepareArtist(scoped,value.sourceId,value.requestedId,value.selectionRevision);
    if(p.revision!==value.expectedTargetRevision||p.context.identityRevision!==value.expectedIdentityRevision)throw new ArtistIdentityConflict();
    const links=await repository.links(value.sourceId,value.requestedId,value.selectionRevision);
    const mb=links.find(l=>l.namespace==='musicbrainz');
    if((mb?.revision??null)!==value.expectedLinkRevision)throw new ArtistIdentityConflict();
    let revoked=0;
    if(value.action==='revoke'||mb?.external_id!==value.reference.id||mb?.state!=='confirmed'){
      for(const link of links.filter(l=>l.namespace!=='musicbrainz'&&l.state!=='revoked')){
        p=await prepareArtist(scoped,value.sourceId,value.requestedId,value.selectionRevision);
        const hex=createHash('sha256').update(`${value.requestId}:${link.namespace}`).digest('hex');
        const requestId=`${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-a${hex.slice(17,20)}-${hex.slice(20,32)}`;
        await repository.review({...value,requestId,expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision,
          expectedLinkRevision:link.revision,reference:{namespace:link.namespace,kind:'artist',id:link.external_id},action:'revoke',
          reason:`Dependent link revoked by identity correction ${value.requestId}: ${value.reason}`,evidence:[]});
        revoked++;
      }
    }
    p=await prepareArtist(scoped,value.sourceId,value.requestedId,value.selectionRevision);
    const result=await repository.review({...value,expectedTargetRevision:p.revision,expectedIdentityRevision:p.context.identityRevision});
    const summary={reviewId:result.reviewId,revokedDependencies:revoked};
    await tx.query('INSERT INTO metadata_artist_identity_corrections(request_id,request_hash,result) VALUES($1,$2,$3)',[value.requestId,digest,JSON.stringify(summary)]);
    return {...summary,status:'applied' as const};
  },true);
}
