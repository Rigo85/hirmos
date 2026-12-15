import {randomUUID} from 'node:crypto';
import type {Database} from '../../db/database.js';
import type {IdentityLocalTrack,MetadataValues} from './contracts.js';
import {catalogTransaction,prepareArtist,transactionDatabase,type PreparedArtist} from './catalog-context.js';
import {ArtistIdentityRepository} from './artist-identity-repository.js';
import {resolveArtistIdentity,artistIdentityPolicy} from './artist-identity-resolution.js';

export async function identityCatalog(db:Database,p:PreparedArtist):Promise<IdentityLocalTrack[]>{
  return catalogTransaction(db,p.sourceId,p.epoch,async tx=>(await tx.query<IdentityLocalTrack>(
    `SELECT t.remote_track_id AS id,t.title,t.album_name AS album,t.duration_ms AS "durationMs",t.track_number AS "trackNumber",t.disc_number AS "discNumber",
        t.release_year AS "releaseYear",a.artist_name AS "albumArtist",a.song_count AS "albumTrackCount" FROM catalog_tracks t
      LEFT JOIN catalog_albums a ON a.source_id=t.source_id AND a.remote_album_id=t.remote_album_id AND a.missing_since IS NULL
      WHERE t.source_id=$1 AND t.remote_artist_id=ANY($2::text[]) AND t.missing_since IS NULL ORDER BY t.remote_track_id`,
    [p.sourceId,p.context.memberIds])).rows);
}
export type IdentityPublication={status:'confirmed'|'retained'|'pending';reason:string;links:number};
/** The only automatic authority. Runs under the catalog exclusive gate and uses
 * existing auditable, fenced reviews. Observations themselves cannot confirm. */
export async function publishArtistIdentity(db:Database,p:PreparedArtist,candidates:MetadataValues['identity'],completeAbsence=false):Promise<IdentityPublication>{
  return catalogTransaction(db,p.sourceId,p.epoch,async tx=>{
    const scoped=transactionDatabase(tx);
    const catalog=await identityCatalog(scoped,p);
    const manual=p.context.confirmedIdentities.find(i=>i.authority==='manual'&&i.reference.namespace==='musicbrainz');
    if(manual){
      const candidate=candidates.find(c=>c.reference.namespace==='musicbrainz'&&c.reference.id===manual.reference.id);
      if(candidate?.relations)await tx.query(`INSERT INTO metadata_artist_sql_relations(source_id,remote_artist_id,external_id,identity_revision,generation,links)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(source_id,remote_artist_id) DO UPDATE SET external_id=EXCLUDED.external_id,
        identity_revision=EXCLUDED.identity_revision,generation=EXCLUDED.generation,links=EXCLUDED.links,updated_at=clock_timestamp()`,
        [p.sourceId,p.artistId,manual.reference.id,p.context.identityRevision,candidate.relations.generation,JSON.stringify(candidate.relations.links.filter(l=>l.artistId===manual.reference.id))]);
      return {status:'retained',reason:'manual_confirmation',links:0};
    }
    // A union must not bypass a protected review merely by choosing another
    // navigation member. A new manual review of the whole group can clear it.
    const protectedPeer=(await tx.query<{reason:string}>(`SELECT CASE WHEN s.reason='automatic-reference-changed'
        THEN 'automatic_reference_change_review' ELSE 'existing_decision' END reason FROM metadata_artist_identity_links peer
      JOIN metadata_artist_identity_reviews review ON review.request_id=peer.review_id
      LEFT JOIN metadata_artist_identity_suspensions s ON s.id=peer.suspension_id
      WHERE peer.source_id=$1 AND peer.remote_artist_id=ANY($2::text[]) AND peer.remote_artist_id<>$3
      AND NOT EXISTS(SELECT 1 FROM metadata_manual_identity_grants g WHERE g.review_id=peer.review_id AND g.valid AND peer.state='confirmed' AND peer.effective_active AND g.base_members<@$2::text[])
      AND (review.reviewer NOT LIKE 'automatic:%' OR s.reason='automatic-reference-changed') AND NOT EXISTS(
        SELECT 1 FROM metadata_artist_identity_links current JOIN metadata_artist_identity_reviews r ON r.request_id=current.review_id
        WHERE current.source_id=peer.source_id AND current.remote_artist_id=$3 AND current.namespace=peer.namespace
          AND current.state='confirmed' AND current.local_identity_revision=$4 AND r.reviewer NOT LIKE 'automatic:%') LIMIT 1`,
      [p.sourceId,p.context.memberIds,p.artistId,p.context.identityRevision])).rows[0];
    if(protectedPeer)return {status:'pending',reason:protectedPeer.reason,links:0};
    const decision=resolveArtistIdentity(p.context,candidates,catalog);
    const links=(await tx.query<{namespace:string;external_id:string;state:string;local_identity_revision:string;revision:string;review_id:string;reason:string;reviewer:string;suspension_reason:string|null}>(
      `SELECT l.namespace,l.external_id,l.state,l.local_identity_revision,l.revision::text,l.review_id,r.reason,r.reviewer,s.reason suspension_reason
        FROM metadata_artist_identity_links l JOIN metadata_artist_identity_reviews r ON r.request_id=l.review_id
        LEFT JOIN metadata_artist_identity_suspensions s ON s.id=l.suspension_id
        WHERE l.source_id=$1 AND (l.remote_artist_id=$2 OR l.remote_artist_id=ANY($3::text[]) AND EXISTS(SELECT 1 FROM metadata_manual_identity_grants g WHERE g.review_id=l.review_id AND g.valid AND l.state='confirmed' AND l.effective_active AND g.base_members<@$3::text[])) FOR UPDATE OF l`,[p.sourceId,p.artistId,p.context.memberIds])).rows;
    for(const l of links)if(p.context.confirmedIdentities.some(i=>i.authority==='manual'&&i.evidenceIds.includes('review:'+l.review_id)))l.local_identity_revision=p.context.identityRevision;
    const automatic=(l:typeof links[number])=>l.reviewer.startsWith('automatic:');
    // A durable change hold survives another policy/snapshot/operator retry.
    // Only an explicit reviewed correction can clear it.
    if(links.some(l=>l.suspension_reason==='automatic-reference-changed'))
      return {status:'pending',reason:'automatic_reference_change_review',links:0};
    const complete=completeAbsence||candidates.length>0&&candidates.every(c=>c.corroboration?.comparisonComplete
      &&c.corroboration.documents.length&&(!catalog.length||c.corroboration.catalog?.exhausted
        &&catalog.every(t=>c.corroboration!.catalog!.checkedTrackIds.includes(t.id))));
    const refs=decision.status==='confirmed'?[decision.candidate.reference,...decision.candidate.corroboration!.reciprocalReferences]:[];
    const previousPeers=(await tx.query<{remote_artist_id:string;namespace:string;external_id:string}>(`SELECT l.*
      FROM metadata_artist_identity_links l JOIN metadata_artist_identity_reviews r ON r.request_id=l.review_id
      WHERE l.source_id=$1 AND l.remote_artist_id=ANY($2::text[]) AND l.remote_artist_id<>$3
       AND l.state<>'revoked' AND r.reviewer LIKE 'automatic:%'`,[p.sourceId,p.context.memberIds,p.artistId])).rows;
    const changedPeers=previousPeers.filter(peer=>refs.some(r=>r.namespace===peer.namespace&&r.id!==peer.external_id)
      &&!p.context.confirmedIdentities.some(c=>c.authority==='manual'&&c.reference.namespace===peer.namespace));
    if(complete&&changedPeers.length){
      for(const peer of changedPeers){const id=randomUUID();
        await tx.query(`INSERT INTO metadata_artist_identity_suspensions
          (id,source_id,remote_artist_id,reason,policy,previous_links,proposed_references,evidence)
          VALUES($1,$2,$3,'automatic-reference-changed',$4,$5,$6,$7)`,[id,p.sourceId,peer.remote_artist_id,artistIdentityPolicy,
          JSON.stringify([peer]),JSON.stringify(refs),JSON.stringify({reason:'reference-changed-after-union',members:p.context.memberIds,candidates})]);
        await tx.query(`UPDATE metadata_artist_identity_links SET state='needs_review',revision=revision+1,suspension_id=$4,updated_at=clock_timestamp()
          WHERE source_id=$1 AND remote_artist_id=$2 AND namespace=$3`,[p.sourceId,peer.remote_artist_id,peer.namespace,id]);
      }
      return {status:'pending',reason:'automatic_reference_change_review',links:0};
    }
    const changed=refs.some(r=>links.some(l=>automatic(l)&&l.state!=='revoked'&&l.namespace===r.namespace&&l.external_id!==r.id));
    if(complete&&(decision.status==='pending'||changed)){
      const suspend=links.filter(l=>automatic(l)&&l.state!=='revoked'&&(l.state==='confirmed'||changed));
      if(suspend.length){
        const id=randomUUID(),reason=changed?'automatic-reference-changed':'automatic-unconfirmed';
        await tx.query(`INSERT INTO metadata_artist_identity_suspensions
          (id,source_id,remote_artist_id,reason,policy,previous_links,proposed_references,evidence) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [id,p.sourceId,p.artistId,reason,artistIdentityPolicy,JSON.stringify(suspend),JSON.stringify(refs),
            JSON.stringify({reason:decision.status==='pending'?decision.reason:'reference-changed',identityRevision:p.context.identityRevision,
              catalogRevision:p.epoch,candidates})]);
        await tx.query(`UPDATE metadata_artist_identity_links SET state='needs_review',revision=revision+1,suspension_id=$3,updated_at=clock_timestamp()
          WHERE source_id=$1 AND remote_artist_id=$2 AND namespace=ANY($4::text[])`,[p.sourceId,p.artistId,id,suspend.map(l=>l.namespace)]);
        await prepareArtist(scoped,p.sourceId,p.artistId,p.context.selectionRevision);
      }
    }
    if(changed&&complete)return {status:'pending',reason:'automatic_reference_change_review',links:0};
    if(decision.status==='pending')return p.context.confirmedIdentities.some(i=>i.authority==='manual'&&i.reference.namespace==='musicbrainz')?{status:'retained',reason:'manual_confirmation',links:0}:{status:'pending',reason:decision.reason,links:0};
    const candidate=decision.candidate;
    const mb=links.find(l=>l.namespace==='musicbrainz'&&l.state==='confirmed');
    // A new complete proof can reaffirm an automatic identity after catalog edits.
    // Equality of the old context hash is not continuity; equality of the proved ID is.
    const renewable=(l:typeof links[number])=>complete&&automatic(l)&&l.state!=='revoked'
      &&refs.some(r=>r.namespace===l.namespace&&r.id===l.external_id)
      &&(l.state==='needs_review'||l.local_identity_revision!==p.context.identityRevision||l.reviewer!==`automatic:${artistIdentityPolicy}`)
      ||!!mb&&l.namespace!=='musicbrainz'&&l.state==='revoked'
      &&l.reason.startsWith(`Dependent link revoked by identity correction ${mb.review_id}:`);
    // A retired automatic secondary namespace is not authority over the current
    // primary proof. Keep it suspended, without reviving or deleting its receipt.
    const retiredSecondary=(l:typeof links[number])=>complete&&automatic(l)&&l.state==='needs_review'
      &&l.namespace!==candidate.reference.namespace&&!refs.some(r=>r.namespace===l.namespace);
    // A manual revocation/invalidated review is a stop, not permission to repair
    // it automatically. Missing namespaces may extend a compatible confirmation.
    if(links.some(l=>!renewable(l)&&!retiredSecondary(l)&&(l.state!=='confirmed'||l.local_identity_revision!==p.context.identityRevision))
      ||refs.some(r=>links.some(l=>!renewable(l)&&l.namespace===r.namespace&&l.external_id!==r.id)))
      return {status:'pending',reason:'existing_decision',links:0};
    if(refs.some(r=>r.kind!=='artist')||new Set(refs.map(r=>r.namespace)).size!==refs.length)
      return {status:'pending',reason:'conflicting_references',links:0};
    for(const r of refs){
      const conflict=await tx.query(`SELECT 1 FROM metadata_artist_identity_links WHERE source_id=$1
        AND namespace=$2 AND external_id=$3 AND state='confirmed' AND effective_active AND NOT(remote_artist_id=ANY($4::text[]))`,[p.sourceId,r.namespace,r.id,p.context.memberIds]);
      if(conflict.rowCount)return {status:'pending',reason:'external_identity_already_assigned',links:0};
    }
    let added=0;
    for(const reference of refs){
      const existing=links.find(l=>l.namespace===reference.namespace);
      if(existing&&!renewable(existing))continue;
      const current=await prepareArtist(scoped,p.sourceId,p.artistId,p.context.selectionRevision);
      await new ArtistIdentityRepository(scoped).review({requestId:randomUUID(),sourceId:p.sourceId,requestedId:p.artistId,
        selectionRevision:p.context.selectionRevision,expectedTargetRevision:current.revision,expectedIdentityRevision:current.context.identityRevision,
        expectedLinkRevision:existing?.revision??null,reference:{...reference,kind:'artist'},action:'confirm',reviewer:`automatic:${decision.policy}`,
        reason:`${decision.policy}/${decision.support}: complete comparison; artist identity only`,
        evidence:[...new Map(candidate.corroboration!.documents.map(d=>[d.sha256,d])).values()]
          .map(d=>({sha256:d.sha256,reference,localTrackIds:decision.localTrackIds,usesTrackPosition:decision.support==='catalog-strong',usesAlbumContext:decision.support==='catalog-strong'}))});
      added++;
    }
    if(candidate.reference.namespace==='musicbrainz'&&candidate.relations){
      await tx.query(`INSERT INTO metadata_artist_sql_relations(source_id,remote_artist_id,external_id,identity_revision,generation,links)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(source_id,remote_artist_id) DO UPDATE SET external_id=EXCLUDED.external_id,
        identity_revision=EXCLUDED.identity_revision,generation=EXCLUDED.generation,links=EXCLUDED.links,updated_at=clock_timestamp()`,
      [p.sourceId,p.artistId,candidate.reference.id,p.context.identityRevision,candidate.relations.generation,JSON.stringify(candidate.relations.links)]);
    }
    return {status:added?'confirmed':'retained',reason:decision.policy,links:added};
  },true);
}
