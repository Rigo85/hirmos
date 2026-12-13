import type {Database} from '../../db/database.js';
import type {ArtistContext,PopularRanking,RecordingCandidate} from './contracts.js';
import {resolvePopularRecordings,type PopularChoice} from './recording-matcher.js';
import {recordingCatalogColumns,recordingFingerprint,reviewedRecordingReferences,type RecordingCatalogRow} from './recording-identity-repository.js';
import {resolvePopularSongs,compatibleSong,compatibleLocalSongVersion,localSongEdition,popularSongPolicy,sameResolvedWork,currentWorkSupportsSelection,type SongTrack} from './popular-song-matcher.js';
import {songEvidence} from './popular-song-evidence.js';
import {compatibleSongVersion} from './popular-song-policy.js';
export interface RecordingProof {fingerprint:string;reviewId:string|null;
 versionSelection?:{evidenceSha256:string;recording:RecordingCandidate};
 songSelection?:{policy:typeof popularSongPolicy|'popular-library-song-v1'|'popular-library-song-v2'|'popular-library-song-v3';evidenceSha256:string;identityEvidence:readonly string[];recording:RecordingCandidate}}


/** Called under the coordinator's catalog guard, never from client-supplied IDs. */
export async function resolveCatalogRanking(tx:Pick<Database,'query'>,context:ArtistContext,ranking:PopularRanking,
  preferredTrackIds:readonly string[]=[]){
  const localIds=ranking.entries.flatMap(e=>e.recording.reference.kind==='local'
    &&e.recording.reference.value.sourceId===context.sourceId?[e.recording.reference.value.id]:[]);
  const rows=(await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks WHERE source_id=$1
      AND (remote_artist_id=ANY($2::text[]) OR remote_track_id=ANY($3::text[])) ORDER BY remote_track_id LIMIT 100001`,
  [context.sourceId,context.memberIds,localIds])).rows;
  const reviewed=await reviewedRecordingReferences(tx,context,rows);
  const reviewedByTrack=new Map<string,typeof reviewed>();
  for(const proof of reviewed){const list=reviewedByTrack.get(proof.trackId)??[];list.push(proof);reviewedByTrack.set(proof.trackId,list);}
  const rowsById=new Map(rows.map(t=>[t.remote_track_id,t])),entriesByPosition=new Map(ranking.entries.map(e=>[e.position,e]));
  const tracks:SongTrack[]=rows.map(t=>({sourceId:context.sourceId,id:t.remote_track_id,artistId:t.remote_artist_id,
    title:t.title,artistNames:[context.name,...context.aliases,t.artist_name],trackNumber:t.track_number,discNumber:t.disc_number,album:t.album_name,durationMs:t.duration_ms,active:t.missing_since===null,
    recordingReferences:[...(t.musicbrainz_recording_id?[{namespace:'musicbrainz',kind:'recording' as const,id:t.musicbrainz_recording_id}]:[]),
      ...(reviewedByTrack.get(t.remote_track_id)??[]).map(r=>r.reference)],
    reviewedEditions:(reviewedByTrack.get(t.remote_track_id)??[]).map(r=>({reference:r.reference,songReference:r.songReference,originalAlbum:r.originalAlbum,versionLabel:r.versionLabel,editionDuration:r.editionDuration,equivalenceKey:r.equivalenceKey}))}));
  const evidence=await songEvidence(tx,context,rows.map(t=>t.remote_track_id));
  // A full SQL evidence bundle tied to the current artist review is mandatory for
  // song matching. Legacy fixtures/selections continue through exact references.
  const resolved=evidence.sha256?resolvePopularSongs(context,ranking,tracks,evidence,preferredTrackIds):resolvePopularRecordings(context,ranking,tracks,{preferredTrackIds}),proofs=new Map<string,RecordingProof>();
  for(const m of resolved.matches){
    if(!m.localTrackId)continue;
    const t=rowsById.get(m.localTrackId)!;
    const ref=entriesByPosition.get(m.position)!.recording.reference;
    const proof=reviewedByTrack.get(m.localTrackId)?.find(r=>ref.kind==='external'
      ?r.reference.namespace===ref.value.namespace&&r.reference.id===ref.value.id
      :m.choice?.songReference?sameResolvedWork(r.songReference,m.choice.songReference,evidence)
        :JSON.stringify([r.reference.namespace,r.reference.kind,r.reference.id])===m.choice?.key);
    proofs.set(m.localTrackId,{fingerprint:recordingFingerprint(t),reviewId:proof?.reviewId??null,
      ...(evidence.sha256?{versionSelection:{evidenceSha256:evidence.sha256,recording:entriesByPosition.get(m.position)!.recording}}:{}),
      ...(m.reason==='song_title_duration'?{songSelection:{policy:popularSongPolicy,evidenceSha256:evidence.sha256!,identityEvidence:evidence.identityEvidence,recording:entriesByPosition.get(m.position)!.recording}}:{})});
  }
  return {...resolved,proofs};
}

/** Retained or restored rankings must stop exposing revoked correspondences even
 * when no provider refresh is running. Catalog data remains the displayed data.
 */
export async function validPopularIds(tx:Pick<Database,'query'>,context:ArtistContext,
  value:{trackIds:string[];entries:Array<{trackId:string;reference?:RecordingCandidate['reference'];proof?:RecordingProof;choice?:PopularChoice}>;matchPolicy:string|null}):Promise<Set<string>>{
  const rows=(await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks
    WHERE source_id=$1 AND remote_track_id=ANY($2::text[]) AND missing_since IS NULL
      AND (NOT $3::boolean OR remote_artist_id=ANY($4::text[]))`,
  [context.sourceId,value.trackIds,value.matchPolicy!==null,context.memberIds])).rows;
  if(value.matchPolicy===null)return new Set(rows.map(t=>t.remote_track_id));
  const reviewed=await reviewedRecordingReferences(tx,context,rows);
  const oldIds=value.entries.flatMap(e=>e.proof?.reviewId?[e.proof.reviewId]:[]);
  // Refining song/edition annotations does not erase a continuously confirmed
  // recording. Every intermediate revision must confirm that same identity;
  // revocation, another ID, artist review or catalog invalidation breaks the chain.
  const continuity=oldIds.length?(await tx.query<{prior:string;current:string}>(`
    SELECT old.request_id prior,l.review_id current
      FROM metadata_recording_identity_reviews old
      JOIN metadata_recording_identity_links l USING(source_id,remote_track_id,namespace)
      JOIN metadata_recording_identity_reviews r ON r.request_id=l.review_id
     WHERE old.request_id=ANY($1::uuid[]) AND old.source_id=$2 AND l.state='confirmed'
       AND r.revision=l.revision AND r.revision>=old.revision
       AND r.revision-old.revision+1=(SELECT count(*) FROM metadata_recording_identity_reviews h
         WHERE h.source_id=r.source_id AND h.remote_track_id=r.remote_track_id AND h.namespace=r.namespace
           AND h.revision BETWEEN old.revision AND r.revision AND h.action='confirm'
           AND h.external_id=old.external_id AND h.artist_review_id=old.artist_review_id
           AND h.track_fingerprint=old.track_fingerprint)
  `,[oldIds,context.sourceId])).rows:[];
  const songProofs=value.entries.flatMap(e=>[...(e.proof?.songSelection?[e.proof.songSelection]:[]),...(e.proof?.versionSelection?[e.proof.versionSelection]:[])]);
  const documents=new Map<string,Awaited<ReturnType<typeof songEvidence>>>();
  for(const proof of songProofs)if(!documents.has(proof.evidenceSha256))documents.set(proof.evidenceSha256,await songEvidence(tx,context,rows.map(t=>t.remote_track_id),proof.evidenceSha256));
  // An old proof's immutable document cannot hide a subsequently corroborated
  // local-version contradiction. Validate current evidence as well as provenance.
  const currentEvidence=await songEvidence(tx,context,rows.map(t=>t.remote_track_id));
  return new Set(rows.filter(t=>{
    const entry=value.entries.find(e=>e.trackId===t.remote_track_id);
    // Experimental pre-proof selections require a new publication, not fabricated proof.
    if(!entry?.proof||entry.proof.fingerprint!==recordingFingerprint(t))return false;
    const version=entry.proof.versionSelection,versionDocument=version?documents.get(version.evidenceSha256):currentEvidence;
    const versionRef=version?.recording.reference??entry.reference;
    if(version&&!versionDocument?.sha256)return false;
    const local:SongTrack={sourceId:t.source_id,id:t.remote_track_id,artistId:t.remote_artist_id,title:t.title,
      artistNames:[context.name,...context.aliases,t.artist_name],trackNumber:t.track_number,discNumber:t.disc_number,
      album:t.album_name,durationMs:t.duration_ms,active:true,recordingReferences:[],reviewedEditions:reviewed.filter(r=>r.trackId===t.remote_track_id)};
    const ranked=version?.recording??entry.proof.songSelection?.recording;
    if(ranked&&!compatibleLocalSongVersion(local,ranked,currentEvidence))return false;
    const edition=localSongEdition(local,currentEvidence);
    if(!entry.proof.songSelection&&versionRef?.kind==='external'&&edition.state!=='unknown'&&!edition.recordingIds.includes(versionRef.value.id))return false;
    if(version&&versionDocument&&!compatibleLocalSongVersion(local,version.recording,versionDocument))return false;
    if(!version&&versionRef?.kind==='external'&&!compatibleSongVersion(local,{title:t.title,version:{description:null}},versionDocument?.facts.get(versionRef.value.id),
      versionDocument?localSongEdition(local,versionDocument):undefined,versionRef.value.id))return false;
    const song=entry.proof.songSelection;
    if(song){const evidence=documents.get(song.evidenceSha256)!;
      if(![popularSongPolicy,'popular-library-song-v1','popular-library-song-v2','popular-library-song-v3'].includes(song.policy)||!evidence.sha256||JSON.stringify(song.identityEvidence)!==JSON.stringify(evidence.identityEvidence))return false;
      return compatibleSong(context,song.recording,local,evidence)
        &&(currentEvidence.sha256===evidence.sha256||currentWorkSupportsSelection(local,song.recording,currentEvidence));
    }
    return !entry.proof.reviewId||reviewed.some(r=>r.trackId===t.remote_track_id
      &&(r.reviewId===entry.proof!.reviewId||continuity.some(c=>c.prior===entry.proof!.reviewId&&c.current===r.reviewId))
      &&(!entry.choice?.songReference||sameResolvedWork(r.songReference,entry.choice.songReference,currentEvidence))
      &&(!entry.choice?.versionLabel||entry.choice.versionLabel===r.versionLabel));
  }).map(t=>t.remote_track_id));
}
