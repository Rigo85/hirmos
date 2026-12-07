import type {Database} from '../db/database.js';
import {readArtistContext,CatalogContextChanged} from '../metadata/enrichment/catalog-context.js';
import {recordingCatalogColumns,reviewedRecordingReferences,type RecordingCatalogRow} from '../metadata/enrichment/recording-identity-repository.js';

/** Optional local lookup, never MB network/SQL in the playback path. The caller
 * is the activity transaction. A busy catalog simply leaves textual metadata.
 * No Populares selection, raw tag UUID or stale review can supply this ID. */
export async function listenRecordingMetadata(tx:Pick<Database,'query'>,sourceId:string,trackId:string):Promise<{recording_mbid?:string}>{
 const lock=(await tx.query<{locked:boolean}>(`SELECT pg_try_advisory_xact_lock_shared(hashtextextended(
   ('catalog_artists'::regclass::oid)::text || ':hirmos-enrichment',0)) locked`)).rows[0];
 if(!lock?.locked)return {};
 const track=(await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks
   WHERE source_id=$1 AND remote_track_id=$2 AND missing_since IS NULL`,[sourceId,trackId])).rows[0];
 if(!track?.remote_artist_id)return {};
 let context;
 try{context=await readArtistContext(tx,sourceId,track.remote_artist_id,'listenbrainz-recording-v1','0');}
 catch(error){if(error instanceof CatalogContextChanged)return {};throw error;}
 const references=(await reviewedRecordingReferences(tx,context,[track])).filter(r=>r.reference.namespace==='musicbrainz');
 const ids=[...new Set(references.map(r=>r.reference.id))];
 // ISRC equivalence is useful for Populares, but does not select one canonical MBID.
 return ids.length===1&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ids[0]!)?{recording_mbid:ids[0]}:{};
}
