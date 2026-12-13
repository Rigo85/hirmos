import type {Database} from '../../db/database.js';
import type {ArtistContext} from './contracts.js';
import type {SongFacts,SongMatcherEvidence} from './popular-song-matcher.js';
import type {EditionObservation} from './local-edition-evidence.js';
export interface SongEvidence extends SongMatcherEvidence {sha256:string|null;identityEvidence:readonly string[]}
interface Document {
 identity:{reference:{id:string};evidenceIds:string[]};
 popularFactsVersion?:number;
 workGidExceptions?:Record<string,string|null>;
 observations:(EditionObservation&{creditNames?:string[]})[];
 songObservations?:Document['observations'];
 works:{recording:string;work:string;title?:string;partial:boolean;medley?:boolean}[];
}
/** Read local immutable evidence; no network from the publisher or UI. */
export async function songEvidence(tx:Pick<Database,'query'>,context:ArtistContext,trackIds:readonly string[],sha?:string):Promise<SongEvidence>{
 const identity=context.confirmedIdentities.find(i=>i.reference.namespace==='musicbrainz');
 const doc=(await tx.query<{sha256:string;document:Document}>(`SELECT sha256,document FROM metadata_recording_correspondence_evidence
  WHERE source_id=$1 AND remote_artist_id=ANY($2::text[]) AND ($3::text IS NULL OR sha256=$3)
   AND document->'identity'->'reference'->>'id'=$4
   AND document->'identity'->'evidenceIds' @> $5::jsonb
  ORDER BY observed_at DESC,sha256 LIMIT 1`,[context.sourceId,context.memberIds,sha??null,identity?.reference.id??null,JSON.stringify(identity?.evidenceIds??[])])).rows[0];
 const blocked=(await tx.query<{remote_track_id:string}>(`SELECT l.remote_track_id FROM metadata_recording_identity_links l
  JOIN metadata_recording_identity_reviews r ON r.request_id=l.review_id
  WHERE l.source_id=$1 AND l.remote_track_id=ANY($2::text[])
   AND (l.state='revoked' OR (l.state<>'confirmed' AND r.reviewer NOT LIKE 'automatic:%'))`,[context.sourceId,trackIds])).rows;
 const facts=new Map<string,SongFacts>();
 for(const o of [...doc?.document.observations??[],...doc?.document.songObservations??[]]){const prior=facts.get(o.recordingId);facts.set(o.recordingId,{...prior,credits:[...new Set([...(prior?.credits??[]),...(o.creditNames??[])])],works:prior?.works??[],partial:prior?.partial??false,versions:[...new Set([...(prior?.versions??[]),...(o.version?[o.version]:[])])],
  ...((doc?.document.popularFactsVersion??0)>=2?{workLinks:prior?.workLinks??[]}:{}),
  editions:[...(prior?.editions??[]),...(o.edition?.title?[{album:o.edition.title,title:o.title,durationMs:o.durationMs}]:[])]});}
 for(const w of doc?.document.works??[]){const prior=facts.get(w.recording);facts.set(w.recording,{...prior,credits:prior?.credits??[],works:[...new Set([...(prior?.works??[]),w.work])],partial:!!prior?.partial||w.partial,versions:prior?.versions??[],
  ...((doc?.document.popularFactsVersion??0)>=2?{workLinks:[...(prior?.workLinks??[]),{id:w.work,title:w.title??'',partial:w.partial,medley:!!w.medley}]}:{})});}
 return {sha256:doc?.sha256??null,identityEvidence:identity?.evidenceIds??[],facts,blocked:new Set(blocked.map(r=>r.remote_track_id)),
  workGidExceptions:doc?.document.workGidExceptions,
  observations:(doc?.document.popularFactsVersion??0)>=3?[...doc!.document.observations,...doc!.document.songObservations??[]]:[]};
}
