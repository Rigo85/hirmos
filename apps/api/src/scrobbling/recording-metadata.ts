import type {Database} from '../db/database.js';
import {readArtistContext,CatalogContextChanged} from '../metadata/enrichment/catalog-context.js';
import {recordingCatalogColumns,recordingFingerprint,reviewedRecordingReferences,type RecordingCatalogRow} from '../metadata/enrichment/recording-identity-repository.js';
import {recordingWorkOutcome} from './recording-work-state.js';

export interface ListenRecordingResolution {metadata:{recording_mbid?:string};outcome:string;temporary:boolean}
const absent=(outcome:string,temporary=false):ListenRecordingResolution=>({metadata:{},outcome,temporary});
/** Runs only in the delivery preparation transaction, never the activity projector. */
export async function resolveListenRecordingMetadata(tx:Pick<Database,'query'>,sourceId:string,trackId:string,
 expectedFingerprint?:string):Promise<ListenRecordingResolution>{
 const lock=(await tx.query<{locked:boolean}>(`SELECT pg_try_advisory_xact_lock_shared(hashtextextended(
   ('catalog_artists'::regclass::oid)::text || ':hirmos-enrichment',0)) locked`)).rows[0];
 if(!lock?.locked)return absent('catalog_busy',true);
 const track=(await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks
   WHERE source_id=$1 AND remote_track_id=$2 AND missing_since IS NULL`,[sourceId,trackId])).rows[0];
 if(!track)return absent('track_unavailable');
 if(expectedFingerprint&&recordingFingerprint(track)!==expectedFingerprint)return absent('track_changed');
 if(!track.remote_artist_id)return absent('identity_unavailable');
 let context;
 try{context=await readArtistContext(tx,sourceId,track.remote_artist_id,'listenbrainz-recording-v1','0');}
 catch(error){if(error instanceof CatalogContextChanged)return absent('identity_changed');throw error;}
 const scan=(await tx.query<{fresh:boolean;exceptions:Record<string,string|null>;last_error:string|null;attempts:number;local_failures:number}>(`SELECT
   completed_key IS NOT DISTINCT FROM wanted_key AND last_error IS NULL fresh,
   listen_gid_exceptions exceptions,last_error,attempts,local_failures FROM metadata_recording_scans WHERE source_id=$1 AND remote_artist_id=$2`,
  [sourceId,context.preferredId])).rows[0];
 const work=(await tx.query<{enabled:boolean;paused:boolean;identity_pending:boolean;identity_blocked:boolean;identity_configured:boolean}>(`SELECT s.enabled,
   hirmos_metadata_paused(s.id,$2,'musicbrainz-recordings') OR hirmos_metadata_paused(s.id,$2,'musicbrainz-identity') paused,
   EXISTS(SELECT 1 FROM background_jobs j JOIN metadata_enrichment_providers p ON p.source_id=s.id AND p.provider=j.payload->>'provider'
    WHERE j.kind='metadata_enrichment' AND j.payload->>'sourceId'=s.id::text AND j.payload->>'remoteId'=ANY($3::text[])
     AND p.fetch_enabled AND 'identity'=ANY(p.capabilities) AND (p.blocked_reason IS NULL OR p.retry_at IS NOT NULL)
     AND NOT hirmos_metadata_paused(s.id,$2,p.provider) AND j.status IN ('pending','running','failed')
     AND j.metadata_failures<5 AND j.local_failures<20 AND isfinite(j.available_at)
     AND j.last_error_code IS DISTINCT FROM 'operator_paused') identity_pending,
   EXISTS(SELECT 1 FROM background_jobs j JOIN metadata_enrichment_providers p ON p.source_id=s.id AND p.provider=j.payload->>'provider'
    WHERE j.kind='metadata_enrichment' AND j.payload->>'sourceId'=s.id::text AND j.payload->>'remoteId'=ANY($3::text[])
     AND p.fetch_enabled AND 'identity'=ANY(p.capabilities) AND j.status IN ('pending','running','failed')
     AND (p.blocked_reason IS NOT NULL AND p.retry_at IS NULL OR j.metadata_failures>=5 OR j.local_failures>=20
      OR NOT isfinite(j.available_at) OR j.last_error_code='operator_paused' OR hirmos_metadata_paused(s.id,$2,p.provider))) identity_blocked,
   EXISTS(SELECT 1 FROM metadata_enrichment_providers p WHERE p.source_id=s.id AND p.fetch_enabled
    AND 'identity'=ANY(p.capabilities)) identity_configured FROM music_sources s WHERE s.id=$1`,
  [sourceId,context.preferredId,context.memberIds])).rows[0];
 const pending=recordingWorkOutcome({sourceEnabled:!!work?.enabled,paused:!!work?.paused,identityPending:!!work?.identity_pending,
  identityBlocked:!!work?.identity_blocked,
  identityAvailable:context.confirmedIdentities.some(i=>i.reference.namespace==='musicbrainz'),identityConfigured:!!work?.identity_configured,
  fresh:!!scan?.fresh,scanExists:!!scan,error:scan?.last_error??null,attempts:scan?.attempts??0,localFailures:scan?.local_failures??0});
 if(pending)return absent(pending.outcome,pending.temporary);
 const references=(await reviewedRecordingReferences(tx,context,[track])).filter(r=>r.reference.namespace==='musicbrainz');
 const ids=[...new Set(references.map(r=>r.reference.id))];
 const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
 if(ids.length!==1||!uuid.test(ids[0]!))return absent(ids.length>1?'ambiguous':'recording_unavailable');
 const id=ids[0]!,exceptions=scan?.exceptions??{};
 if(Object.hasOwn(exceptions,id.toLowerCase())){
  const successor=exceptions[id.toLowerCase()];
  return successor&&uuid.test(successor)?{metadata:{recording_mbid:successor},outcome:'redirected',temporary:false}:absent('recording_revoked');
 }
 return {metadata:{recording_mbid:id},outcome:'resolved',temporary:false};
}
/** Compatibility helper for read-only callers/tests. */
export async function listenRecordingMetadata(tx:Pick<Database,'query'>,sourceId:string,trackId:string):Promise<{recording_mbid?:string}>{
 return (await resolveListenRecordingMetadata(tx,sourceId,trackId)).metadata;
}
