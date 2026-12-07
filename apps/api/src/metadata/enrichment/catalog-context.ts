import { createHash } from 'node:crypto';
import type { Database } from '../../db/database.js';
import {manualLinks} from './manual-identity.js';
import { CatalogRepository } from '../../activity/catalog-repository.js';
import type { ArtistContext } from './contracts.js';
import { EnrichmentRepository } from './enrichment-repository.js';

type Tx = Pick<Database,'query'>;
export interface PreparedArtist {
  sourceId: string; artistId: string; epoch: string; revision: string; context: ArtistContext;
}
export class CatalogContextChanged extends Error {
  constructor() { super('Metadata catalog context changed'); this.name='CatalogContextChanged'; }
}

/** All publication transactions enter here before provider/target/job row locks. */
export async function catalogTransaction<T>(db: Database, sourceId: string, epoch: string | null,
  operation: (tx: Tx, currentEpoch: string) => Promise<T>, exclusive=false): Promise<T> {
  if (!db.transaction) throw new Error('Metadata coordination requires transactions');
  return db.transaction(async tx=>{
    await tx.query("SET LOCAL lock_timeout='2s'");
    await tx.query("SET LOCAL statement_timeout='5s'");
    await tx.query(`SELECT ${exclusive?'pg_advisory_xact_lock':'pg_advisory_xact_lock_shared'}(hashtextextended(
      ('catalog_artists'::regclass::oid)::text || ':hirmos-enrichment',0))`);
    const row=(await tx.query<{revision:string}>(`SELECT r.revision::text FROM metadata_enrichment_revisions r
      JOIN music_sources s ON s.id=r.source_id WHERE r.source_id=$1 AND s.enabled`,[sourceId])).rows[0];
    if (!row || epoch!==null && row.revision!==epoch) throw new CatalogContextChanged();
    return operation(tx,row.revision);
  });
}

/** Reuse an outer transaction rather than opening an independent nested commit. */
export function transactionDatabase(tx: Tx): Database {
  return {query:tx.query,transaction:operation=>operation(tx),close:async()=>{}};
}

export async function prepareArtist(db: Database, sourceId: string, requestedId: string, selectionRevision: string): Promise<PreparedArtist> {
  if (!selectionRevision || selectionRevision.length>200) throw new Error('Invalid metadata policy revision');
  return catalogTransaction(db,sourceId,null,async(tx,epoch)=>{
    const context=await readArtistContext(tx,sourceId,requestedId,selectionRevision,epoch);
    const identity={preferredId:context.preferredId};
    const repo=new EnrichmentRepository(transactionDatabase(tx));
    const target={sourceId,artistId:identity.preferredId};
    const current=await repo.target(target);
    const revision=await repo.synchronizeContext(context,current?.revision??null);
    if (!revision) throw new CatalogContextChanged();
    // Return the normalized, revision-fenced server context.
    const captured=await repo.target(target);
    if(!captured||captured.revision!==revision)throw new CatalogContextChanged();
    return {...target,epoch,revision,context:captured.context};
  });
}

/** Only create/use this facade for one captured context; it never holds a lock over HTTP. */
export function guardedDatabase(db: Database, prepared: PreparedArtist): Database {
  return {query:db.query,close:async()=>{},transaction:operation=>catalogTransaction(db,prepared.sourceId,prepared.epoch,
    tx=>operation(tx))};
}

/** Read current identity without publishing a target. Caller holds the catalog guard. */
export async function readArtistContext(tx:Tx,sourceId:string,requestedId:string,selectionRevision:string,epoch:string):Promise<ArtistContext>{
    const catalog=new CatalogRepository(transactionDatabase(tx));
    const identity=await catalog.artistIdentity(sourceId,requestedId);
    const artists=(await tx.query<{remote_artist_id:string;name:string;musicbrainz_artist_id:string|null;missing_since:Date|null}>(
      `SELECT remote_artist_id,name,musicbrainz_artist_id,missing_since FROM catalog_artists
        WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) ORDER BY remote_artist_id`,[sourceId,identity.memberIds])).rows;
    const preferred=artists.find(a=>a.remote_artist_id===identity.preferredId);
    if (!preferred || preferred.missing_since || !artists.some(a=>a.remote_artist_id===requestedId)) throw new CatalogContextChanged();
    const membership=(await tx.query(`SELECT remote_artist_id,canonical_artist_id,preferred_for_navigation,linked_by
      FROM canonical_artist_members WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) ORDER BY remote_artist_id`,
    [sourceId,identity.memberIds])).rows;
    // Hash actual confirmed membership and identifying catalog data, not popularity.
    const identityRevision=createHash('sha256').update(JSON.stringify({preferred:identity.preferredId,membership,
      artists:artists.map(a=>[a.remote_artist_id,a.name,a.musicbrainz_artist_id,a.missing_since!==null])})).digest('hex');
    const links=(await tx.query<{namespace:string;external_id:string;review_id:string;reviewer:string}>(`SELECT l.namespace,l.external_id,l.review_id,r.reviewer
      FROM metadata_artist_identity_links l JOIN metadata_artist_identity_reviews r ON r.request_id=l.review_id
      WHERE l.source_id=$1 AND l.remote_artist_id=$2
      AND l.state='confirmed' AND l.effective_active AND l.local_identity_revision=$3 ORDER BY l.namespace`,[sourceId,identity.preferredId,identityRevision])).rows;
    const projected=await manualLinks(tx,sourceId,identity.memberIds);
    for(const manual of projected){const index=links.findIndex(l=>l.namespace===manual.namespace);if(index>=0)links.splice(index,1);links.push(manual);}
    const context:ArtistContext={sourceId,requestedId,preferredId:identity.preferredId,memberIds:identity.memberIds,
      name:preferred.name,aliases:[...new Set(artists.map(a=>a.name))].sort(),identityRevision,catalogRevision:epoch,
      selectionRevision,confirmedIdentities:links.map(link=>({
        reference:{namespace:link.namespace,kind:'artist',id:link.external_id},identityRevision,evidenceIds:[`review:${link.review_id}`],
        authority:link.reviewer.startsWith('automatic:')?'automatic':'manual',
      }))};
    context.inputRevision=(await tx.query<{revision:string}>(`SELECT md5(COALESCE(jsonb_agg(jsonb_build_array(id,COALESCE(r.revision,0)) ORDER BY id),'[]'::jsonb)::text) revision
      FROM unnest($2::text[]) ids(id) LEFT JOIN metadata_artist_input_revisions r ON r.source_id=$1 AND r.remote_artist_id=id`,[sourceId,identity.memberIds])).rows[0]!.revision;
    return context;
}
