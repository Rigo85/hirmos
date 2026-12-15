import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {Database} from '../../db/database.js';
import type {ArtistContext,ExternalReference,SongReference} from './contracts.js';
import {catalogTransaction,prepareArtist,transactionDatabase,type PreparedArtist} from './catalog-context.js';
import {compatibleDuration,type EditionDuration} from './edition-duration.js';
import {recordingCatalogColumns,recordingFingerprint,albumFingerprint,type RecordingCatalogRow} from './recording-catalog.js';
export {recordingCatalogColumns,recordingFingerprint,type RecordingCatalogRow} from './recording-catalog.js';
import {manualLinks} from './manual-identity.js';

const text=z.string().trim().min(1).max(4000).regex(/^[^\x00-\x1f\x7f]+$/),id=text.max(500);
const revision=z.string().regex(/^[1-9][0-9]{0,18}$/),digest=z.string().regex(/^[a-f0-9]{64}$/);
const namespace=z.string().regex(/^[a-z][a-z0-9-]{1,63}$/);
const reference=z.object({namespace,kind:z.literal('recording'),id}).strict();
const songReference=z.object({namespace,kind:z.literal('work'),id}).strict();
const aliasDuration=z.object({release:z.object({namespace,kind:z.literal('release'),id}).strict(),sha256:digest,durationMs:z.number().int().positive().max(86400000),disc:z.number().int().positive(),position:z.number().int().positive(),correspondence:z.literal('recording'),recording:reference,trackId:z.uuid()}).strict();
const equivalenceSchema=z.object({isrc:z.string().regex(/^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/),references:z.array(z.object({reference,editionDuration:aliasDuration.nullable()}).strict()).min(2).max(50)}).strict();
const reviewSchema=z.object({requestId:z.uuid(),sourceId:z.uuid(),requestedId:id,selectionRevision:text.max(200),
  trackId:id,expectedTargetRevision:revision,expectedIdentityRevision:digest,expectedTrackFingerprint:digest,
  expectedLinkRevision:revision.nullable(),reference,action:z.enum(['confirm','revoke']),reviewer:text.max(200),reason:text,
  recordingEquivalence:equivalenceSchema.nullable().optional(),
  songReference:songReference.nullable().optional(),originalAlbum:z.boolean().optional(),versionLabel:text.max(200).nullable().optional(),
  editionDuration:z.object({albumContext:z.object({albumId:id,fingerprint:digest}).strict().optional(),release:z.object({namespace,kind:z.literal('release'),id}).strict(),sha256:digest,
    durationMs:z.number().int().positive().max(86400000),disc:z.number().int().positive().max(1000),
    position:z.number().int().positive().max(10000),correspondence:z.literal('recording').optional(),
    recording:reference.optional(),trackId:z.uuid().optional()}).strict().nullable().optional(),
  evidence:z.array(z.object({sha256:digest,reference:z.object({namespace,kind:z.enum(['recording','release','work']),id}).strict()}).strict()).max(200),
}).strict().refine(v=>!v.recordingEquivalence||v.recordingEquivalence.references.some(r=>r.reference.id===v.reference.id)&&new Set(v.recordingEquivalence.references.map(r=>r.reference.id)).size===v.recordingEquivalence.references.length&&v.recordingEquivalence.references.every(r=>r.reference.namespace===v.reference.namespace&&v.evidence.some(e=>e.reference.kind==='recording'&&e.reference.id===r.reference.id&&e.reference.namespace===r.reference.namespace)&&(!r.editionDuration||r.editionDuration.recording.id===r.reference.id&&v.evidence.some(e=>e.sha256===r.editionDuration!.sha256&&e.reference.kind==='release'&&e.reference.id===r.editionDuration!.release.id))))
.refine(v=>v.action==='revoke'||v.evidence.some(e=>e.reference.namespace===v.reference.namespace
  &&e.reference.kind==='recording'&&e.reference.id===v.reference.id))
  .refine(v=>v.action==='revoke'||!v.songReference||v.evidence.some(e=>e.reference.kind==='work'
    &&e.reference.namespace===v.songReference!.namespace&&e.reference.id===v.songReference!.id))
  .refine(v=>v.action==='revoke'||!v.originalAlbum||v.evidence.some(e=>e.reference.kind==='release'))
  .refine(v=>v.action==='revoke'||!v.editionDuration||v.editionDuration.release.namespace===v.reference.namespace
    &&v.evidence.some(e=>e.sha256===v.editionDuration!.sha256&&e.reference.kind==='release'
      &&e.reference.namespace===v.editionDuration!.release.namespace&&e.reference.id===v.editionDuration!.release.id))
  .refine(v=>!v.editionDuration?.correspondence||!!v.editionDuration.trackId
    &&v.editionDuration.recording?.namespace===v.reference.namespace&&v.editionDuration.recording.id===v.reference.id
    &&v.evidence.some(e=>e.sha256===v.editionDuration!.sha256&&e.reference.kind==='recording'
      &&e.reference.namespace===v.reference.namespace&&e.reference.id===v.reference.id));
export type RecordingIdentityReview=z.infer<typeof reviewSchema>;
export class RecordingIdentityConflict extends Error{constructor(){super('Recording identity review conflicts with current evidence or catalog');}}
interface ReviewedReference {trackId:string;reference:ExternalReference;reviewId:string;fingerprint:string;
  songReference:SongReference|null;originalAlbum:boolean;versionLabel:string|null;editionDuration:EditionDuration|null;equivalenceKey?:string}

/** Only an authorized internal review can create a correspondence. Digests locate
 * reviewed evidence; a provider observation cannot confirm its own matches.
 */
export class RecordingIdentityRepository {
  private batch:{tx:Pick<Database,'query'>;prepared:PreparedArtist;tracks:Map<string,RecordingCatalogRow>;
    albums:Map<string,string>;artists:Map<string,{review_id:string}>}|null=null;
  public constructor(private readonly db:Database){}
  /** One exclusive publication, identical review checks, shared current context and album reads. */
  public async reviewAll(inputs:readonly RecordingIdentityReview[],heartbeat?:()=>Promise<void>):Promise<void>{
    if(!inputs.length)return;
    const first=inputs[0]!;
    if(inputs.some(v=>v.sourceId!==first.sourceId||v.requestedId!==first.requestedId||v.selectionRevision!==first.selectionRevision)
      ||new Set(inputs.map(v=>v.trackId)).size!==inputs.length)throw new RecordingIdentityConflict();
    await catalogTransaction(this.db,first.sourceId,null,async tx=>{
      const p=await prepareArtist(transactionDatabase(tx),first.sourceId,first.requestedId,first.selectionRevision);
      const tracks=(await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks
        WHERE source_id=$1 AND remote_track_id=ANY($2::text[])`,[first.sourceId,inputs.map(v=>v.trackId)])).rows;
      const albumIds=[...new Set(inputs.flatMap(v=>v.editionDuration?.albumContext?[v.editionDuration.albumContext.albumId]:[]))];
      const albumTracks=albumIds.length?(await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks
        WHERE source_id=$1 AND remote_album_id=ANY($2::text[]) AND missing_since IS NULL ORDER BY remote_track_id`,[first.sourceId,albumIds])).rows:[];
      const artists=new Map<string,{review_id:string}>();
      for(const i of p.context.confirmedIdentities){const id=i.evidenceIds.find(e=>e.startsWith('review:'))?.slice(7);if(id)artists.set(i.reference.namespace,{review_id:id});}
      const scoped=new RecordingIdentityRepository(transactionDatabase(tx));
      scoped.batch={tx,prepared:p,tracks:new Map(tracks.map(t=>[t.remote_track_id,t])),artists,
        albums:new Map(albumIds.map(id=>[id,albumFingerprint(albumTracks.filter(t=>t.remote_album_id===id))]))};
      let renewed=Date.now();
      for(const input of inputs){if(heartbeat&&Date.now()-renewed>=10000){await heartbeat();renewed=Date.now();}await scoped.review(input);}
    },true);
  }
  public async review(input:RecordingIdentityReview){
    const parsed=reviewSchema.safeParse(input);if(!parsed.success)throw Error('Invalid recording identity review');
    const v=parsed.data,requestHash=createHash('sha256').update(JSON.stringify(v)).digest('hex');
    if(new Set(v.evidence.map(e=>JSON.stringify(e))).size!==v.evidence.length)throw Error('Duplicate recording evidence');
    const apply=async(tx:Pick<Database,'query'>)=>{
      const replay=(await tx.query<{request_hash:string;revision:string}>(`SELECT request_hash,revision::text
        FROM metadata_recording_identity_reviews WHERE request_id=$1`,[v.requestId])).rows[0];
      if(replay){if(replay.request_hash!==requestHash)throw new RecordingIdentityConflict();
        return {status:'replayed' as const,reviewId:v.requestId,revision:replay.revision};}
      const p=this.batch?.prepared??await prepareArtist(transactionDatabase(tx),v.sourceId,v.requestedId,v.selectionRevision);
      const t=this.batch?this.batch.tracks.get(v.trackId):(await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks
        WHERE source_id=$1 AND remote_track_id=$2`,[v.sourceId,v.trackId])).rows[0];
      if(p.revision!==v.expectedTargetRevision||p.context.identityRevision!==v.expectedIdentityRevision||!t||t.missing_since
        ||!t.remote_artist_id||!p.context.memberIds.includes(t.remote_artist_id)||recordingFingerprint(t)!==v.expectedTrackFingerprint)
        throw new RecordingIdentityConflict();
      if(v.recordingEquivalence?.references.some(r=>r.editionDuration&&!compatibleDuration(t.duration_ms,r.editionDuration.durationMs)))throw new RecordingIdentityConflict();
      if(v.action==='confirm'&&v.editionDuration&&(!compatibleDuration(t.duration_ms,v.editionDuration.durationMs)
        ||v.editionDuration.correspondence!=='recording'&&((t.disc_number??1)!==v.editionDuration.disc||t.track_number!==v.editionDuration.position)))throw new RecordingIdentityConflict();
      // A surviving manual grant authorizes the current group even when its
      // original identity revision or representative has changed. Use the exact
      // receipt already admitted by prepareArtist, never a name or MBID alone.
      const projected=this.batch?[]:await currentManualLinks(tx,p.context);
      const artist=this.batch?.artists.get(v.reference.namespace)??projected.find(l=>l.namespace===v.reference.namespace)??
        (await tx.query<{review_id:string}>(`SELECT review_id FROM metadata_artist_identity_links
        WHERE source_id=$1 AND remote_artist_id=$2 AND namespace=$3 AND state='confirmed' AND effective_active AND local_identity_revision=$4`,
      [v.sourceId,p.artistId,v.reference.namespace,p.context.identityRevision])).rows[0];
      if(!artist)throw new RecordingIdentityConflict();
      if(v.action==='confirm'&&v.editionDuration?.albumContext){
       const a=v.editionDuration.albumContext;
       const cached=this.batch?.albums.get(a.albumId);
       const fingerprint=cached??albumFingerprint((await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks WHERE source_id=$1 AND remote_album_id=$2 AND missing_since IS NULL ORDER BY remote_track_id`,[v.sourceId,a.albumId])).rows);
       if(t.remote_album_id!==a.albumId||fingerprint!==a.fingerprint)throw new RecordingIdentityConflict();
      }
      const keys=[v.sourceId,v.trackId,v.reference.namespace];
      const current=(await tx.query<{revision:string;external_id:string;state:string;song_reference:SongReference|null}>(`SELECT l.revision::text,r.external_id,l.state,r.song_reference
        FROM metadata_recording_identity_links l JOIN metadata_recording_identity_reviews r ON r.request_id=l.review_id
        WHERE l.source_id=$1 AND l.remote_track_id=$2 AND l.namespace=$3 FOR UPDATE OF l`,keys)).rows[0];
      if((current?.revision??null)!==v.expectedLinkRevision||v.action==='revoke'&&current?.external_id!==v.reference.id)
        throw new RecordingIdentityConflict();
      const next=(BigInt(current?.revision??'0')+1n).toString();
      await tx.query(`INSERT INTO metadata_recording_identity_reviews(request_id,request_hash,source_id,remote_track_id,
        remote_artist_id,namespace,external_id,artist_review_id,track_fingerprint,revision,action,reviewer,reason,evidence,song_reference,original_album,version_label,edition_duration,recording_equivalence)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [v.requestId,requestHash,v.sourceId,v.trackId,p.artistId,v.reference.namespace,v.reference.id,artist.review_id,
        v.expectedTrackFingerprint,next,v.action,v.reviewer,v.reason,JSON.stringify(v.evidence),
        v.songReference?JSON.stringify(v.songReference):null,v.originalAlbum??false,v.versionLabel??null,
        v.editionDuration?JSON.stringify(v.editionDuration):null,v.recordingEquivalence?JSON.stringify(v.recordingEquivalence):null]);
      await tx.query(`INSERT INTO metadata_recording_identity_links(source_id,remote_track_id,namespace,review_id,revision,state)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(source_id,remote_track_id,namespace) DO UPDATE SET
        review_id=EXCLUDED.review_id,revision=EXCLUDED.revision,state=EXCLUDED.state`,
      [...keys,v.requestId,next,v.action==='confirm'?'confirmed':'revoked']);
      // A newly approved manual GID was not necessarily checked in this generation.
      // Automatic reviews already run within the scan; never let them schedule themselves.
      if(v.reference.namespace==='musicbrainz'&&v.action==='confirm'&&!v.reviewer.startsWith('automatic:')
       &&(current?.state!=='confirmed'||current.external_id!==v.reference.id
        ||current.song_reference?.namespace!==v.songReference?.namespace||current.song_reference?.id!==v.songReference?.id)){
       await tx.query(`UPDATE metadata_recording_scans SET completed_key=NULL,next_attempt_at=clock_timestamp(),attempts=0,local_failures=0,last_error=NULL
        WHERE source_id=$1 AND remote_artist_id=$2`,[v.sourceId,p.artistId]);
      }
      return {status:'applied' as const,reviewId:v.requestId,revision:next};
    };
    return this.batch?apply(this.batch.tx):catalogTransaction(this.db,v.sourceId,null,apply,true);
  }
}

/** The caller holds the catalog guard. Check both the reviewed local snapshot and
 * the exact artist review; revoke/reconfirm must not revive old recording links.
 */
export async function reviewedRecordingReferences(tx:Pick<Database,'query'>,context:ArtistContext,tracks:readonly RecordingCatalogRow[]):Promise<ReviewedReference[]>{
  if(!tracks.length)return [];
  const manualReceipts=(await currentManualLinks(tx,context)).map(l=>l.review_id);
  const rows=(await tx.query<{remote_track_id:string;namespace:string;external_id:string;review_id:string;track_fingerprint:string;artist_review_id:string;
    song_reference:SongReference|null;original_album:boolean;version_label:string|null;edition_duration:EditionDuration|null;recording_equivalence:z.infer<typeof equivalenceSchema>|null}>(`
    SELECT l.remote_track_id,l.namespace,r.external_id,l.review_id,r.track_fingerprint,r.artist_review_id,r.song_reference,r.original_album,r.version_label,r.edition_duration,r.recording_equivalence
      FROM metadata_recording_identity_links l JOIN metadata_recording_identity_reviews r ON r.request_id=l.review_id
      JOIN metadata_artist_identity_links a ON a.source_id=r.source_id
        AND a.namespace=r.namespace AND a.review_id=r.artist_review_id AND a.state='confirmed' AND a.effective_active
     WHERE l.source_id=$1 AND l.remote_track_id=ANY($2::text[]) AND l.state='confirmed'
       AND ((a.remote_artist_id=r.remote_artist_id AND a.local_identity_revision=$3) OR a.review_id=ANY($4::uuid[]))`,
    [context.sourceId,tracks.map(t=>t.remote_track_id),context.identityRevision,manualReceipts])).rows;
  const albumIds=[...new Set(rows.flatMap(r=>r.edition_duration?.albumContext?[r.edition_duration.albumContext.albumId]:[]))];
  const albumRows=albumIds.length?(await tx.query<RecordingCatalogRow>(`SELECT ${recordingCatalogColumns} FROM catalog_tracks WHERE source_id=$1 AND remote_album_id=ANY($2::text[]) AND missing_since IS NULL ORDER BY remote_track_id`,[context.sourceId,albumIds])).rows:[];
  const albumGroups=new Map<string,RecordingCatalogRow[]>();
  for(const t of albumRows){const group=albumGroups.get(t.remote_album_id!)??[];group.push(t);albumGroups.set(t.remote_album_id!,group);}
  const albumHashes=new Map([...albumGroups].map(([id,rows])=>[id,albumFingerprint(rows)]));
  const inventory=new Map(tracks.map(t=>[t.remote_track_id,t]));
  return rows.flatMap<ReviewedReference>(r=>{
    const track=inventory.get(r.remote_track_id);
    const dependency=r.edition_duration?.albumContext;
    if(dependency&&(track?.remote_album_id!==dependency.albumId||albumHashes.get(dependency.albumId)!==dependency.fingerprint))return [];
    if(!track||track.missing_since||!track.remote_artist_id||!context.memberIds.includes(track.remote_artist_id)
      ||recordingFingerprint(track)!==r.track_fingerprint||!context.confirmedIdentities.some(c=>
        c.reference.namespace===r.namespace&&c.evidenceIds.includes(`review:${r.artist_review_id}`)))return [];
    const alternatives=r.recording_equivalence?.references;
    if(alternatives?.length)return alternatives.map(a=>({trackId:r.remote_track_id,reference:a.reference,reviewId:r.review_id,fingerprint:r.track_fingerprint,songReference:r.song_reference,originalAlbum:r.original_album,versionLabel:r.version_label,editionDuration:a.editionDuration,equivalenceKey:JSON.stringify(['isrc',r.recording_equivalence!.isrc])}));
    return [{trackId:r.remote_track_id,reference:{namespace:r.namespace,kind:'recording' as const,id:r.external_id},
      reviewId:r.review_id,fingerprint:r.track_fingerprint,songReference:r.song_reference,originalAlbum:r.original_album,versionLabel:r.version_label,editionDuration:r.edition_duration}];
  });
}

async function currentManualLinks(tx:Pick<Database,'query'>,context:ArtistContext){
  const identities=context.confirmedIdentities.filter(i=>i.authority==='manual');
  if(!identities.length)return [];
  return (await manualLinks(tx,context.sourceId,context.memberIds)).filter(l=>identities.some(i=>
    i.reference.namespace===l.namespace&&i.reference.id===l.external_id&&i.evidenceIds.includes(`review:${l.review_id}`)));
}
